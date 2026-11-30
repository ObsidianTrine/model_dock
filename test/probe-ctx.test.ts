import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import { buildRuntime } from '../src/gateway/state.js'
import type { GatewayRuntime } from '../src/gateway/state.js'
import { runProbeSuite } from '../src/gateway/probe/engine.js'
import type { ProbeTransport } from '../src/gateway/probe/engine.js'
import { getProbeRunner } from '../src/gateway/probe/runners/index.js'
import { ctxLadderTokens, ctxMarkConfirmed, ctxPadTarget, ctxPendingConfirmTake, evolveGateView } from '../src/gateway/probe/ctxgate.js'
import { modelMetaPath } from '../src/util/paths.js'
import { isCtxLengthRejection } from '../src/gateway/probe/runners/ctx.js'
import { getProbeVerdict } from '../src/gateway/probe/verdict.js'
import { readProbeLedger, recordProbeLedgerEntry } from '../src/gateway/probe/ledger.js'
import { fakeHome } from './helpers.js'
import type { Config, EvolveConfig } from '../src/config/types.js'

// ctx 上下文长度探针（model-meta-evolution 任务 2，档位验证式 + 三闸）：
// - 证真：首档（≈声明值×90%）垫包 accepted → verdict healthy、advisory.claim_verified=true
// - 降档证伪得上界：首档 413 → 降档重试（1/2、1/4…8k 封底）accepted → 实测上界 bound_tokens
// - 三闸（ctxgate.ts 派发期裁决，任一触发 skip 留痕零上游请求）：[evolve] enabled 总闸（缺省关）、
//   budget_tokens 独立月预算（按账本 probe_id=ctx 过滤核算）、月度次数闸（条目粒度）
// - 账本留痕：每次上游调用一条 probe_id=ctx 条目（与 [probe].budget 双向独立互不挤占）
// 全部 mock transport + fakeHome 隔离落盘，runner 经 getProbeRunner（真实注册路径）。

function mkRt(evolve?: EvolveConfig, claim = 100_000): GatewayRuntime {
  const rt = buildRuntime(
    {
      providers: {
        pv: { name: 'pv', base_url: 'http://127.0.0.1:9', protocol: 'openai', auth_style: 'bearer', models: { 'm-ctx': { context_window: claim } } },
      },
      profiles: {},
      harness: {},
      ...(evolve ? { evolve } : {}),
    } as unknown as Config,
    'tok'
  )
  return rt
}

const TARGET = { providerId: 'pv', model: 'm-ctx', keyFp: 'fpctx' }

/** mock 上游：按序回状态清单（超出部分重复末项）；2xx 附 usage（垫包计量入账本） */
function seqTransport(statuses: number[], usagePrompt = 90_000): ProbeTransport {
  let n = 0
  return async () => {
    const s = statuses[Math.min(n, statuses.length - 1)]
    n++
    if (s < 400) return { status: s, ms: 2, bodyText: JSON.stringify({ choices: [] }), usage: { prompt_tokens: usagePrompt, completion_tokens: 1 } }
    return { status: s, ms: 2, bodyText: JSON.stringify({ error: { message: 'maximum context length exceeded' } }) }
  }
}

const run = (rt: GatewayRuntime, transport: ProbeTransport) =>
  runProbeSuite(rt, {
    probeIds: ['ctx'],
    targets: [TARGET],
    transport,
    runnerFor: getProbeRunner,
    confirmed: true,
  })

describe('probe-ctx · 档位验证（runner）', () => {
  it('证真：首档垫包 accepted → healthy + claim_verified=true（source=probe:ctx）', async () => {
    const h = fakeHome()
    try {
      const rt = mkRt({ enabled: true })
      const r = await run(rt, seqTransport([200]))
      expect(r.ok).toBe(true)
      expect(r.dispatched).toBe(1)
      expect(r.upstreamRequests).toBe(1)
      const v = getProbeVerdict(rt, 'pv', 'fpctx', 'm-ctx')
      expect(v?.state).toBe('healthy')
      expect(v?.evidence.source).toBe('probe:ctx')
      const a = v?.advisory as Record<string, unknown> | undefined
      expect(a?.claim).toBe(100_000)
      expect(a?.claim_verified).toBe(true)
      expect(a?.tier_tokens).toBe(100_000)
      expect(a?.bound_tokens).toBe(90_000) // ≈claim×90%
      expect(a?.rejected_pad_tokens).toEqual([])
      // ctxWindow 断链修复（ctx-window-settle-fix）：实测上界落 verdict.ctxWindow（热态+JSONL），
      // 且沉淀钩子（[evolve] 开时）固化进 L4 model-meta.json——此前只挂 advisory、沉淀链断
      expect(v?.ctxWindow?.value).toBe(100_000)
      expect(fs.existsSync(modelMetaPath())).toBe(true)
      const meta = JSON.parse(fs.readFileSync(modelMetaPath(), 'utf8')) as {
        entries: Record<string, Record<string, { context_window?: { v: number; source: string } }>>
      }
      expect(meta.entries.pv?.['m-ctx']?.context_window).toMatchObject({ v: 100_000, source: 'probe:ctx' })
    } finally {
      h.restore()
    }
  })

  it('降档证伪得上界：首档 413 → 降档 accepted → healthy + bound_tokens=降档垫包目标', async () => {
    const h = fakeHome()
    try {
      const rt = mkRt({ enabled: true })
      const r = await run(rt, seqTransport([413, 200]))
      expect(r.ok).toBe(true)
      expect(r.upstreamRequests).toBe(2) // 首档拒 + 降档一档命中
      const v = getProbeVerdict(rt, 'pv', 'fpctx', 'm-ctx')
      expect(v?.state).toBe('healthy')
      const a = v?.advisory as Record<string, unknown> | undefined
      expect(a?.claim_verified).toBe(false) // 声明值证伪
      expect(a?.tier_tokens).toBe(50_000) // 1/2 档
      expect(a?.bound_tokens).toBe(45_000) // 50k×90%
      expect(a?.rejected_pad_tokens).toEqual([90_000])
    } finally {
      h.restore()
    }
  })

  it('全档被拒（连 8k 下限都超限）→ degraded + advisory 供人复核，不发明健康结论', async () => {
    const h = fakeHome()
    try {
      const rt = mkRt({ enabled: true })
      const r = await run(rt, seqTransport([413]))
      expect(r.ok).toBe(true) // 探针跑通了：能力结论而非故障
      const v = getProbeVerdict(rt, 'pv', 'fpctx', 'm-ctx')
      expect(v?.state).toBe('degraded')
      const a = v?.advisory as Record<string, unknown> | undefined
      expect(a?.claim_verified).toBe(false)
      expect(a?.bound_tokens).toBeNull()
      // 阶梯全走完：claim 100k → 5 档（1×、1/2、1/4、1/8、1/16→8k 封底）
      expect(a?.rejected_pad_tokens).toEqual(ctxLadderTokens(100_000).map((t) => ctxPadTarget(t)))
    } finally {
      h.restore()
    }
  })

  it('超限拒识别收紧：裸 token 鉴权文案不误判（白烧多档垫包），长度/上下文特征仍认定', async () => {
    expect(isCtxLengthRejection(413, '')).toBe(true)
    expect(isCtxLengthRejection(400, JSON.stringify({ error: { message: 'maximum context length exceeded' } }))).toBe(true)
    expect(isCtxLengthRejection(400, JSON.stringify({ error: { message: "This model's maximum context length is 8192 tokens" } }))).toBe(true)
    // "Invalid token" 是鉴权/参数形态错误：交 classifyUpstreamFailure 归档，不进降档阶梯
    expect(isCtxLengthRejection(400, JSON.stringify({ error: { message: 'Invalid token' } }))).toBe(false)
    // 裸 `context` 同样不认："Invalid context parameter" 之类参数错误不得误入降档阶梯
    expect(isCtxLengthRejection(400, JSON.stringify({ error: { message: 'Invalid context parameter' } }))).toBe(false)
    // 既有真实超限文案仍认定（context_length_exceeded / context window / too long 家族）
    expect(isCtxLengthRejection(400, JSON.stringify({ error: { message: 'context_length_exceeded' } }))).toBe(true)
    expect(isCtxLengthRejection(400, JSON.stringify({ error: { message: 'input exceeds the context window' } }))).toBe(true)
    expect(isCtxLengthRejection(400, JSON.stringify({ error: { message: 'prompt is too long: 200000 tokens > 180000' } }))).toBe(true)
    expect(isCtxLengthRejection(400, JSON.stringify({ error: { message: 'invalid model name' } }))).toBe(false)
  })

  it('非超限 400（真实故障）不吞：按家族口径归档 degraded，不降档重试', async () => {
    const h = fakeHome()
    try {
      const rt = mkRt({ enabled: true })
      const transport: ProbeTransport = async () => ({
        status: 400,
        ms: 2,
        bodyText: JSON.stringify({ error: { message: 'invalid model name' } }),
      })
      const r = await run(rt, transport)
      expect(r.upstreamRequests).toBe(1) // 不降档
      const v = getProbeVerdict(rt, 'pv', 'fpctx', 'm-ctx')
      expect(v?.state).toBe('degraded')
    } finally {
      h.restore()
    }
  })
})

describe('probe-ctx · 三闸（ctxgate 派发期裁决）', () => {
  it('确认模式（[evolve] 缺省不配）→ skip pending-confirm + 待确认单，零上游请求零账本；确认后放行；显式 false 才 evolve-disabled', async () => {
    const h = fakeHome()
    try {
      const rt = mkRt() // 不配 evolve 段 = confirm 确认模式（2026-11-28 船东决策「默认开+确认」）
      expect(evolveGateView(rt).mode).toBe('confirm')
      let calls = 0
      const transport: ProbeTransport = async () => {
        calls++
        return { status: 200, ms: 1 }
      }
      const r = await run(rt, transport)
      expect(r.skipped).toHaveLength(1)
      expect(r.skipped[0].reason).toBe('pending-confirm')
      expect(r.upstreamRequests).toBe(0)
      expect(calls).toBe(0)
      expect(await readProbeLedger()).toHaveLength(0)
      // 待确认单已入 rt（确定性 id；estimate = 首档垫包目标 100k×90%）
      expect(rt.ctxPendingConfirms?.size).toBe(1)
      const [pid, pe] = [...(rt.ctxPendingConfirms ?? new Map()).entries()][0]
      expect(pe.provider).toBe('pv')
      expect(pe.model).toBe('m-ctx')
      expect(pe.estimate).toBe(90_000)
      // 显式 false = 彻底关：evolve-disabled 且零待确认单
      const rt2 = mkRt({ enabled: false })
      expect(evolveGateView(rt2).mode).toBe('off')
      const r2 = await run(rt2, transport)
      expect(r2.skipped[0].reason).toBe('evolve-disabled')
      expect(rt2.ctxPendingConfirms?.size ?? 0).toBe(0)
      // 确认放行：take 单后重放 → 直入派发、上游真调用（30 分钟内有效）
      const taken = ctxPendingConfirmTake(rt, pid)
      expect(taken?.estimate).toBe(90_000)
      const r3 = await run(rt, transport)
      expect(r3.dispatched).toBe(1)
      expect(r3.upstreamRequests).toBe(1)
      expect(calls).toBe(1)
      // 陈旧单拒绝执行
      expect(ctxPendingConfirmTake(rt, pid, Date.now() + 31 * 60_000)).toBeUndefined()
    } finally {
      h.restore()
    }
  })

  it('确认放行只豁免 pending-confirm 档（review 2026-11-30 P0）：off/硬钳下即使已 ctxMarkConfirmed 仍拦', async () => {
    const h = fakeHome()
    try {
      // off + 已确认标记：总闸无条件保留（标记不豁免）
      const rtOff = mkRt({ enabled: false })
      ctxMarkConfirmed(rtOff, 'acme', 'm-ctx')
      const rOff = await run(rtOff, seqTransport([200]))
      expect(rOff.skipped[0].reason).toBe('evolve-disabled')
      expect(rOff.upstreamRequests).toBe(0)
      // confirm 模式 + 已确认标记 + 超硬钳：钳无条件保留（调小 ctx_probe_max_pad_tokens 后重放）
      const rtClamp = mkRt({ ctx_probe_max_pad_tokens: 50_000 }) // 首档垫包 90k > 50k 钳
      ctxMarkConfirmed(rtClamp, 'acme', 'm-ctx')
      const rClamp = await run(rtClamp, seqTransport([200]))
      expect(rClamp.skipped[0].reason).toBe('ctx-clamp')
      expect(rClamp.upstreamRequests).toBe(0)
    } finally {
      h.restore()
    }
  })

  it("enabled = 'confirm' 显式与缺省同路；enabled = true = auto 不弹确认直接放行", async () => {
    const h = fakeHome()
    try {
      const rtC = mkRt({ enabled: 'confirm' })
      expect(evolveGateView(rtC).mode).toBe('confirm')
      const rc = await run(rtC, seqTransport([200]))
      expect(rc.skipped[0]?.reason).toBe('pending-confirm')
      const rtA = mkRt({ enabled: true })
      expect(evolveGateView(rtA).mode).toBe('auto')
      const ra = await run(rtA, seqTransport([200]))
      expect(ra.dispatched).toBe(1)
      expect(ra.skipped).toHaveLength(0)
    } finally {
      h.restore()
    }
  })

  it('头超时降档（evolve-ctx-timeout）：首档头超时 → 降档 accepted 出实测上界（claim_verified=false），超时垫包计入 rejected；全档头超时 → degraded 非 unreachable；连接层真故障维持 unreachable 不降档', async () => {
    const h = fakeHome()
    const headersTimeoutErr = (): Error => {
      const e = new Error('Headers timeout error')
      ;(e as NodeJS.ErrnoException).code = 'UND_ERR_HEADERS_TIMEOUT'
      return e
    }
    try {
      // 三段共用同一 fakeHome 账本：放开月次数闸，避免前段调用把后段的派发拦在 run-limit
      const evolve = { enabled: true as const, ctx_probe_max_runs_per_model: 100 }
      // 首档头超时 → 降档命中：healthy + 实测上界（50k 档）
      const rt = mkRt(evolve)
      let n = 0
      const r = await run(rt, async () => {
        n++
        if (n === 1) throw headersTimeoutErr()
        return { status: 200, ms: 5, bodyText: JSON.stringify({ choices: [] }), usage: { prompt_tokens: 45_000, completion_tokens: 1 } }
      })
      expect(r.upstreamRequests).toBe(2) // 超时档 + 命中档
      const v = getProbeVerdict(rt, 'pv', 'fpctx', 'm-ctx')
      expect(v?.state).toBe('healthy')
      const a = v?.advisory as Record<string, unknown> | undefined
      expect(a?.claim_verified).toBe(false)
      expect(a?.tier_tokens).toBe(50_000)
      expect(a?.bound_tokens).toBe(45_000) // 50k 档 × 90%
      expect(a?.rejected_pad_tokens).toEqual([90_000]) // 首档 90k 垫包头超时计入
      // 全档头超时 → degraded（上游可达但撑不住任何档位），非 unreachable
      const rt2 = mkRt(evolve)
      const r2 = await run(rt2, async () => {
        throw headersTimeoutErr()
      })
      expect(r2.upstreamRequests).toBeGreaterThan(1) // 确实逐档降档重试过
      const v2 = getProbeVerdict(rt2, 'pv', 'fpctx', 'm-ctx')
      expect(v2?.state).toBe('degraded')
      const a2 = v2?.advisory as Record<string, unknown> | undefined
      expect(a2?.bound_tokens).toBeNull()
      // 连接层真故障（非头超时）：不降档，首档即 unreachable；请求未达上游 → 零账目（对比：头超时档入账）
      const rt3 = mkRt(evolve)
      const r3 = await run(rt3, async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:9')
      })
      expect(r3.upstreamRequests).toBe(0)
      // unreachable 不落持久 verdict（无证据不发明结论），套件结果行带状态供 UI 归档
      expect(r3.verdicts?.[0]?.state ?? (r3 as { state?: string }).state).toBe('unreachable')
    } finally {
      h.restore()
    }
  })

  it('独立月预算耗尽（按账本 probe_id=ctx 过滤核算）→ skip evolve-budget-exhausted 零请求；他探针花费不占 ctx 额度', async () => {
    const h = fakeHome()
    try {
      const rt = mkRt({ enabled: true, budget_tokens: 1000 })
      // ctx 自己的账本条目把独立额度烧穿
      recordProbeLedgerEntry({ tag: 'probe', probe_id: 'ctx', provider: 'pv', key_fp: 'fpctx', model: 'm-ctx', tokens: 1000, estimated_tokens: 10_000, ms: 5, ts: new Date().toISOString() })
      let calls = 0
      const transport: ProbeTransport = async () => {
        calls++
        return { status: 200, ms: 1 }
      }
      const r = await run(rt, transport)
      expect(r.skipped[0].reason).toBe('evolve-budget-exhausted') // ctx 专属 skip 词：文案指向 [evolve] 而非 [probe]
      expect(r.upstreamRequests).toBe(0)
      expect(calls).toBe(0)
      // 反向独立：p1 的花费不占 ctx 额度（[probe] 预算核算剔除 ctx 的双向语义另一侧）
      // ——ctx 独立预算给足（他探针的 p1 巨额条目只进 [probe] 口径），p1 却已把 [probe] 预算烧穿
      const rt2 = mkRt({ enabled: true, budget_tokens: 200_000 })
      recordProbeLedgerEntry({ tag: 'probe', probe_id: 'p1', provider: 'pv', key_fp: 'fpctx', model: 'm-ctx', tokens: 999_999, estimated_tokens: 200, ms: 5, ts: new Date().toISOString() })
      const r2 = await run(rt2, seqTransport([200]))
      expect(r2.ok).toBe(true)
      expect(r2.dispatched).toBe(1)
    } finally {
      h.restore()
    }
  })

  it('月度次数闸（账本条目粒度）→ skip run-limit 零请求；他模型计数不串', async () => {
    const h = fakeHome()
    try {
      const rt = mkRt({ enabled: true, ctx_probe_max_runs_per_model: 2 })
      const seed = (model: string): void =>
        recordProbeLedgerEntry({ tag: 'probe', probe_id: 'ctx', provider: 'pv', key_fp: 'fpctx', model, tokens: 1, estimated_tokens: 10_000, ms: 5, ts: new Date().toISOString() })
      seed('m-ctx')
      seed('m-ctx') // 本模型 2 次 = 上限
      seed('other-model') // 他模型不计入本模型次数
      let calls = 0
      const transport: ProbeTransport = async () => {
        calls++
        return { status: 200, ms: 1 }
      }
      const r = await run(rt, transport)
      expect(r.skipped[0].reason).toBe('run-limit')
      expect(r.upstreamRequests).toBe(0)
      expect(calls).toBe(0)
    } finally {
      h.restore()
    }
  })

  it('in-run 预算累计：同轮前序 ctx 单元烧穿独立额度后，后续单元派发期复核拦截（计划期快照已陈旧）', async () => {
    const h = fakeHome()
    try {
      // 预算 90k：首单元首档垫包 90k 被接受即烧穿（账本 +90001），次单元在派发期复核被拦
      const rt = mkRt({ enabled: true, budget_tokens: 90_000 })
      let calls = 0
      const transport: ProbeTransport = async () => {
        calls++
        return { status: 200, ms: 1, bodyText: JSON.stringify({ choices: [] }), usage: { prompt_tokens: 90_000, completion_tokens: 1 } }
      }
      const r = await runProbeSuite(rt, {
        probeIds: ['ctx'],
        targets: [TARGET, TARGET], // 同目标重复 = 同轮两单元（同 provider 链内串行）
        transport,
        runnerFor: getProbeRunner,
        confirmed: true,
      })
      expect(r.dispatched).toBe(1)
      expect(r.upstreamRequests).toBe(1)
      expect(r.skipped).toHaveLength(1)
      expect(r.skipped[0].reason).toBe('evolve-budget-exhausted')
      expect(calls).toBe(1)
    } finally {
      h.restore()
    }
  })

  it('硬钳闸：首档垫包超 ctx_probe_max_pad_tokens → skip ctx-clamp 零请求；无声明档位 → skip no-claim', async () => {
    const h = fakeHome()
    try {
      // claim 1M：首档垫包 900k > 缺省硬钳 200k
      const rt = mkRt({ enabled: true }, 1_000_000)
      let calls = 0
      const transport: ProbeTransport = async () => {
        calls++
        return { status: 200, ms: 1 }
      }
      const r = await run(rt, transport)
      expect(r.skipped[0].reason).toBe('ctx-clamp')
      expect(r.upstreamRequests).toBe(0)
      expect(calls).toBe(0)
      // 无声明档位（模型无 context_window）：无从验证
      const rt2 = buildRuntime(
        { providers: { pv: { name: 'pv', base_url: 'http://127.0.0.1:9', protocol: 'openai', auth_style: 'bearer', models: { bare: {} } } }, profiles: {}, harness: {}, evolve: { enabled: true } } as unknown as Config,
        'tok'
      )
      const r2 = await runProbeSuite(rt2, {
        probeIds: ['ctx'],
        targets: [{ providerId: 'pv', model: 'bare', keyFp: 'fpctx' }],
        transport,
        runnerFor: getProbeRunner,
        confirmed: true,
      })
      expect(r2.skipped[0].reason).toBe('no-claim')
      expect(r2.upstreamRequests).toBe(0)
      expect(calls).toBe(0)
    } finally {
      h.restore()
    }
  })
})

describe('probe-ctx · 账本留痕', () => {
  it('每次上游调用一条 probe_id=ctx 条目（降档逐次入账）；[probe] 预算核算剔除 ctx 不被大垫包烧穿', async () => {
    const h = fakeHome()
    try {
      const rt = mkRt({ enabled: true })
      // [probe] 预算压到极小：ctx 的 90k 垫包若被计入会烧穿——剔除语义下后续 p1 仍可派发
      rt.config.probe = { budget_tokens: 100 }
      await run(rt, seqTransport([413, 200]))
      const entries = await readProbeLedger()
      const ctxEntries = entries.filter((e) => e.probe_id === 'ctx')
      expect(ctxEntries).toHaveLength(2) // 首档拒 + 降档命中，逐次入账
      for (const e of ctxEntries) {
        expect(e.tag).toBe('probe')
        expect(e.provider).toBe('pv')
        expect(e.model).toBe('m-ctx')
        expect(e.estimated_tokens).toBe(90_000) // 首档垫包目标（review P0：预估与实发同源，名义 10k 曾失真两个数量级）
      }
      expect(ctxEntries.reduce((a, e) => a + e.tokens, 0)).toBe(90_001) // 被拒档零 usage 记 0、accepted 档 90000+1
      // [probe].budget 只看非 ctx 条目：ctx 烧了 180k，p1 预算（100）仍未被挤占
      const rt2 = mkRt({ enabled: false })
      rt2.config.probe = { budget_tokens: 100 }
      let p1Calls = 0
      const r2 = await runProbeSuite(rt2, {
        probeIds: ['p1'],
        targets: [TARGET],
        transport: async () => {
          p1Calls++
          return { status: 200, ms: 1 }
        },
        runnerFor: getProbeRunner,
        confirmed: true,
      })
      expect(r2.skipped.find((s) => s.reason === 'budget-exhausted')).toBeUndefined()
      expect(p1Calls).toBe(1)
    } finally {
      h.restore()
    }
  })
})
