// ECONNRESET 重放边界定案（relay-reset-log-fixes 卡，2026-12-25）：
// - 默认（failover_on_reset 缺省 true）：reset 类传输错误照常切下一候选，attempts 留痕 note=reset_after_send
// - 严格模式（failover_on_reset = false）：reset 不切候选、不同候选原地重试也没了（retries 预算对 reset 失效），
//   就地落链尾终端出口（502 down_all + attempts 随行）；ECONNREFUSED 等确未送达错误照常切换（对照）
// - classifyAttemptError 细分：reset 类 attemptNote=reset_after_send（区别于 connect_failed），导出
//   的 isResetLikeError 分类口径（ECONNRESET/EPIPE vs 其它错误码互斥）
// 全部真实入口（不 mock 模块——isolate:false 共享注册表是雷区）；mock 上游 listen(0) 随机端口。
// ECONNRESET 造法：net server 收到请求字节后对连接 resetAndDestroy()（TCP 全平台可用；undici
// 侧表现为裸 Error(code=ECONNRESET)，裸 socket 实验核实，与真实链路 reset 形态一致）。

import { describe, expect, it } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import {
  forwardToUpstream,
  forwardWithFailover,
  isResetLikeError,
  UpstreamError,
} from '../src/gateway/relay.js'
import { buildRuntime } from '../src/gateway/state.js'
import { setSecret } from '../src/config/secrets.js'
import { fakeHome } from './helpers.js'
import type { Config, ProfileConfig, ProviderConfig } from '../src/config/types.js'
import type { ResolvedTarget } from '../src/gateway/state/types.js'

const BODY = Buffer.from(JSON.stringify({ model: 'm', messages: [] }))
const ROUTED = '/v1/messages'

interface Mock {
  url: string
  count: () => number
  close: () => Promise<void>
}

/** reset 上游：accept 后收到任何请求字节即对 socket 发 RST（无 resetAndDestroy 的环境回落 destroy） */
async function startResetServer(): Promise<Mock> {
  let conns = 0
  const s = net.createServer((sock) => {
    conns++
    sock.on('data', () => {
      try {
        sock.resetAndDestroy()
      } catch {
        sock.destroy()
      }
    })
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
  const close = () => new Promise<void>((r) => { ;(s as unknown as { closeAllConnections?: () => void }).closeAllConnections?.(); s.close(() => r()) })
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, count: () => conns, close }
}

/** 确未送达对照（ECONNREFUSED）：listen(0) 后关闭的确认关闭端口（同 relay.test.ts closedPort 手法） */
async function closedPortUrl(): Promise<string> {
  const s = http.createServer()
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
  const port = (s.address() as AddressInfo).port
  await new Promise<void>((r) => s.close(() => r()))
  return `http://127.0.0.1:${port}`
}

async function startOkMock(): Promise<Mock> {
  const reqs: http.IncomingMessage[] = []
  const s = http.createServer((_req, res) => {
    reqs.push(_req)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
  const close = () => new Promise<void>((r) => { s.closeAllConnections?.(); s.close(() => r()) })
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, count: () => reqs.length, close }
}

function providerCfg(over: Partial<ProviderConfig> = {}): ProviderConfig {
  return { name: 'p', base_url: 'http://127.0.0.1:1', protocol: 'anthropic', auth_style: 'bearer', key_ref: 'file:k', ...over }
}

function buildRt(providers: Record<string, ProviderConfig>, gateway: Record<string, unknown> = {}): ReturnType<typeof buildRuntime> {
  return buildRuntime({ providers, profiles: {}, harness: {}, gateway: { auto_fallback: false, ...gateway } } as unknown as Config, 'tok')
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
  return { method: 'POST', path: ROUTED, headers: {}, body: BODY, idleTimeoutMs: 5000, retries: 0, ...over }
}

describe('relay · ECONNRESET 重放边界（failover_on_reset）', () => {
  it('默认（开关缺省）：reset 照常切下一候选，attempts 首候选 note=reset_after_send', async () => {
    const h = fakeHome()
    const reset = await startResetServer()
    const pb = await startOkMock()
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      const pa = providerCfg({ name: 'pa', base_url: reset.url, key_ref: 'file:pa' })
      const pbcfg = providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb' })
      const rt = buildRt({ pa, pb: pbcfg })
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), {
        ...fwdOpts(),
        fallbackIds: ['pb'],
      } as never)
      expect(r.status).toBe(200)
      expect(r.usedProviderId).toBe('pb')
      expect(r.reason).toContain('replayed_from:pa')
      expect(reset.count()).toBe(1) // retries=0：reset 后不在原地重试，直接切链
      expect(pb.count()).toBe(1)
      expect(r.attempts?.[0]).toMatchObject({ provider: 'pa', note: 'reset_after_send' })
      expect(r.attempts?.[1]).toMatchObject({ provider: 'pb', status: 200 })
    } finally {
      await reset.close()
      await pb.close()
      h.restore()
    }
  })

  it('failover_on_reset=false：reset 不切候选（备用零触达），链尾 502 down_all + attempts 随行', async () => {
    const h = fakeHome()
    const reset = await startResetServer()
    const pb = await startOkMock()
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      const pa = providerCfg({ name: 'pa', base_url: reset.url, key_ref: 'file:pa' })
      const pbcfg = providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb' })
      const rt = buildRt({ pa, pb: pbcfg }, { failover_on_reset: false })
      const err = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), {
        ...fwdOpts(),
        fallbackIds: ['pb'],
      } as never).then(
        () => null,
        (e) => e,
      )
      expect(err).toBeInstanceOf(UpstreamError)
      expect((err as UpstreamError).status).toBe(502)
      expect((err as UpstreamError).routeReason).toBe('down_all')
      expect((err as UpstreamError).cause).toBe('connect_failed')
      expect((err as UpstreamError).attempts).toHaveLength(1)
      expect((err as UpstreamError).attempts?.[0]).toMatchObject({ provider: 'pa', note: 'reset_after_send' })
      // 严格模式边界：备用候选零触达、reset 上游也只被打了 1 次（就地重试同样被关掉）
      expect(reset.count()).toBe(1)
      expect(pb.count()).toBe(0)
      // 链上最后实际尝试候选随错误带出（dataplane 错误日志 provider/model 列数据源）
      expect((err as UpstreamError).lastProviderId).toBe('pa')
    } finally {
      await reset.close()
      await pb.close()
      h.restore()
    }
  })

  it('failover_on_reset=false 对照：ECONNREFUSED（确未送达）仍照常切候选', async () => {
    const h = fakeHome()
    const dead = await closedPortUrl()
    const pb = await startOkMock()
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      const pa = providerCfg({ name: 'pa', base_url: dead, key_ref: 'file:pa' })
      const pbcfg = providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb' })
      const rt = buildRt({ pa, pb: pbcfg }, { failover_on_reset: false })
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), {
        ...fwdOpts(),
        fallbackIds: ['pb'],
      } as never)
      expect(r.status).toBe(200)
      expect(r.usedProviderId).toBe('pb')
      expect(r.attempts?.[0]).toMatchObject({ provider: 'pa', note: 'connect_failed' })
      expect(pb.count()).toBe(1)
    } finally {
      await pb.close()
      h.restore()
    }
  })

  it('failover_on_reset=false：同候选原地立即重试（opts.retries）对 reset 类同样失效', async () => {
    const h = fakeHome()
    const reset = await startResetServer()
    const pb = await startOkMock()
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      const pa = providerCfg({ name: 'pa', base_url: reset.url, key_ref: 'file:pa' })
      const pbcfg = providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb' })
      // 默认开关 + retries=1：reset 走一次原地立即重试（连接被打 2 次）再切链——既有行为基线
      const rtDefault = buildRt({ pa, pb: pbcfg })
      const r = await forwardWithFailover(rtDefault, baseOn(rtDefault.config as Config, 'pa'), {
        ...fwdOpts({ retries: 1 }),
        fallbackIds: ['pb'],
      } as never)
      expect(r.status).toBe(200)
      expect(reset.count()).toBe(2)
      // 严格模式 + retries=1：reset 一次都不重发（连接只打 1 次），备用零触达
      //（pb mock 与默认段共用，先快照基线再断言「不再增长」）
      const pbBaseline = pb.count()
      const reset2 = await startResetServer()
      try {
        const pa2 = providerCfg({ name: 'pa', base_url: reset2.url, key_ref: 'file:pa' })
        const rtStrict = buildRt({ pa: pa2, pb: pbcfg }, { failover_on_reset: false })
        const err = await forwardWithFailover(rtStrict, baseOn(rtStrict.config as Config, 'pa'), {
          ...fwdOpts({ retries: 1 }),
          fallbackIds: ['pb'],
        } as never).then(
          () => null,
          (e) => e,
        )
        expect(err).toBeInstanceOf(UpstreamError)
        expect((err as UpstreamError).status).toBe(502)
        expect(reset2.count()).toBe(1)
        expect(pb.count()).toBe(pbBaseline)
      } finally {
        await reset2.close()
      }
    } finally {
      await reset.close()
      await pb.close()
      h.restore()
    }
  })
})

describe('relay · classifyAttemptError 细分（reset_after_send vs connect_failed）', () => {
  it('isResetLikeError：ECONNRESET/EPIPE 判 true（含 cause 包装），其它传输/超时码判 false', () => {
    expect(isResetLikeError({ code: 'ECONNRESET' })).toBe(true)
    expect(isResetLikeError({ code: 'EPIPE' })).toBe(true)
    expect(isResetLikeError({ cause: { code: 'ECONNRESET' } })).toBe(true)
    expect(isResetLikeError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toBe(true)
    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET']) {
      expect(isResetLikeError({ code })).toBe(false)
    }
    expect(isResetLikeError(new Error('no code'))).toBe(false)
    expect(isResetLikeError(undefined)).toBe(false)
  })

  it('真实入口分类：reset 上游 → attemptNote=reset_after_send；拒绝端口 → 无细分（走 connect_failed）', async () => {
    const h = fakeHome()
    const reset = await startResetServer()
    const dead = await closedPortUrl()
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      const rt = buildRt({
        pa: providerCfg({ name: 'pa', base_url: reset.url, key_ref: 'file:pa' }),
        pb: providerCfg({ name: 'pb', base_url: dead, key_ref: 'file:pb' }),
      })
      const cfg = rt.config as Config
      const errReset = await forwardToUpstream(rt, baseOn(cfg, 'pa'), fwdOpts() as never).then(
        () => null,
        (e) => e,
      )
      expect(errReset).toBeInstanceOf(UpstreamError)
      expect((errReset as UpstreamError).transport).toBe(true) // 未改判定：仍属可切换档
      expect((errReset as UpstreamError).attemptNote).toBe('reset_after_send')
      const errRefused = await forwardToUpstream(rt, baseOn(cfg, 'pb'), fwdOpts() as never).then(
        () => null,
        (e) => e,
      )
      expect(errRefused).toBeInstanceOf(UpstreamError)
      expect((errRefused as UpstreamError).transport).toBe(true)
      expect((errRefused as UpstreamError).attemptNote).toBeUndefined()
    } finally {
      await reset.close()
      h.restore()
    }
  })
})
