// evolve-diff.test.ts — 模型元数据差异检测器（spec model-meta-evolution 任务 4 / R3）：
// - 三方对账（内置表+预设 / models.dev 目录 / 探针实测·沉淀）字段级 diff 产出提案 + schema 校验
// - 噪声三闸各自生效：①同字段未决不重复 ②14 天字段级冷却 ③拒绝记忆 + 已沉淀即静默
// - enabled=false 零活动（R3.3）；scheduler 每日 tick 挂载（enabled 门控 + tick 调 diff 入口，真实链路）
// 全程 fakeHome 沙箱；目录来源经 model-catalog.json 缓存注入（'0evolve-test' 厂商键字母序首见优先）。

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { buildRuntime } from '../src/gateway/state.js'
import type { GatewayRuntime } from '../src/gateway/state.js'
import { fakeHome } from './helpers.js'
import { clearCatalogMemo } from '../src/providers/catalog.js'
import { knownModelMeta } from '../src/providers/known.js'
import { applyVerdictEvidence } from '../src/gateway/probe/verdict.js'
import { atomicWrite } from '../src/util/fsx.js'
import { evolutionDir, evolutionProposalsDir, evolutionStatePath, modelCatalogCachePath, modelMetaPath } from '../src/util/paths.js'
import { startSchedulers } from '../src/gateway/scheduler.js'
import {
  PROPOSAL_COOLDOWN_MS,
  SEDIMENT_TTL_MS,
  readEvolutionState,
  readModelMeta,
  recordRejection,
  runEvolveDiff,
} from '../src/evolve/diff.js'
import type { EvolutionProposal } from '../src/evolve/diff.js'
import type { Config } from '../src/config/types.js'

const MODEL = 'gpt-4o-mini'
const DAY = 86_400_000

// 真 setTimeout（useFakeTimers 安装前抓引用）：fake 时钟下的轮询必须显式让真实事件循环
// 转动——advanceTimersByTimeAsync 的内部 yield 只冲微任务，真实 fs 线程池 I/O 完成回调
// （宏任务）不插真实等待就整段轮询窗口都得不到执行，tick 写链会卡在 await atomicWrite 上
const realSetTimeout: typeof setTimeout = globalThis.setTimeout.bind(globalThis)
const realSleep = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms))

function mkCfg(opts?: { evolve?: { enabled?: boolean } }): Config {
  return {
    version: 1,
    providers: {
      prov: {
        base_url: 'https://evolve-test.invalid/v1',
        protocol: 'openai',
        auth_style: 'bearer',
        key_ref: 'k',
        models: { [MODEL]: {} },
      },
    },
    profiles: {},
    harness: {},
    ...(opts?.evolve ? { evolve: opts.evolve } : {}),
  } as unknown as Config
}

function mkRt(cfg: Config): GatewayRuntime {
  return buildRuntime(cfg, 'tok')
}

/** 目录来源注入：写 model-catalog.json 缓存（合并视图里 '0evolve-test' 按字母序首见优先压过 snapshot） */
async function seedCatalog(ctx: number, out: number): Promise<void> {
  await atomicWrite(
    modelCatalogCachePath(),
    JSON.stringify({ fetchedAt: new Date().toISOString(), providers: { '0evolve-test': { api: null, models: { [MODEL]: { context_window: ctx, max_output: out } } } } })
  )
  clearCatalogMemo()
}

/** 探针实测来源注入：P4 视觉探针 degraded 结论 = vision ok:false（probeCapabilityView 表态 []） */
function seedProbeNoVision(rt: GatewayRuntime, at: number): void {
  applyVerdictEvidence(rt, {
    provider: 'prov',
    keyFp: 'fp0001',
    model: MODEL,
    source: 'probe:p4',
    kind: 'canary',
    state: 'degraded',
    evidence: { at, status: 200, ms: 12 },
  })
}

function proposalFiles(): string[] {
  try {
    return fs.readdirSync(evolutionProposalsDir()).filter((n) => n.endsWith('.json'))
  } catch {
    return []
  }
}

function readProposal(file: string): EvolutionProposal {
  return JSON.parse(fs.readFileSync(path.join(evolutionProposalsDir(), file), 'utf8')) as EvolutionProposal
}

/** 模拟审阅端 prune：只清提案文件，冷却账本（state.json）保留 */
async function clearProposalsDir(): Promise<void> {
  fs.rmSync(evolutionProposalsDir(), { recursive: true, force: true })
}

/** 全量清场：提案 + 冷却账本 + 沉淀全删（重跑确定性 / 损坏注入用） */
async function clearEvolutionArtifacts(): Promise<void> {
  fs.rmSync(evolutionDir(), { recursive: true, force: true })
}

describe('evolve-diff · enabled 门控与零活动（R3.3）', () => {
  let h: ReturnType<typeof fakeHome>
  beforeEach(() => {
    h = fakeHome()
    clearCatalogMemo()
  })
  afterEach(() => {
    clearCatalogMemo()
    h.restore()
  })

  it('enabled=false：零提案零落盘', async () => {
    await seedCatalog(999_999, 4096)
    const rt = mkRt(mkCfg({ evolve: { enabled: false } }))
    const r = await runEvolveDiff(rt)
    expect(r.created).toEqual([])
    expect(fs.existsSync(evolutionDir())).toBe(false)
  })

  it('evolve 段缺省（undefined）= confirm 模式：读类对账自动跑（差异照出提案）——只有显式 enabled=false 才零活动', async () => {
    await seedCatalog(999_999, 4096)
    const rt = mkRt(mkCfg())
    const r = await runEvolveDiff(rt)
    expect(r.created.length).toBeGreaterThan(0)
    expect(fs.existsSync(evolutionDir())).toBe(true)
  })
})

describe('evolve-diff · 三方对账产出提案 + schema', () => {
  let h: ReturnType<typeof fakeHome>
  beforeEach(() => {
    h = fakeHome()
    clearCatalogMemo()
  })
  afterEach(() => {
    clearCatalogMemo()
    h.restore()
  })

  it('目录数值差异 + 探针能力差异 → 三条提案，schema 字段齐全', async () => {
    await seedCatalog(999_999, 4096)
    const rt = mkRt(mkCfg({ evolve: { enabled: true } }))
    seedProbeNoVision(rt, Date.now())
    const r = await runEvolveDiff(rt)
    expect(r.created).toHaveLength(3)
    expect(proposalFiles()).toHaveLength(3)

    const builtin = knownModelMeta(MODEL)
    const byField = new Map(r.created.map((p) => [p.field, p]))

    const ctx = byField.get('context_window')!
    expect(ctx.provider).toBe('prov')
    expect(ctx.model).toBe(MODEL)
    expect(ctx.old_value).toBe(builtin?.context_window ?? null)
    expect(ctx.new_value).toBe(999_999)
    expect(ctx.source).toBe('models.dev')
    expect(ctx.severity).toBe('info')
    expect(ctx.action).toBe('settle')
    expect(ctx.id).toMatch(/^[0-9a-f]{16}$/)
    expect(typeof ctx.at).toBe('number')

    const out = byField.get('max_output')!
    expect(out.old_value).toBe(builtin?.max_output ?? null)
    expect(out.new_value).toBe(4096)

    const caps = byField.get('capabilities')!
    expect(caps.old_value).toEqual(builtin?.capabilities ?? null)
    expect(caps.new_value).toEqual([]) // 探针 degraded：实测明确无视觉（[] 短路语义）
    expect(caps.source).toBe('probe')
    expect(caps.severity).toBe('warn')

    // schema：字段集合与 design §2.5 统一形态逐一对齐
    const want = ['id', 'field', 'provider', 'model', 'old_value', 'new_value', 'source', 'at', 'severity', 'action'].sort()
    for (const f of proposalFiles()) expect(Object.keys(readProposal(f)).sort()).toEqual(want)

    // 冷却账本随提案落盘
    const st = readEvolutionState()
    expect(Object.keys(st.fields)).toHaveLength(3)
  })

  it('提案 id 确定性：清空重跑生成同一批 id', async () => {
    await seedCatalog(999_999, 4096)
    const rt = mkRt(mkCfg({ evolve: { enabled: true } }))
    seedProbeNoVision(rt, Date.now())
    const first = await runEvolveDiff(rt)
    await clearEvolutionArtifacts()
    const second = await runEvolveDiff(rt)
    expect(second.created.map((p) => p.id).sort()).toEqual(first.created.map((p) => p.id).sort())
  })

  it('config 显式值永不提案（用户意志最高）', async () => {
    await seedCatalog(999_999, 4096)
    const cfg = mkCfg({ evolve: { enabled: true } })
    ;(cfg.providers.prov.models as unknown as Record<string, Record<string, unknown>>)[MODEL] = { context_window: 12345, source: 'manual' }
    const rt = mkRt(cfg)
    const r = await runEvolveDiff(rt)
    expect(r.created.find((p) => p.field === 'context_window')).toBeUndefined()
    expect(r.created.find((p) => p.field === 'max_output')).toBeDefined()
  })
})

describe('evolve-diff · 噪声三闸', () => {
  let h: ReturnType<typeof fakeHome>
  beforeEach(() => {
    h = fakeHome()
    clearCatalogMemo()
  })
  afterEach(() => {
    clearCatalogMemo()
    h.restore()
  })

  it('闸①：同字段未决提案存在时不重复提', async () => {
    await seedCatalog(999_999, 4096)
    const rt = mkRt(mkCfg({ evolve: { enabled: true } }))
    seedProbeNoVision(rt, Date.now())
    expect((await runEvolveDiff(rt)).created).toHaveLength(3)
    const again = await runEvolveDiff(rt)
    expect(again.created).toEqual([])
    expect(proposalFiles()).toHaveLength(3)
  })

  it('闸②：14 天字段级冷却——冷却期内不重提，期满恢复', async () => {
    await seedCatalog(999_999, 4096)
    const rt = mkRt(mkCfg({ evolve: { enabled: true } }))
    const now = Date.now()
    await runEvolveDiff(rt, now)
    await clearProposalsDir() // 模拟审阅端 prune：提案文件已决移除、冷却账本保留
    // 冷却期内（+13 天）：不重提（探针证据此时已过 7 天保鲜，capabilities 无候选属正常）
    const inCooldown = await runEvolveDiff(rt, now + 13 * DAY)
    expect(inCooldown.created.find((p) => p.field === 'context_window')).toBeUndefined()
    expect(inCooldown.created.find((p) => p.field === 'max_output')).toBeUndefined()
    // 冷却期满（+15 天）：目录类字段恢复提案，且冷却账本刷新到新时刻
    const after = await runEvolveDiff(rt, now + 15 * DAY)
    expect(after.created.find((p) => p.field === 'context_window')).toBeDefined()
    expect(after.created.find((p) => p.field === 'max_output')).toBeDefined()
    const st = readEvolutionState()
    const key = Object.keys(st.fields).find((k) => k.includes('context_window'))
    expect(st.fields[key!]).toBe(now + 15 * DAY)
  })

  it('闸②边界：恰好 14 天整恢复提案（< 14 天才拦）', async () => {
    await seedCatalog(999_999, 4096)
    const rt = mkRt(mkCfg({ evolve: { enabled: true } }))
    const now = Date.now()
    await runEvolveDiff(rt, now)
    await clearProposalsDir()
    const r = await runEvolveDiff(rt, now + PROPOSAL_COOLDOWN_MS)
    expect(r.created.find((p) => p.field === 'context_window')).toBeDefined()
  })

  it('闸③：拒绝记忆——(provider, model, field, 旧值, 新值) 命中不再提，其他字段不受累', async () => {
    await seedCatalog(999_999, 4096)
    const rt = mkRt(mkCfg({ evolve: { enabled: true } }))
    const builtin = knownModelMeta(MODEL)
    await recordRejection({ provider: 'prov', model: MODEL, field: 'context_window', old: builtin?.context_window ?? null, new: 999_999 })
    const r = await runEvolveDiff(rt)
    expect(r.created.find((p) => p.field === 'context_window')).toBeUndefined()
    expect(r.created.find((p) => p.field === 'max_output')).toBeDefined()
  })

  it('闸③：已沉淀即静默——沉淀值未过 ttl 不提，过期后恢复', async () => {
    await seedCatalog(999_999, 4096)
    const rt = mkRt(mkCfg({ evolve: { enabled: true } }))
    const now = Date.now()
    // 沉淀层已有同值（probe:ctx 实测固化）：静默
    await atomicWrite(
      modelMetaPath(),
      JSON.stringify({ version: 1, entries: { prov: { [MODEL]: { context_window: { v: 999_999, source: 'probe:ctx', at: now } } } } })
    )
    const r1 = await runEvolveDiff(rt, now)
    expect(r1.created.find((p) => p.field === 'context_window')).toBeUndefined()
    expect(r1.created.find((p) => p.field === 'max_output')).toBeDefined()
    // 沉淀过期（> 90 天 ttl）：该字段回到对账面
    await atomicWrite(
      modelMetaPath(),
      JSON.stringify({
        version: 1,
        entries: { prov: { [MODEL]: { context_window: { v: 999_999, source: 'probe:ctx', at: now - SEDIMENT_TTL_MS - 1 } } } },
      })
    )
    const r2 = await runEvolveDiff(rt, now)
    expect(r2.created.find((p) => p.field === 'context_window')).toBeDefined()
  })

  it('沉淀层损坏/版本不识别 = 空沉淀零故障降级（R1.4）', () => {
    fs.mkdirSync(path.dirname(modelMetaPath()), { recursive: true })
    fs.writeFileSync(modelMetaPath(), 'garbage{{{')
    expect(readModelMeta().entries).toEqual({})
    fs.writeFileSync(modelMetaPath(), JSON.stringify({ version: 99, entries: { prov: {} } }))
    expect(readModelMeta().entries).toEqual({})
  })

  it('状态账本损坏 = 空账本零故障降级，对账照常出提案', async () => {
    await seedCatalog(999_999, 4096)
    fs.mkdirSync(evolutionDir(), { recursive: true })
    fs.writeFileSync(evolutionStatePath(), 'not-json')
    const rt = mkRt(mkCfg({ evolve: { enabled: true } }))
    seedProbeNoVision(rt, Date.now())
    expect(readEvolutionState().rejected).toEqual([])
    const r = await runEvolveDiff(rt)
    expect(r.created).toHaveLength(3)
  })
})

describe('evolve-diff · scheduler 每日 tick 挂载（真实链路桩测）', () => {
  let h: ReturnType<typeof fakeHome>
  beforeEach(() => {
    h = fakeHome()
    clearCatalogMemo()
  })
  afterEach(() => {
    clearCatalogMemo()
    h.restore()
  })

  function mountTick(cfg: Config): EventEmitter {
    const rt = mkRt(cfg)
    seedProbeNoVision(rt, Date.now())
    const server = new EventEmitter()
    startSchedulers(rt, server as unknown as import('node:http').Server, {
      port: 0,
      autoHolidayRefresh: false,
      autoCatalogRefresh: false,
      autoModelProbe: false,
      autoProbeSchedule: false,
    })
    return server
  }

  it('enabled=true：24h tick 触发 diff 入口，提案真实落盘', async () => {
    await seedCatalog(999_999, 4096)
    vi.useFakeTimers()
    const server = mountTick(mkCfg({ evolve: { enabled: true } }))
    try {
      await vi.advanceTimersByTimeAsync(24 * 3600_000)
      // 写盘链异步收尾：等提案与冷却账本都落定再收尾——残留 promise 会在 afterEach
      // restore 换沙箱后于新 env 下落盘，污染后续用例的「零活动」断言
      for (let i = 0; i < 100 && (proposalFiles().length === 0 || !fs.existsSync(evolutionStatePath())); i++) {
        await vi.advanceTimersByTimeAsync(250)
        await realSleep(10) // 真实让渡：给 fs 线程池完成回调执行机会
      }
      expect(proposalFiles().length).toBeGreaterThan(0)
    } finally {
      server.emit('close')
      vi.useRealTimers()
    }
  })

  it('enabled=false：tick 照常跑但 diff 零活动（无 evolution 目录）', async () => {
    await seedCatalog(999_999, 4096)
    vi.useFakeTimers()
    const server = mountTick(mkCfg({ evolve: { enabled: false } }))
    try {
      await vi.advanceTimersByTimeAsync(24 * 3600_000)
      for (let i = 0; i < 20; i++) {
        await vi.advanceTimersByTimeAsync(250)
        await realSleep(5) // 排干上一用例可能残留的写链（若有泄漏在此窗口暴露）
      }
      expect(fs.existsSync(evolutionDir())).toBe(false)
    } finally {
      server.emit('close')
      vi.useRealTimers()
    }
  })
})
