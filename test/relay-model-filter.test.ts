import { describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { forwardWithFailover } from '../src/gateway/relay.js'
import { buildRuntime, pickTarget, recordOutcome } from '../src/gateway/state.js'
import { setSecret } from '../src/config/secrets.js'
import { fakeHome } from './helpers.js'
import type { Config, ProfileConfig, ProviderConfig } from '../src/config/types.js'
import type { ResolvedTarget } from '../src/gateway/state/types.js'

// 候选模型相容过滤（2026-11-08 生产事故：bigmodel-2 限流 429 → 自动补尾把 glm-4.7 原样发往
// 不支持它的服务 → 必然 400 Unsupported model，整链失败且错误日志噪音掩盖真因；
// 2026-12-29 二次实证：熔断降级让窗口目标收到别家模型——网关代选的替代候选统一目录对账）：
// - 网关代选候选（窗口目标/手动链/下一个切换/自动补尾）按「别名改写后实际会发送的模型名」对照
//   候选服务目录，目录已管理（非空）且不含该模型的剔除
// - base 主选（客户端自身路由，含 harness 钉住）与「当前」槽人工钉定豁免：用户最强显式意图，
//   目录过期/手填模型名不拒服（宁放过不误杀）；客户端未点名模型时显式替代候选同样豁免
// - 目录未管理（models 缺省/空）不拦；扫描拿不准的 body 整体不过滤
// - 代选候选全部被剔且 base 不在链 → 链前 503「无候选可伺服该模型」（不进墙挨 400）
// 全部真实入口（不 mock 模块——isolate:false 共享注册表是雷区）；mock 上游 listen(0) 随机端口。

const ROUTED = '/v1/messages'

/** 可编程 mock 上游：handler 拿 (req, res, 序号) 自行写响应；记录收到的请求体。 */
async function startMock(handler: (req: http.IncomingMessage, res: http.ServerResponse, i: number, body: string) => void) {
  const reqs: { body: string }[] = []
  const s = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      reqs.push({ body })
      handler(req, res, reqs.length - 1, body)
    })
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
  const close = () => new Promise<void>((r) => { s.closeAllConnections?.(); s.close(() => r()) })
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, reqs, close }
}

function providerCfg(over: Partial<ProviderConfig> = {}): ProviderConfig {
  return { name: 'p', base_url: 'http://127.0.0.1:1', protocol: 'anthropic', auth_style: 'bearer', key_ref: 'file:k', ...over }
}

function buildRt(providers: Record<string, ProviderConfig>, gateway: Record<string, unknown> = {}): ReturnType<typeof buildRuntime> {
  // rate_limit_retries: 0 = 关掉 429 无头原地重试（relay-429-gate 新默认）——本套件验证的是模型过滤
  // 与切换语义，用例里的无头 429 一律按旧「即切链」走，重试行为归 relay-concurrency / relay-gaps 专测
  return buildRuntime({ providers, profiles: {}, harness: {}, gateway: { auto_fallback: true, rate_limit_retries: 0, ...gateway } } as unknown as Config, 'tok')
}

function baseOn(cfg: Config, id: string, profileOver: Partial<ProfileConfig> = {}): ResolvedTarget {
  return {
    harness: 'test',
    profileName: 'p',
    profile: { name: 'p', provider: id, ...profileOver },
    provider: cfg.providers[id],
  }
}

function fwdOpts(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { method: 'POST', path: ROUTED, headers: {}, body: Buffer.from(JSON.stringify({ model: 'glm-4.7', messages: [] })), idleTimeoutMs: 5000, retries: 0, ...over }
}

/** 目录条目快捷构造（source 随意，过滤只看键名存在） */
function catalog(...ids: string[]): Record<string, { source: 'fetched' }> {
  return Object.fromEntries(ids.map((id) => [id, { source: 'fetched' as const }]))
}

const ok200 = (_req: http.IncomingMessage, res: http.ServerResponse) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end('{"ok":true}')
}

describe('relay · 自动候选模型相容过滤', () => {
  it('主候选 429 → 目录不含请求模型的自动候选被剔除（model_mismatch 留痕），改发目录含模型的候选', async () => {
    const h = fakeHome()
    const pa = await startMock((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"rate limited"}}')
    })
    const pb = await startMock(ok200)
    const pc = await startMock(ok200) // 目录不含 glm-4.7：不应被重放
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      await setSecret('pc', 'sk-pc', 'file')
      const rt = buildRt(
        {
          pa: providerCfg({ name: 'pa', base_url: pa.url, key_ref: 'file:pa', models: catalog('glm-4.7') }),
          pb: providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb', models: catalog('glm-4.7') }),
          pc: providerCfg({ name: 'pc', base_url: pc.url, key_ref: 'file:pc', models: catalog('glm-4.6') }),
        },
        { failover_status_codes: [429] },
      )
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), fwdOpts() as never)
      expect(r.usedProviderId).toBe('pb')
      expect(r.reason).toBe('failover_to:pb,model_mismatch:pc,replayed_from:pa')
      expect(pc.reqs.length).toBe(0)
      expect(r.attempts).toEqual(
        expect.arrayContaining([
          { provider: 'pc', note: 'model_mismatch' },
          { provider: 'pa', status: 429, ms: expect.any(Number) },
          { provider: 'pb', status: 200, ms: expect.any(Number) },
        ]),
      )
    } finally {
      await Promise.all([pa.close(), pb.close(), pc.close()])
      h.restore()
    }
  })

  it('主候选直连成功（自动候选被预剔）：reason 为空、attempts 不随行——健康流量不打偏离标记', async () => {
    // 2026-11-26 用户实证：主选 200 直连也带 model_mismatch reason → warn 进错误环形缓冲、
    // 进不了成功页（okRing 只收无 reason 条目）。预剔是静态链构图不是已发生事件，直连成功不随行。
    const h = fakeHome()
    const pa = await startMock(ok200)
    const pc = await startMock(ok200) // 目录不含 glm-4.7：循环前被剔，但主选已直连成功
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pc', 'sk-pc', 'file')
      const rt = buildRt({
        pa: providerCfg({ name: 'pa', base_url: pa.url, key_ref: 'file:pa', models: catalog('glm-4.7') }),
        pc: providerCfg({ name: 'pc', base_url: pc.url, key_ref: 'file:pc', models: catalog('other-model') }),
      })
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), fwdOpts() as never)
      expect(r.usedProviderId).toBe('pa')
      expect(r.reason).toBeUndefined()
      expect(r.attempts).toBeUndefined() // 仅预剔 note + 单发成功 → 不随行
      expect(pc.reqs.length).toBe(0)
    } finally {
      await Promise.all([pa.close(), pc.close()])
      h.restore()
    }
  })

  it('主候选 429 退避原地重试成功 + 自动候选预剔：偏离真实发生，retried_429 与预剔留痕照常随行', async () => {
    const h = fakeHome()
    const pa = await startMock((_req, res, i) => {
      if (i === 0) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' })
        res.end('{"error":{"message":"rate limited"}}')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
    const pc = await startMock(ok200)
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pc', 'sk-pc', 'file')
      const rt = buildRt(
        {
          pa: providerCfg({ name: 'pa', base_url: pa.url, key_ref: 'file:pa', models: catalog('glm-4.7') }),
          pc: providerCfg({ name: 'pc', base_url: pc.url, key_ref: 'file:pc', models: catalog('other-model') }),
        },
        // 本用例专测原地重试与预剔留痕随行：显式选回预算（套件默认钉 0 走「即切链」旧口径）
        { rate_limit_retries: 1 },
      )
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), fwdOpts() as never)
      expect(r.usedProviderId).toBe('pa')
      expect(r.reason).toBe('retried_429:pa,model_mismatch:pc')
      // attempts 是「每真实发送迭代一条」（首发+重试合并为一条，ms 为整段墙钟）+ 头部预剔 note
      expect(r.attempts).toEqual(
        expect.arrayContaining([
          { provider: 'pc', note: 'model_mismatch' },
          { provider: 'pa', status: 200, ms: expect.any(Number) },
        ]),
      )
    } finally {
      await Promise.all([pa.close(), pc.close()])
      h.restore()
    }
  })

  it('目录未管理（models 缺省）的自动候选不拦：照常改发', async () => {
    const h = fakeHome()
    const pa = await startMock((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"rate limited"}}')
    })
    const pb = await startMock(ok200)
    const pc = await startMock(ok200) // 目录已管理但不含 glm-4.7：剔除
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      await setSecret('pc', 'sk-pc', 'file')
      const rt = buildRt(
        {
          pa: providerCfg({ name: 'pa', base_url: pa.url, key_ref: 'file:pa', models: catalog('glm-4.7') }),
          pb: providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb' }), // 未拉取过目录
          pc: providerCfg({ name: 'pc', base_url: pc.url, key_ref: 'file:pc', models: catalog('glm-4.6') }),
        },
        { failover_status_codes: [429] },
      )
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), fwdOpts() as never)
      expect(r.usedProviderId).toBe('pb')
      expect(r.reason).toBe('failover_to:pb,model_mismatch:pc,replayed_from:pa')
      expect(pc.reqs.length).toBe(0)
    } finally {
      await Promise.all([pa.close(), pb.close(), pc.close()])
      h.restore()
    }
  })

  it('手动 fallback 目录不含请求模型 + 429 切换 → 相容闸门拦下：不进墙改发，429 原样回传（2026-11-29 实证口径）', async () => {
    const h = fakeHome()
    const pa = await startMock((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"rate limited"}}')
    })
    const pb = await startMock(ok200)
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      const rt = buildRt(
        {
          pa: providerCfg({ name: 'pa', base_url: pa.url, key_ref: 'file:pa', models: catalog('glm-4.7') }),
          pb: providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb', models: catalog('glm-4.6') }),
        },
        { failover_status_codes: [429], auto_fallback: false },
      )
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), { ...fwdOpts(), fallbackIds: ['pb'] } as never)
      // 旧口径（显式配置必改发）会把可重试 429 降级成 Unsupported-model 400 且掩盖真因——
      // 2026-11-29 生产实证后改为：剩余候选全部不容时留在主候选，429 原样回传由客户端退避自愈
      expect(r.status).toBe(429)
      expect(r.usedProviderId).toBe('pa')
      expect(r.reason).toBe('model_mismatch:pb')
      expect(pb.reqs.length).toBe(0)
      expect(await r.body.text()).toBe('{"error":{"message":"rate limited"}}')
      expect(r.attempts).toEqual(
        expect.arrayContaining([
          { provider: 'pa', status: 429, ms: expect.any(Number) },
          { provider: 'pb', note: 'model_mismatch' },
        ]),
      )
    } finally {
      await Promise.all([pa.close(), pb.close()])
      h.restore()
    }
  })

  it('手动 fallback 显式模型映射（<provider>:<model>）映射目标在目录 → 闸门放行照常改发', async () => {
    const h = fakeHome()
    const pa = await startMock((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"rate limited"}}')
    })
    const pb = await startMock(ok200)
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      const rt = buildRt(
        {
          pa: providerCfg({ name: 'pa', base_url: pa.url, key_ref: 'file:pa', models: catalog('glm-4.7') }),
          pb: providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb', models: catalog('glm-4.6') }),
        },
        { failover_status_codes: [429], auto_fallback: false },
      )
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), { ...fwdOpts(), fallbackIds: ['pb:glm-4.6'] } as never)
      expect(r.usedProviderId).toBe('pb')
      expect(r.reason).toBe('failover_to:pb,replayed_from:pa')
      expect(pb.reqs.length).toBe(1)
    } finally {
      await Promise.all([pa.close(), pb.close()])
      h.restore()
    }
  })

  it('别名改写后对账：profile 别名映射到的模型名不在候选目录 → 剔除；实际发送别名结果', async () => {
    const h = fakeHome()
    const pa = await startMock((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"rate limited"}}')
    })
    const pb = await startMock(ok200)
    const pc = await startMock(ok200)
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      await setSecret('pc', 'sk-pc', 'file')
      const rt = buildRt(
        {
          pa: providerCfg({ name: 'pa', base_url: pa.url, key_ref: 'file:pa', models: catalog('glm-4.7') }),
          pb: providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb', models: catalog('glm-4.7') }),
          pc: providerCfg({ name: 'pc', base_url: pc.url, key_ref: 'file:pc', models: catalog('other-model') }),
        },
        { failover_status_codes: [429] },
      )
      const base = baseOn(rt.config as Config, 'pa', { aliases: { 'my-glm': 'glm-4.7' } })
      const r = await forwardWithFailover(rt, base, fwdOpts({ body: Buffer.from(JSON.stringify({ model: 'my-glm', messages: [] })) }) as never)
      expect(r.usedProviderId).toBe('pb')
      expect(r.reason).toBe('failover_to:pb,model_mismatch:pc,replayed_from:pa')
      expect(JSON.parse(pb.reqs[0].body).model).toBe('glm-4.7') // 改写层与过滤层同源：实际发送别名结果
      expect(pc.reqs.length).toBe(0)
    } finally {
      await Promise.all([pa.close(), pb.close(), pc.close()])
      h.restore()
    }
  })

  it('claude-* 内置名兜底改写参与对账：default_model 在候选目录 → 保留，不在 → 剔除', async () => {
    const h = fakeHome()
    const pa = await startMock((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"rate limited"}}')
    })
    const pb = await startMock(ok200)
    const pc = await startMock(ok200)
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      await setSecret('pc', 'sk-pc', 'file')
      const rt = buildRt(
        {
          pa: providerCfg({ name: 'pa', base_url: pa.url, key_ref: 'file:pa', models: catalog('glm-4.7') }),
          pb: providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb', models: catalog('glm-4.7') }),
          pc: providerCfg({ name: 'pc', base_url: pc.url, key_ref: 'file:pc', models: catalog('other-model') }),
        },
        { failover_status_codes: [429] },
      )
      const base = baseOn(rt.config as Config, 'pa', { default_model: 'glm-4.7' })
      const r = await forwardWithFailover(rt, base, fwdOpts({ body: Buffer.from(JSON.stringify({ model: 'claude-sonnet-4-5', messages: [] })) }) as never)
      expect(r.usedProviderId).toBe('pb')
      expect(r.reason).toBe('failover_to:pb,model_mismatch:pc,replayed_from:pa')
      expect(pc.reqs.length).toBe(0)
    } finally {
      await Promise.all([pa.close(), pb.close(), pc.close()])
      h.restore()
    }
  })

  it('body 无 model 键：按 default_model 对账（与改写层注入行为同口径）', async () => {
    const h = fakeHome()
    const pa = await startMock((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"rate limited"}}')
    })
    const pb = await startMock(ok200)
    const pc = await startMock(ok200)
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      await setSecret('pc', 'sk-pc', 'file')
      const rt = buildRt(
        {
          pa: providerCfg({ name: 'pa', base_url: pa.url, key_ref: 'file:pa', models: catalog('glm-4.7') }),
          pb: providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb', models: catalog('glm-4.7') }),
          pc: providerCfg({ name: 'pc', base_url: pc.url, key_ref: 'file:pc', models: catalog('other-model') }),
        },
        { failover_status_codes: [429] },
      )
      const base = baseOn(rt.config as Config, 'pa', { default_model: 'glm-4.7' })
      const r = await forwardWithFailover(rt, base, fwdOpts({ body: Buffer.from(JSON.stringify({ messages: [] })) }) as never)
      expect(r.usedProviderId).toBe('pb')
      expect(r.reason).toBe('failover_to:pb,model_mismatch:pc,replayed_from:pa')
      expect(JSON.parse(pb.reqs[0].body).model).toBe('glm-4.7') // 改写层给无 model 请求注入 default_model
      expect(pc.reqs.length).toBe(0)
    } finally {
      await Promise.all([pa.close(), pb.close(), pc.close()])
      h.restore()
    }
  })

  it('body 扫描拿不准（含转义键）→ 整体不过滤：宁放过不误杀', async () => {
    const h = fakeHome()
    const pa = await startMock((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"rate limited"}}')
    })
    const pb = await startMock(ok200) // 目录不含 glm-4.7：扫描拿不准时仍应被尝试
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      const rt = buildRt(
        {
          pa: providerCfg({ name: 'pa', base_url: pa.url, key_ref: 'file:pa', models: catalog('glm-4.7') }),
          pb: providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb', models: catalog('other-model') }),
        },
        { failover_status_codes: [429] },
      )
      const body = Buffer.from('{"a\\u0041":1,"model":"glm-4.7"}') // 转义键 → 浅扫描放弃（null）
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), fwdOpts({ body }) as never)
      expect(r.usedProviderId).toBe('pb')
      expect(r.reason).toBe('failover_to:pb,replayed_from:pa') // 无 model_mismatch
      expect(pb.reqs.length).toBe(1)
    } finally {
      await Promise.all([pa.close(), pb.close()])
      h.restore()
    }
  })

  it('非 routed path：模型过滤不参与（改写层同样不生效），候选照旧', async () => {
    const h = fakeHome()
    const pa = await startMock((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"rate limited"}}')
    })
    const pb = await startMock(ok200)
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      const rt = buildRt(
        {
          pa: providerCfg({ name: 'pa', base_url: pa.url, key_ref: 'file:pa', models: catalog('glm-4.7') }),
          pb: providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb', models: catalog('other-model') }),
        },
        { failover_status_codes: [429] },
      )
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), fwdOpts({ path: '/v1/other' }) as never)
      expect(r.usedProviderId).toBe('pb')
      expect(r.reason).toBe('failover_to:pb,replayed_from:pa')
      expect(pb.reqs.length).toBe(1)
    } finally {
      await Promise.all([pa.close(), pb.close()])
      h.restore()
    }
  })

  it('窗口目标目录已管理且不含请求模型 → 替代目标预剔，直落 base 兜底（fix-misroute-chain ②：2026-12-29 事故形态）', async () => {
    // 事故还原：custom-4（base）熔断期间窗口目标 xiaomi 只伺服 mimo，请求带的却是
    // hs-deepseek-flash-latest → 送过去必 400。②后窗口目标进循环前被剔，请求直落 base 兜底
    const h = fakeHome()
    const pa = await startMock(ok200)
    const pc = await startMock(ok200) // 目录不含 glm-4.7：预剔，不应被请求
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pc', 'sk-pc', 'file')
      const rt = buildRt(
        {
          pa: providerCfg({ name: 'pa', base_url: pa.url, key_ref: 'file:pa', models: catalog('glm-4.7') }),
          pc: providerCfg({ name: 'pc', base_url: pc.url, key_ref: 'file:pc', models: catalog('glm-4.6') }),
        },
        { auto_failover: true, schedule: { enabled: true, windows: [{ start: '00:00', end: '23:59', target: 'pc' }] } },
      )
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), fwdOpts() as never)
      expect(r.usedProviderId).toBe('pa') // base 兜底接住（豁免对账）
      expect(r.status).toBe(200)
      expect(r.reason).toBe('failover_to:pa,model_mismatch:pc') // pc 从未真实发送：无 replayed_from
      expect(r.attempts).toEqual([
        { provider: 'pc', note: 'model_mismatch' },
        { provider: 'pa', status: 200, ms: expect.any(Number) },
      ])
      expect(pc.reqs.length).toBe(0) // 不进墙：零上游请求
    } finally {
      await Promise.all([pa.close(), pc.close()])
      h.restore()
    }
  })

  it('base 熔断 + 窗口目标目录不容 → 链前 503「无候选可伺服该模型」，零上游请求', async () => {
    const h = fakeHome()
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pc', 'sk-pc', 'file')
      const rt = buildRt(
        {
          pa: providerCfg({ name: 'pa', base_url: 'http://127.0.0.1:1', key_ref: 'file:pa', models: catalog('glm-4.7') }),
          pc: providerCfg({ name: 'pc', base_url: 'http://127.0.0.1:1', key_ref: 'file:pc', models: catalog('glm-4.6') }),
        },
        { auto_failover: true, schedule: { enabled: true, windows: [{ start: '00:00', end: '23:59', target: 'pc' }] } },
      )
      // base 打进熔断（connect 档 3 次即熔断 60s）：不在链；窗口目标目录不容：预剔 → cands 空
      for (let i = 0; i < 3; i++) recordOutcome(rt, 'pa', { ok: false, cls: 'connect' })
      await expect(forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), fwdOpts() as never)).rejects.toMatchObject({
        status: 503,
        routeReason: 'model_mismatch',
        message: expect.stringContaining('没有候选可伺服'),
        attempts: [{ provider: 'pc', note: 'model_mismatch' }],
      })
    } finally {
      h.restore()
    }
  })

  it('base 主选客户端点名未知模型 → 透传不拦（豁免对账：模型归客户端管），404 model 体由 carve-out 接手切目录含模型的备用', async () => {
    const h = fakeHome()
    const pa = await startMock((_req, res) => {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{"error":{"code":"UnsupportedModel","message":"The requested model does not support the coding plan feature."}}')
    })
    const pb = await startMock(ok200)
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      const rt = buildRt({
        pa: providerCfg({ name: 'pa', base_url: pa.url, key_ref: 'file:pa' }), // base：目录过期/未管理都透传
        pb: providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb', models: catalog('glm-4.7') }),
      })
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), { ...fwdOpts(), fallbackIds: ['pb'] } as never)
      // base 主选真实发送（404 model 体）→ carve-out 视同额度类切换 → 落目录含模型的 pb
      expect(r.usedProviderId).toBe('pb')
      expect(r.reason).toBe('failover_to:pb,model_mismatch:pa,replayed_from:pa')
      expect(pa.reqs.length).toBe(1)
    } finally {
      await Promise.all([pa.close(), pb.close()])
      h.restore()
    }
  })

  it('pickTarget 给自动补尾候选打 auto 标记；主候选与手动链不打', async () => {
    const h = fakeHome()
    try {
      const rt = buildRt({
        pa: providerCfg({ name: 'pa', base_url: 'http://127.0.0.1:1', key_ref: 'file:pa' }),
        pb: providerCfg({ name: 'pb', base_url: 'http://127.0.0.1:1', key_ref: 'file:pb' }),
      })
      const picked = pickTarget(rt, baseOn(rt.config as Config, 'pa'), undefined)
      expect(picked.ok).toBe(true)
      const ordered = (picked as { ok: true; ordered: { providerId: string; auto?: boolean }[] }).ordered
      expect(ordered.map((c) => c.providerId)).toEqual(['pa', 'pb'])
      expect(ordered[0].auto).toBeUndefined()
      expect(ordered[1].auto).toBe(true)
    } finally {
      h.restore()
    }
  })
})
