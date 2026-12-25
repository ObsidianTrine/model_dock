import { describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  MODEL_PROBE_INTERVAL_MS,
  markModelProbe,
  modelMeltdownGate,
  recordModelOutcome,
} from '../src/gateway/state/routing.js'
import { buildRuntime } from '../src/gateway/state.js'
import { forwardWithFailover, UpstreamError } from '../src/gateway/relay.js'
import { setSecret } from '../src/config/secrets.js'
import { fakeHome } from './helpers.js'
import type { Config, ProfileConfig, ProviderConfig } from '../src/config/types.js'
import type { GatewayRuntime, ResolvedTarget } from '../src/gateway/state/types.js'

// 模型级容灾半开（half-open）恢复机制：熔断 15min TTL 过期后不再全体流量瞬间回摆主模型——
// 每 60s 只放一个真实请求当探针（流量伴飞），其余继续按熔断语义改写/快速失败；探针成功
// 全量回摆（ok 记账清熔断），失败立即重熔断（不等攒满 3 次）。
// Part1 = 三态闸状态机单测（buildRuntime 直建，模拟 TTL 过期直接改 meltdown_until 为过去时刻）；
// Part2 = relay 集成（真实入口 + mock 上游 listen(0) 随机端口，不 mock 模块——isolate:false
// 共享注册表是雷区）。

const KEY = 'pa\u0000mA'

function rt(): GatewayRuntime {
  return buildRuntime({ providers: {}, profiles: {}, harness: {} } as unknown as Config, 't')
}

/** 灌满 (pa, mA) 模型级熔断：3 笔 quota → 15min 熔断（与 relay 真实记账同入口）。 */
function melt(r: GatewayRuntime, provider = 'pa', model = 'mA'): void {
  for (let i = 0; i < 3; i++) recordModelOutcome(r, provider, model, { ok: false, cls: 'quota' })
}

/** 把熔断 TTL 拨到过去（模拟 15min 自然过期 → 半开期）。 */
function expire(r: GatewayRuntime, provider = 'pa', model = 'mA'): void {
  ;(r.modelHealth!.get(`${provider}\u0000${model}`)!).meltdown_until = Date.now() - 1
}

describe('model-meltdown-halfopen · 三态闸状态机（modelMeltdownGate / markModelProbe）', () => {
  it('无熔断记录 → none：不建条目、不计数', () => {
    const r = rt()
    expect(modelMeltdownGate(r, 'pa', 'mA')).toBe('none')
    expect(r.modelHealth?.size ?? 0).toBe(0)
    expect(r.modelProbeCounts?.size ?? 0).toBe(0)
  })

  it('melting：TTL 未过期 → melting，不登记探针（放行时机留给真实半开）', () => {
    const r = rt()
    melt(r)
    expect(r.modelHealth!.get(KEY)!.meltdown_until!).toBeGreaterThan(Date.now())
    expect(modelMeltdownGate(r, 'pa', 'mA')).toBe('melting')
    expect(r.modelHealth!.get(KEY)!.probeAt).toBeUndefined()
    expect(r.modelProbeCounts?.get(KEY)).toBeUndefined()
  })

  it('TTL 过期首次咨询 → probe：闸内同步登记 probeAt 并计数 1', () => {
    const r = rt()
    melt(r)
    expire(r)
    expect(modelMeltdownGate(r, 'pa', 'mA')).toBe('probe')
    expect(r.modelHealth!.get(KEY)!.probeAt).toBeGreaterThan(0)
    expect(r.modelProbeCounts?.get(KEY)).toBe(1)
  })

  it('probe-wait：探针窗口内第二请求仍 probe-wait，不重复登记不重复计数', () => {
    const r = rt()
    melt(r)
    expire(r)
    expect(modelMeltdownGate(r, 'pa', 'mA')).toBe('probe')
    const probeAt = r.modelHealth!.get(KEY)!.probeAt!
    expect(modelMeltdownGate(r, 'pa', 'mA')).toBe('probe-wait')
    expect(r.modelHealth!.get(KEY)!.probeAt).toBe(probeAt) // 时间基点未被第二请求覆盖
    expect(r.modelProbeCounts?.get(KEY)).toBe(1)
  })

  it(`探针间隔（${MODEL_PROBE_INTERVAL_MS}ms）过后 → 再次 probe，计数累加`, () => {
    const r = rt()
    melt(r)
    expire(r)
    expect(modelMeltdownGate(r, 'pa', 'mA')).toBe('probe')
    const h = r.modelHealth!.get(KEY)!
    h.probeAt = Date.now() - MODEL_PROBE_INTERVAL_MS - 1 // 手动拨回：模拟 60s 无新请求
    expect(modelMeltdownGate(r, 'pa', 'mA')).toBe('probe')
    expect(r.modelProbeCounts?.get(KEY)).toBe(2)
  })

  it('markModelProbe 直灌：条目不存在则建账并计数', () => {
    const r = rt()
    markModelProbe(r, 'pa', 'mX')
    expect(r.modelHealth?.get('pa\u0000mX')?.probeAt).toBeGreaterThan(0)
    expect(r.modelProbeCounts?.get('pa\u0000mX')).toBe(1)
  })
})

describe('model-meltdown-halfopen · recordModelOutcome 半开收口', () => {
  it('半开期 quota 失败 → 立即重熔断 15min（TTL 重算）、probeAt 清、错误窗口重置', () => {
    const r = rt()
    melt(r)
    expire(r)
    modelMeltdownGate(r, 'pa', 'mA') // 放行探针（登记 probeAt）
    const before = Date.now()
    recordModelOutcome(r, 'pa', 'mA', { ok: false, cls: 'quota' })
    const h = r.modelHealth!.get(KEY)!
    expect(h.meltdown_until).toBeGreaterThan(before + 800_000) // 全新 15min，而非「再攒 3 次」
    expect(h.meltdown_cls).toBe('quota')
    expect(h.probeAt).toBeUndefined()
    expect(h.errWindow.count).toBe(0) // 窗口重置：重熔断后从头累计
    expect(modelMeltdownGate(r, 'pa', 'mA')).toBe('melting') // 回到熔断态
  })

  it('半开期 ok → 解熔断且 probeAt 清（探针成功全量回摆），闸转 none', () => {
    const r = rt()
    melt(r)
    expire(r)
    expect(modelMeltdownGate(r, 'pa', 'mA')).toBe('probe')
    recordModelOutcome(r, 'pa', 'mA', { ok: true })
    const h = r.modelHealth!.get(KEY)!
    expect(h.meltdown_until).toBeUndefined()
    expect(h.meltdown_cls).toBeUndefined()
    expect(h.probeAt).toBeUndefined()
    expect(modelMeltdownGate(r, 'pa', 'mA')).toBe('none')
  })

  it('melting 期（TTL 未过期）quota 失败仍走 60s 窗口累计（既有语义：达阈值续期熔断），不走半开立即重熔断分支', () => {
    const r = rt()
    melt(r)
    const h = r.modelHealth!.get(KEY)!
    const before = Date.now()
    recordModelOutcome(r, 'pa', 'mA', { ok: false, cls: 'quota' })
    expect(h.errWindow.count).toBe(4) // 同一 60s 窗内继续累计（3 次已熔断 + 本笔）
    expect(h.meltdown_until).toBeGreaterThanOrEqual(before + 800_000) // 达阈值按既有口径续期
    expect(h.probeAt).toBeUndefined() // 未进半开：无探针登记
  })
})

// ---------------------------------------------------------------------------
// Part2 · relay 集成：半开探针在两个主模型角色决策点（M1 预改写 / M3 快速失败）的放行与收口。
const QUOTA_BODY = JSON.stringify({ error: { message: 'Insufficient Balance (request_id: 1)' } })
const ROUTED = '/v1/messages'

/** 按请求体 model 字段分流的 mock 上游（listen(0) 随机端口）：route(model) 定响应，记录模型名序列。 */
async function startModelMock(
  route: (model: string) => { status: number; body: string }
): Promise<{ url: string; seen: string[]; countOf: (m: string) => number; close: () => Promise<void> }> {
  const seen: string[] = []
  const s = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let model = ''
      try {
        model = (JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { model?: string }).model ?? ''
      } catch {
        /* 非 JSON 体按空模型处理 */
      }
      seen.push(model)
      const out = route(model)
      res.writeHead(out.status, { 'content-type': 'application/json' })
      res.end(out.body)
    })
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
  return {
    url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`,
    seen,
    countOf: (m: string) => seen.filter((x) => x === m).length,
    close: () => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r()) }),
  }
}

function providerCfg(over: Partial<ProviderConfig> = {}): ProviderConfig {
  return { name: 'p', base_url: 'http://127.0.0.1:1', protocol: 'anthropic', auth_style: 'bearer', key_ref: 'file:k', ...over }
}

function buildRt(providers: Record<string, ProviderConfig>): ReturnType<typeof buildRuntime> {
  return buildRuntime({ providers, profiles: {}, harness: {}, gateway: { auto_fallback: false } } as unknown as Config, 'tok')
}

function baseOn(cfg: Config, id: string, profileOver: Partial<ProfileConfig> = {}): ResolvedTarget {
  return {
    harness: 'test',
    profileName: 'p',
    profile: { name: 'p', provider: id, ...profileOver },
    provider: cfg.providers[id],
  }
}

function fwd(model: string): Record<string, unknown> {
  return { method: 'POST', path: ROUTED, headers: {}, body: Buffer.from(JSON.stringify({ model, messages: [] })), idleTimeoutMs: 5000, retries: 0 }
}

describe('model-meltdown-halfopen · relay 集成（M1 预改写闸门）', () => {
  it('probe 请求放行主模型真实出网；probe-wait 窗口内第二请求仍被预改写（上游只收到备用模型）', async () => {
    const h = fakeHome()
    // mA 回 500（非 quota：模型级不记账，半开态保持），mB 回 200
    const mock = await startModelMock((model) =>
      model === 'mB' ? { status: 200, body: '{"ok":true}' } : { status: 500, body: '{"error":{"message":"boom"}}' },
    )
    try {
      await setSecret('pa', 'sk-pa', 'file')
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa', model_fallback: { mA: 'mB' } })
      const r = buildRt({ pa })
      const cfg = r.config as Config
      melt(r)
      expire(r)
      // 第 1 发 = 探针：放行主模型 mA 真实出网（拿到真实 500），闸内登记
      const r1 = await forwardWithFailover(r, baseOn(cfg, 'pa'), fwd('mA') as never)
      expect(r1.status).toBe(500) // 真实上游响应原样回传（非本地合成）
      expect(mock.seen).toEqual(['mA'])
      expect(r.modelProbeCounts?.get(KEY)).toBe(1)
      expect(r.modelHealth!.get(KEY)!.probeAt).toBeDefined()
      // 第 2 发（探针窗口内）= probe-wait：仍预改写直落备用模型，主模型零往返
      const r2 = await forwardWithFailover(r, baseOn(cfg, 'pa'), fwd('mA') as never)
      expect(r2.status).toBe(200)
      expect(r2.modelAfter).toBe('mB')
      expect(mock.countOf('mA')).toBe(1)
      expect(mock.countOf('mB')).toBe(1)
      expect(r.modelProbeCounts?.get(KEY)).toBe(1) // probe-wait 不重复计数
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('探针撞上 402 额度：立即重熔断（不等攒 3 次），下一发又被预改写不触主模型', async () => {
    const h = fakeHome()
    const mock = await startModelMock((model) =>
      model === 'mB' ? { status: 200, body: '{"ok":true}' } : { status: 402, body: QUOTA_BODY },
    )
    try {
      await setSecret('pa', 'sk-pa', 'file')
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa', model_fallback: { mA: 'mB' } })
      const r = buildRt({ pa })
      const cfg = r.config as Config
      melt(r)
      expire(r)
      // 探针发 mA → 真实 402 → 半开失败立即重熔断 → 链尾合成 mB 兜底 200
      const r1 = await forwardWithFailover(r, baseOn(cfg, 'pa'), fwd('mA') as never)
      expect(r1.status).toBe(200)
      expect(r1.reason).toBe('fallback_to:mB')
      expect(mock.countOf('mA')).toBe(1)
      expect(mock.countOf('mB')).toBe(1)
      const hst = r.modelHealth!.get(KEY)!
      expect(hst.meltdown_until!).toBeGreaterThan(Date.now() + 800_000) // 全新 15min
      expect(hst.probeAt).toBeUndefined()
      expect(r.modelProbeCounts?.get(KEY)).toBe(1)
      // 下一发：已回 melting → 预改写直发 mB，主模型零上游往返
      const r2 = await forwardWithFailover(r, baseOn(cfg, 'pa'), fwd('mA') as never)
      expect(r2.status).toBe(200)
      expect(r2.modelAfter).toBe('mB')
      expect(mock.countOf('mA')).toBe(1) // 未再触主模型
      expect(mock.countOf('mB')).toBe(2)
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('探针 200：成功路喂模型级 ok（清熔断与 probeAt），后续流量全量回摆主模型', async () => {
    const h = fakeHome()
    const mock = await startModelMock(() => ({ status: 200, body: '{"ok":true}' }))
    try {
      await setSecret('pa', 'sk-pa', 'file')
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa', model_fallback: { mA: 'mB' } })
      const r = buildRt({ pa })
      const cfg = r.config as Config
      melt(r)
      expire(r)
      // 探针发 mA → 200：成功分支为已有 modelHealth 条目喂 ok → 解熔断
      const r1 = await forwardWithFailover(r, baseOn(cfg, 'pa'), fwd('mA') as never)
      expect(r1.status).toBe(200)
      expect(r1.modelAfter).toBe('mA') // 未改写：探针以原模型出网
      expect(r1.reason).toBeUndefined()
      const hst = r.modelHealth!.get(KEY)!
      expect(hst.meltdown_until).toBeUndefined()
      expect(hst.probeAt).toBeUndefined()
      expect(r.modelProbeCounts?.get(KEY)).toBe(1)
      // 后续请求闸为 none：照旧直发主模型（全量回摆）
      const r2 = await forwardWithFailover(r, baseOn(cfg, 'pa'), fwd('mA') as never)
      expect(r2.status).toBe(200)
      expect(mock.seen).toEqual(['mA', 'mA'])
    } finally {
      await mock.close()
      h.restore()
    }
  })
})

describe('model-meltdown-halfopen · relay 集成（M3 快速失败，无映射模型）', () => {
  it('probe 放行出网拿真实响应；probe-wait 窗口内继续本地 402 快速失败（零上游往返）', async () => {
    const h = fakeHome()
    // mZ 不在映射里；探针发回 500（非 quota，半开态保持）——若快速失败误拦，请求不会出网
    const mock = await startModelMock(() => ({ status: 500, body: '{"error":{"message":"boom"}}' }))
    try {
      await setSecret('pa', 'sk-pa', 'file')
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa', model_fallback: { mA: 'mB' } })
      const r = buildRt({ pa })
      const cfg = r.config as Config
      melt(r, 'pa', 'mZ')
      expire(r, 'pa', 'mZ')
      // 第 1 发 = 探针：真实出网（500 而非本地 402 回声）
      const r1 = await forwardWithFailover(r, baseOn(cfg, 'pa'), fwd('mZ') as never)
      expect(r1.status).toBe(500)
      expect(mock.seen).toEqual(['mZ'])
      expect(r.modelProbeCounts?.get('pa\u0000mZ')).toBe(1)
      // 第 2 发 = probe-wait：本地 402 快速失败（attempt 记 model_cooldown），不再撞上游
      const err2 = await forwardWithFailover(r, baseOn(cfg, 'pa'), fwd('mZ') as never).then(() => null, (e) => e)
      expect(err2).toBeInstanceOf(UpstreamError)
      expect((err2 as UpstreamError).status).toBe(402)
      expect((err2 as UpstreamError).cause).toBe('quota')
      expect((err2 as UpstreamError).attempts).toEqual([expect.objectContaining({ provider: 'pa', note: 'model_cooldown' })])
      expect(mock.seen).toEqual(['mZ']) // 零新增上游往返
      expect(r.modelProbeCounts?.get('pa\u0000mZ')).toBe(1)
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('探针拿真实 402：立即重熔断，下一发回到本地快速失败', async () => {
    const h = fakeHome()
    const mock = await startModelMock(() => ({ status: 402, body: QUOTA_BODY }))
    try {
      await setSecret('pa', 'sk-pa', 'file')
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa', model_fallback: { mA: 'mB' } })
      const r = buildRt({ pa })
      const cfg = r.config as Config
      melt(r, 'pa', 'mZ')
      expire(r, 'pa', 'mZ')
      // 探针发 mZ → 真实 402（有真实上游往返，非本地合成）→ 半开失败立即重熔断
      const r1 = await forwardWithFailover(r, baseOn(cfg, 'pa'), fwd('mZ') as never)
      expect(r1.status).toBe(402)
      expect(mock.seen).toEqual(['mZ'])
      const hst = r.modelHealth!.get('pa\u0000mZ')!
      expect(hst.meltdown_until!).toBeGreaterThan(Date.now() + 800_000)
      expect(hst.probeAt).toBeUndefined()
      // 下一发：melting → 本地快速失败，零上游往返
      const err2 = await forwardWithFailover(r, baseOn(cfg, 'pa'), fwd('mZ') as never).then(() => null, (e) => e)
      expect(err2).toBeInstanceOf(UpstreamError)
      expect((err2 as UpstreamError).status).toBe(402)
      expect((err2 as UpstreamError).attempts).toEqual([expect.objectContaining({ provider: 'pa', note: 'model_cooldown' })])
      expect(mock.seen).toEqual(['mZ'])
    } finally {
      await mock.close()
      h.restore()
    }
  })
})
