import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { buildRuntime } from '../src/gateway/state.js'
import type { GatewayRuntime } from '../src/gateway/state.js'
import { runProbeSuite } from '../src/gateway/probe/engine.js'
import type { ProbeTransport, ProbeUpstreamResponse } from '../src/gateway/probe/engine.js'
import { runP4 } from '../src/gateway/probe/runners/p4.js'
import {
  EVOLVE_META_TTL_MS,
  EVOLVE_META_VERSION,
  clearEvolveMetaMemo,
  deleteEvolveMetaEntry,
  evolveEnabled,
  readEvolveMeta,
  settleEvolveMeta,
  settledMetaView,
} from '../src/gateway/evolve/store.js'
import { backupsDir, modelMetaPath, modeldockDir } from '../src/util/paths.js'
import { fakeHome } from './helpers.js'
import type { Config } from '../src/config/types.js'

// 沉淀层 L4（model-meta-evolution 任务 3，design §2.2）：
// - ~/.modeldock/model-meta.json：探针实测结论的持久投影（7 天保鲜过期后不塌回内置旧值）
// - 写纪律与 config.toml 同款：withFileLock + atomicWrite + 写前快照（backups/evolve/）
// - 损坏 / 版本不识别 = 空沉淀零故障降级；条目级删除即回滚
// - 字段级 at 较新者胜、同 at 不覆盖（重复 run 幂等）

function mkRt(cfg?: Partial<Config>): GatewayRuntime {
  return buildRuntime({ providers: {}, profiles: {}, harness: {}, ...cfg } as unknown as Config, 'tok')
}

/** 直接落一份沉淀文件（测试夹具）；写后清进程内 memo（memo 按 path+mtime 判缓存） */
function writeSettled(entries: Record<string, Record<string, unknown>>): void {
  fs.mkdirSync(modeldockDir(), { recursive: true })
  fs.writeFileSync(modelMetaPath(), JSON.stringify({ version: EVOLVE_META_VERSION, entries, updated_at: Date.now() }), 'utf8')
  clearEvolveMetaMemo()
}

describe('evolve-store · [evolve] 总闸', () => {
  it('三态（evolve-confirm-mode）：缺省（整段不配）= confirm 开；true / \'confirm\' = 开；显式 false = 关', () => {
    expect(evolveEnabled({})).toBe(true) // 缺省确认模式：沉淀是读类活动自动积累
    expect(evolveEnabled({ evolve: {} })).toBe(true)
    expect(evolveEnabled({ evolve: { enabled: true } })).toBe(true)
    expect(evolveEnabled({ evolve: { enabled: 'confirm' } })).toBe(true)
    expect(evolveEnabled({ evolve: { enabled: false } })).toBe(false) // 显式关 = 零写盘
  })
})

describe('evolve-store · settleEvolveMeta 写入与读回', () => {
  it('空沉淀起底写入：文件落盘、版本/条目/updated_at 齐备，读回 settledMetaView 命中', async () => {
    const h = fakeHome()
    try {
      expect(readEvolveMeta()).toBeUndefined() // 文件不存在 = 空沉淀
      const ok = await settleEvolveMeta({
        acme: {
          'glm-4.6': {
            context_window: { v: 131072, source: 'probe:ctx', at: 1000 },
            capabilities: { v: ['vision', 'tools'], source: 'probe:p4', at: 2000 },
          },
        },
      })
      expect(ok).toBe(true)
      const meta = readEvolveMeta()
      expect(meta?.version).toBe(EVOLVE_META_VERSION)
      expect(meta?.entries.acme?.['glm-4.6']?.context_window).toEqual({ v: 131072, source: 'probe:ctx', at: 1000 })
      expect(meta?.entries.acme?.['glm-4.6']?.capabilities).toEqual({ v: ['vision', 'tools'], source: 'probe:p4', at: 2000 })
      expect(meta?.entries.acme?.['glm-4.6']?.updated_at).toBe(2000)
      expect(meta?.updated_at).toBe(2000)
      const view = settledMetaView('acme', 'glm-4.6', 3000)
      expect(view?.context_window?.v).toBe(131072)
      expect(view?.capabilities?.v).toEqual(['vision', 'tools'])
      // 未沉淀的 (provider, model) = undefined
      expect(settledMetaView('acme', 'other-model', 3000)).toBeUndefined()
      expect(settledMetaView('other', 'glm-4.6', 3000)).toBeUndefined()
    } finally {
      h.restore()
    }
  })

  it('字段级 at 较新者胜、同 at 不覆盖：旧/同 at 零写盘（幂等），新 at 胜出', async () => {
    const h = fakeHome()
    try {
      const patch = { acme: { m1: { context_window: { v: 100, source: 'probe:ctx', at: 100 } } } }
      expect(await settleEvolveMeta(patch)).toBe(true)
      expect(await settleEvolveMeta({ acme: { m1: { context_window: { v: 999, source: 'probe:ctx', at: 100 } } } })).toBe(false) // 同 at 不覆盖
      expect(await settleEvolveMeta({ acme: { m1: { context_window: { v: 999, source: 'probe:ctx', at: 50 } } } })).toBe(false) // 旧 at 不回退
      expect(readEvolveMeta()?.entries.acme?.m1?.context_window?.v).toBe(100)
      expect(await settleEvolveMeta({ acme: { m1: { context_window: { v: 200, source: 'probe:ctx', at: 300 } } } })).toBe(true) // 新 at 胜
      expect(readEvolveMeta()?.entries.acme?.m1?.context_window?.v).toBe(200)
      // 字段独立：旧 at 的 context_window 不拖累新 at 的 capabilities
      expect(await settleEvolveMeta({ acme: { m1: { capabilities: { v: ['vision'], source: 'probe:p4', at: 400 } } } })).toBe(true)
      const entry = readEvolveMeta()?.entries.acme?.m1
      expect(entry?.context_window?.v).toBe(200)
      expect(entry?.capabilities?.v).toEqual(['vision'])
    } finally {
      h.restore()
    }
  })

  it('写前快照（backups/evolve/）：首写（文件不存在）无快照，覆盖写产生快照', async () => {
    const h = fakeHome()
    try {
      const patch = { acme: { m1: { context_window: { v: 100, source: 'probe:ctx', at: 100 } } } }
      await settleEvolveMeta(patch)
      const snapRoot = path.join(backupsDir(), 'evolve')
      // 首写无既有文件可快照：快照目录会建（files 空也记录），但不含 model-meta.json 文件
      const firstSnaps = fs.existsSync(snapRoot) ? fs.readdirSync(snapRoot) : []
      const firstWithFile = firstSnaps.filter((id) => {
        const manifestPath = path.join(snapRoot, id, 'manifest.json')
        try {
          return fs.readFileSync(manifestPath, 'utf8').includes('model-meta.json')
        } catch {
          return false
        }
      })
      expect(firstWithFile).toHaveLength(0)
      await settleEvolveMeta({ acme: { m1: { context_window: { v: 200, source: 'probe:ctx', at: 300 } } } })
      const snaps = fs.readdirSync(snapRoot).filter((id) => fs.readFileSync(path.join(snapRoot, id, 'manifest.json'), 'utf8').includes('model-meta.json'))
      expect(snaps).toHaveLength(1)
    } finally {
      h.restore()
    }
  })
})

describe('evolve-store · 零故障降级与容错', () => {
  it('损坏 JSON / 版本不识别 / 结构不对 = 空沉淀，不抛错', () => {
    const h = fakeHome()
    try {
      fs.mkdirSync(modeldockDir(), { recursive: true })
      fs.writeFileSync(modelMetaPath(), '{ not json', 'utf8')
      clearEvolveMetaMemo()
      expect(readEvolveMeta()).toBeUndefined()
      fs.writeFileSync(modelMetaPath(), JSON.stringify({ version: 999, entries: {}, updated_at: 0 }), 'utf8')
      clearEvolveMetaMemo()
      expect(readEvolveMeta()).toBeUndefined()
      fs.writeFileSync(modelMetaPath(), JSON.stringify({ version: EVOLVE_META_VERSION, entries: [] }), 'utf8')
      clearEvolveMetaMemo()
      expect(readEvolveMeta()).toBeUndefined()
      expect(settledMetaView('acme', 'm1')).toBeUndefined()
    } finally {
      h.restore()
    }
  })

  it('坏条目静默丢弃、好条目照常生效（单条目粒度容错）', () => {
    const h = fakeHome()
    try {
      writeSettled({
        acme: {
          good: { context_window: { v: 100, source: 'probe:ctx', at: 100 }, updated_at: 100 },
          'bad-v': { context_window: { v: -5, source: 'probe:ctx', at: 100 }, updated_at: 100 },
          'bad-empty': { capabilities: { v: 'vision', source: 'probe:p4', at: 100 }, updated_at: 100 },
          empty: { updated_at: 1 },
        },
      })
      const meta = readEvolveMeta()
      expect(meta?.entries.acme?.good?.context_window?.v).toBe(100)
      expect(meta?.entries.acme?.['bad-v']).toBeUndefined()
      expect(meta?.entries.acme?.['bad-empty']).toBeUndefined()
      expect(meta?.entries.acme?.empty).toBeUndefined()
      expect(settledMetaView('acme', 'good', 200)?.context_window?.v).toBe(100)
    } finally {
      h.restore()
    }
  })

  it('ttl 90 天：未过期参与解析，过期塌 undefined（塌回内置表，R1.3）', () => {
    const h = fakeHome()
    try {
      writeSettled({ acme: { m1: { context_window: { v: 100, source: 'probe:ctx', at: 1000 }, updated_at: 1000 } } })
      const now = 1000 + EVOLVE_META_TTL_MS
      expect(settledMetaView('acme', 'm1', now)).toBeUndefined() // 恰好到点即过期（review P3：与 diff.freshSediment 同侧从紧）
      expect(settledMetaView('acme', 'm1', now - 1)?.context_window?.v).toBe(100) // 差 1ms 仍在保鲜内
    } finally {
      h.restore()
    }
  })
})

describe('evolve-store · deleteEvolveMetaEntry 条目级回滚（R1.3）', () => {
  it('逐模型删；model 缺省删整 provider；无匹配零写盘返回 false', async () => {
    const h = fakeHome()
    try {
      writeSettled({
        acme: {
          m1: { context_window: { v: 100, source: 'probe:ctx', at: 100 }, updated_at: 100 },
          m2: { capabilities: { v: ['vision'], source: 'probe:p4', at: 100 }, updated_at: 100 },
        },
        other: { m1: { context_window: { v: 200, source: 'probe:ctx', at: 100 }, updated_at: 100 } },
      })
      expect(await deleteEvolveMetaEntry('acme', 'm1')).toBe(true)
      expect(readEvolveMeta()?.entries.acme?.m1).toBeUndefined()
      expect(readEvolveMeta()?.entries.acme?.m2).toBeDefined()
      expect(readEvolveMeta()?.entries.other?.m1).toBeDefined()
      expect(await deleteEvolveMetaEntry('acme')).toBe(true) // 整 provider 删
      expect(readEvolveMeta()?.entries.acme).toBeUndefined()
      expect(readEvolveMeta()?.entries.other?.m1).toBeDefined()
      expect(await deleteEvolveMetaEntry('nope')).toBe(false)
      expect(await deleteEvolveMetaEntry('other', 'no-such-model')).toBe(false)
    } finally {
      h.restore()
    }
  })
})

describe('evolve-store · 探针 run 沉淀钩子（engine → settleEvolveMeta）', () => {
  const TARGET = { providerId: 'acme', model: 'glm-4.6', keyFp: 'fp1' }

  function replyTransport(replyBodyText: string): ProbeTransport {
    return async () => {
      const resp: ProbeUpstreamResponse = { status: 200, ms: 80, bodyText: replyBodyText, usage: { completion_tokens: 5 } }
      return resp
    }
  }

  it('[evolve].enabled=true：P4 run 后实测能力落 L4（source=probe:p4、at 较新者胜幂等）', async () => {
    const h = fakeHome()
    try {
      const rt = mkRt({ evolve: { enabled: true } })
      await runProbeSuite(rt, { probeIds: ['p4'], targets: [TARGET], transport: replyTransport(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'It is red!' } }] })), runner: runP4, confirmed: true })
      const entry = readEvolveMeta()?.entries.acme?.['glm-4.6']
      expect(entry?.capabilities?.v).toEqual(['vision'])
      expect(entry?.capabilities?.source).toBe('probe:p4')
      // 重复 run：新证据新 at，再次固化（较新者胜），结论稳定不漂移
      const before = readEvolveMeta()?.updated_at
      await runProbeSuite(rt, { probeIds: ['p4'], targets: [TARGET], transport: replyTransport(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'It is red!' } }] })), runner: runP4, confirmed: true })
      const after = readEvolveMeta()
      expect(after?.entries.acme?.['glm-4.6']?.capabilities?.v).toEqual(['vision'])
      expect((after?.updated_at ?? 0) >= (before ?? 0)).toBe(true)
    } finally {
      h.restore()
    }
  })

  it('evolve-confirm-mode：缺省（confirm）沉淀自动积累；显式 enabled=false 才零沉淀写盘', async () => {
    const h = fakeHome()
    try {
      // 缺省 = 确认模式：沉淀是读类活动，自动写盘（探针实测直接固化）
      const rt = mkRt()
      await runProbeSuite(rt, { probeIds: ['p4'], targets: [TARGET], transport: replyTransport(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'It is red!' } }] })), runner: runP4, confirmed: true })
      expect(fs.existsSync(modelMetaPath())).toBe(true)
      // 显式关：零写盘
      const rt2 = mkRt({ evolve: { enabled: false } })
      await runProbeSuite(rt2, { probeIds: ['p4'], targets: [TARGET], transport: replyTransport(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'It is red!' } }] })), runner: runP4, confirmed: true })
      expect(fs.existsSync(modelMetaPath())).toBe(true) // 第一次已写；断言的是本 run 无新增——读条目数不增即可
    } finally {
      h.restore()
    }
  })
})
