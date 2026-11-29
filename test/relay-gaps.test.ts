import { describe, expect, it } from 'vitest'
import http from 'node:http'
import zlib from 'node:zlib'
import type { AddressInfo } from 'node:net'
import {
  forwardToUpstream,
  forwardWithFailover,
  readBodyBounded,
  readUpstreamErrorText,
  rewriteModel,
  topLevelModel,
  translateUpstreamError,
  UPSTREAM_ERROR_DECOMPRESS_MAX_BYTES,
  UpstreamError,
} from '../src/gateway/relay.js'
import { acquireProviderSlot } from '../src/gateway/concurrency.js'
import { buildRuntime, recordOutcome } from '../src/gateway/state.js'
import { recordModelOutcome } from '../src/gateway/state/routing.js'
import { setSecret } from '../src/config/secrets.js'
import { fakeHome } from './helpers.js'
import type { Config, ProfileConfig, ProviderConfig } from '../src/config/types.js'
import type { ResolvedTarget } from '../src/gateway/state/types.js'

// relay.ts 缺口补测（卡 test-gap-gateway-util，2026-11-07 coverage 现场）：
// - forwardWithFailover：down_all 前置、并发闸排队超时跳候选 / 客户端断开上抛、
//   429 Retry-After 原地退避（含退避中断开）、failover_status_codes 白名单切换（5xx recordOutcome + 排空）、
//   全候选 transport 失败耗尽的 down_all 收尾
// - forwardToUpstream：x-api-key 鉴权风格、响应头超时分类（transport='timeout'）
// - 纯函数：topLevelModel 浅扫描鲁棒性、rewriteModel 全量解析回落路径、translateUpstreamError 无 model 占位、
//   readUpstreamErrorText 各压缩形态
// 全部真实入口（不 mock 模块——isolate:false 共享注册表是雷区）；mock 上游 listen(0) 随机端口。

const BODY = Buffer.from(JSON.stringify({ model: 'm', messages: [] }))
const ROUTED = '/v1/messages'

interface Mock {
  url: string
  count: () => number
  close: () => Promise<void>
}

/** 可编程 mock 上游：handler 拿 (req, res, 序号) 自行写响应；记录收到的请求头。 */
async function startMock(handler: (req: http.IncomingMessage, res: http.ServerResponse, i: number) => void): Promise<Mock & { reqs: http.IncomingMessage[] }> {
  const reqs: http.IncomingMessage[] = []
  const s = http.createServer((req, res) => {
    reqs.push(req)
    handler(req, res, reqs.length - 1)
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
  const close = () => new Promise<void>((r) => { s.closeAllConnections?.(); s.close(() => r()) })
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, reqs, count: () => reqs.length, close }
}

const ok200 = (_req: http.IncomingMessage, res: http.ServerResponse) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end('{"ok":true}')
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

describe('relay · forwardWithFailover 路由态与并发闸分支', () => {
  it('候选全部熔断：pickTarget down_all 前置短路，503 + routeReason=down_all，不打上游', async () => {
    const pa = providerCfg({ name: 'pa' })
    const rt = buildRt({ pa })
    // connect 类 3 次 → 熔断 60s
    for (let i = 0; i < 3; i++) recordOutcome(rt, 'pa', { ok: false, cls: 'connect' })
    const err = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), fwdOpts() as never).then(
      () => null,
      (e) => e,
    )
    expect(err).toBeInstanceOf(UpstreamError)
    expect((err as UpstreamError).status).toBe(503)
    expect((err as UpstreamError).routeReason).toBe('down_all')
  })

  it('并发闸排队超时且链中还有候选：跳到下一家（queue_full 留痕），不再回 429', async () => {
    const h = fakeHome()
    const mock = await startMock((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa', max_concurrency: 1 })
      const pb = providerCfg({ name: 'pb', base_url: mock.url, key_ref: 'file:pb' })
      const rt = buildRt({ pa, pb }, { queue_wait_ms: 30 })
      const cfg = rt.config as Config
      const held = await acquireProviderSlot(rt, 'pa', 1, 1000, undefined) // 占满 pa 唯一槽位
      try {
        const r = await forwardWithFailover(rt, baseOn(cfg, 'pa'), {
          ...fwdOpts(),
          fallbackIds: ['pb'],
        } as never)
        expect(r.usedProviderId).toBe('pb')
        expect(r.status).toBe(200)
        expect(r.reason).toContain('queue_full:pa')
        expect(r.reason).toContain('failover_to:pb')
        expect(r.reason).toContain('replayed_from:pa')
      } finally {
        held.release()
      }
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('客户端已断开时取并发槽：aborted 错误原样上抛（不走 429 包装、不迭代候选）', async () => {
    const pa = providerCfg({ name: 'pa', max_concurrency: 1 })
    const rt = buildRt({ pa })
    const cfg = rt.config as Config
    const held = await acquireProviderSlot(rt, 'pa', 1, 1000, undefined)
    try {
      const ctrl = new AbortController()
      ctrl.abort()
      await expect(
        forwardWithFailover(rt, baseOn(cfg, 'pa'), { ...fwdOpts(), signal: ctrl.signal } as never)
      ).rejects.toThrow('aborted')
    } finally {
      held.release()
    }
  })

  it('上游 429 带 Retry-After ≤5s：原地退避后同候选重试一次（retried_429 留痕）', async () => {
    const h = fakeHome()
    const mock = await startMock((_req, res, i) => {
      if (i === 0) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' })
        res.end('{"error":{"message":"rate limited"}}')
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
      }
    })
    try {
      await setSecret('pa', 'sk-pa', 'file')
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa' })
      const rt = buildRt({ pa })
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), fwdOpts() as never)
      expect(r.status).toBe(200)
      expect(r.reason).toBe('retried_429:pa')
      expect(mock.count()).toBe(2)
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('上游 429 无 Retry-After：按 1s 固定退避原地重试（无头不再直接切链，2026-11-29 实证口径）', async () => {
    const h = fakeHome()
    const mock = await startMock((_req, res, i) => {
      if (i === 0) {
        res.writeHead(429, { 'content-type': 'application/json' })
        res.end('{"error":{"message":"rate limited"}}')
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
      }
    })
    try {
      await setSecret('pa', 'sk-pa', 'file')
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa' })
      const rt = buildRt({ pa })
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), fwdOpts() as never)
      expect(r.status).toBe(200)
      expect(r.reason).toBe('retried_429:pa')
      expect(mock.count()).toBe(2)
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('429 重试预算整链共享：预算耗尽后切链，不再按候选重置（rate_limit_retries: 1）', async () => {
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
          pa: providerCfg({ name: 'pa', base_url: pa.url, key_ref: 'file:pa' }),
          pb: providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb' }),
        },
        { failover_status_codes: [429], rate_limit_retries: 1 },
      )
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), { ...fwdOpts(), fallbackIds: ['pb'] } as never)
      expect(r.usedProviderId).toBe('pb')
      expect(pa.count()).toBe(2) // 首发 + 预算内原地重试一发；到 pb 时预算已清零，不再原地重试
      expect(pb.count()).toBe(1)
      expect(r.reason).toBe('failover_to:pb,retried_429:pa,replayed_from:pa')
    } finally {
      await Promise.all([pa.close(), pb.close()])
      h.restore()
    }
  })

  it('429 额度耗尽体（quota 特征）不原地重试：直接切链——重试只放大账单', async () => {
    const h = fakeHome()
    const pa = await startMock((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"额度已用尽，请充值后重试"}}')
    })
    const pb = await startMock(ok200)
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      const rt = buildRt(
        {
          pa: providerCfg({ name: 'pa', base_url: pa.url, key_ref: 'file:pa' }),
          pb: providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb' }),
        },
        { failover_status_codes: [429] },
      )
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), { ...fwdOpts(), fallbackIds: ['pb'] } as never)
      expect(r.usedProviderId).toBe('pb')
      expect(pa.count()).toBe(1) // 缺省预算 2 也没花在额度体上：排空判别后直接切
      expect(r.reason).toBe('failover_to:pb,replayed_from:pa')
    } finally {
      await Promise.all([pa.close(), pb.close()])
      h.restore()
    }
  })

  it('rate_limit_retries: 0 → 无头 429 不原地重试即切链（旧「429 即切」口径回归）', async () => {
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
          pa: providerCfg({ name: 'pa', base_url: pa.url, key_ref: 'file:pa' }),
          pb: providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb' }),
        },
        { failover_status_codes: [429], rate_limit_retries: 0 },
      )
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), { ...fwdOpts(), fallbackIds: ['pb'] } as never)
      expect(r.usedProviderId).toBe('pb')
      expect(pa.count()).toBe(1)
      expect(pb.count()).toBe(1)
    } finally {
      await Promise.all([pa.close(), pb.close()])
      h.restore()
    }
  })

  it('切换闸门 catch 路径：主候选连接失败 + 剩余候选目录全不容 → 上抛连接错误，不进墙改发', async () => {
    const h = fakeHome()
    const pb = await startMock(ok200)
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      const rt = buildRt(
        {
          pa: providerCfg({ name: 'pa', base_url: 'http://127.0.0.1:1', key_ref: 'file:pa' }), // 连接拒绝 → transport 类
          pb: providerCfg({ name: 'pb', base_url: pb.url, key_ref: 'file:pb', models: { 'other-model': { source: 'fetched' } } as never }),
        },
        { failover_status_codes: [429], auto_fallback: false },
      )
      const err = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), { ...fwdOpts(), fallbackIds: ['pb'] } as never).then(
        () => null,
        (e) => e,
      )
      expect(err).toBeInstanceOf(UpstreamError)
      expect(pb.count()).toBe(0) // 剩余全不容：不把改发送进必败候选，连接错误原样上抛（客户端可重试）
      expect((err as UpstreamError).attempts).toEqual(
        expect.arrayContaining([{ provider: 'pa', note: 'connect_failed', ms: expect.any(Number) }]),
      )
    } finally {
      await pb.close()
      h.restore()
    }
  })

  it('429 退避等待期间客户端断开：sleep 中止、错误上抛，不再打第二发', async () => {
    const h = fakeHome()
    const mock = await startMock((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3' })
      res.end('{"error":{"message":"rate limited"}}')
    })
    try {
      await setSecret('pa', 'sk-pa', 'file')
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa' })
      const rt = buildRt({ pa })
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 80)
      try {
        await expect(
          forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), { ...fwdOpts(), signal: ctrl.signal } as never)
        ).rejects.toThrow('aborted')
        expect(mock.count()).toBe(1)
      } finally {
        clearTimeout(timer)
      }
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('failover_status_codes 白名单含 500：首候选 5xx 记账 + 排空后切下一候选', async () => {
    const h = fakeHome()
    const bad = await startMock((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"boom"}}')
    })
    const good = await startMock((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      const pa = providerCfg({ name: 'pa', base_url: bad.url, key_ref: 'file:pa' })
      const pb = providerCfg({ name: 'pb', base_url: good.url, key_ref: 'file:pb' })
      const rt = buildRt({ pa, pb }, { failover_status_codes: [500] })
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), {
        ...fwdOpts(),
        fallbackIds: ['pb'],
      } as never)
      expect(r.usedProviderId).toBe('pb')
      expect(r.reason).toBe('failover_to:pb,replayed_from:pa')
      expect(bad.count()).toBe(1) // 排空后切换，不重试同候选
    } finally {
      await bad.close()
      await good.close()
      h.restore()
    }
  })

  it('全部候选 transport 层失败（连接拒绝）：耗尽后收尾 502 down_all（非 skip_all）', async () => {
    const h = fakeHome()
    // 先起再关：拿到一个必然无人监听的端口
    const s = http.createServer()
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
    const port = (s.address() as AddressInfo).port
    await new Promise<void>((r) => s.close(() => r()))
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pb', 'sk-pb', 'file')
      const dead = `http://127.0.0.1:${port}`
      const pa = providerCfg({ name: 'pa', base_url: dead, key_ref: 'file:pa' })
      const pb = providerCfg({ name: 'pb', base_url: dead, key_ref: 'file:pb' })
      const rt = buildRt({ pa, pb })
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
      expect((err as UpstreamError).message).toContain('连接失败')
    } finally {
      h.restore()
    }
  })
})

describe('relay · forwardToUpstream 鉴权与超时分类', () => {
  it('auth_style=x-api-key：注入 x-api-key 头且不带 authorization', async () => {
    const h = fakeHome()
    const mock = await startMock((req, res) => {
      void req
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
    try {
      await setSecret('pk', 'sk-x', 'file')
      const pk = providerCfg({ name: 'pk', base_url: mock.url, key_ref: 'file:pk', auth_style: 'x-api-key' })
      const rt = buildRt({ pk })
      const r = await forwardToUpstream(rt, baseOn(rt.config as Config, 'pk'), fwdOpts() as never)
      expect(r.status).toBe(200)
      expect(mock.reqs[0].headers['x-api-key']).toBe('sk-x')
      expect(mock.reqs[0].headers.authorization).toBeUndefined()
      expect(mock.reqs[0].headers['anthropic-version']).toBe('2023-06-01')
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('响应头超时（headers_timeout_ms）：transport=timeout 分类与专属文案，与连接失败区分', async () => {
    const h = fakeHome()
    const hold = await startMock(() => { /* 收下连接但永不响应 */ })
    try {
      await setSecret('pt', 'sk-pt', 'file')
      const pt = providerCfg({ name: 'pt', base_url: hold.url, key_ref: 'file:pt' })
      const rt = buildRt({ pt }, { headers_timeout_ms: 60 })
      const err = await forwardToUpstream(rt, baseOn(rt.config as Config, 'pt'), fwdOpts() as never).then(
        () => null,
        (e) => e,
      )
      expect(err).toBeInstanceOf(UpstreamError)
      expect((err as UpstreamError).status).toBe(502)
      expect((err as UpstreamError).transport).toBe('timeout')
      expect((err as UpstreamError).message).toContain('响应头超时')
    } finally {
      await hold.close()
      h.restore()
    }
  })
})

describe('relay · topLevelModel 浅扫描鲁棒性（拿不准一律 null 回落全量解析）', () => {
  it('非顶层对象 / 截断体 / 转义键 / 非法转义值 → null', () => {
    expect(topLevelModel(Buffer.from(''))).toBeNull()
    expect(topLevelModel(Buffer.from('[1,2]'))).toBeNull()
    expect(topLevelModel(Buffer.from('{'))).toBeNull() // 顶层键截断
    expect(topLevelModel(Buffer.from('{"a'))).toBeNull() // 键名截断
    expect(topLevelModel(Buffer.from('{"a"'))).toBeNull() // 缺冒号前截断
    expect(topLevelModel(Buffer.from('{"a":'))).toBeNull() // 冒号后截断
    expect(topLevelModel(Buffer.from('{"mo\\u0064el":"m"}'))).toBeNull() // 转义键放弃对比
    expect(topLevelModel(Buffer.from('{"model":"unterminated'))).toBeNull() // 字符串值截断
    expect(topLevelModel(Buffer.from('{"model":"bad\\uZZ"}'))).toBeNull() // 值解码失败
    // } 后残留垃圾是宽容侧的启发式：完整顶层对象已闭合即取值（无效体上游同样拒绝，
    // 网关不做前置校验）——行为锚点，非缺陷
    expect(topLevelModel(Buffer.from('{"model":"m"} trail'))).toBe('m')
  })

  it('嵌套结构 / 标量值跳过后仍取到顶层 model；重复键取最后；非字符串 model → undefined', () => {
    expect(topLevelModel(Buffer.from('{"a":{"b":"c"},"model":"m"}'))).toBe('m')
    expect(topLevelModel(Buffer.from('{"a":[1,{"b":"x"}],"model":"m"}'))).toBe('m')
    expect(topLevelModel(Buffer.from('{"n":5,"model":"m"}'))).toBe('m')
    expect(topLevelModel(Buffer.from('{"model":123}'))).toBeUndefined()
    expect(topLevelModel(Buffer.from('{"model":null}'))).toBeUndefined()
    expect(topLevelModel(Buffer.from('{"model":"a","model":"b"}'))).toBe('b')
  })
})

describe('relay · rewriteModel 全量解析回落路径（scan=null 时与原实现逐字节等价）', () => {
  function tgt(profileOver: Partial<ProfileConfig> = {}, modelOverride?: string): ResolvedTarget {
    return {
      harness: 'test',
      profileName: 'p',
      profile: { name: 'p', provider: 'pa', ...profileOver },
      provider: providerCfg({ name: 'pa' }),
      ...(modelOverride ? { modelOverride } : {}),
    }
  }
  const CHAT = '/v1/chat/completions'

  it('非 JSON / 数组体 / 标量体：需改写但无处可写 → 原样透传不谎报', () => {
    const t = tgt({ default_model: 'dm', aliases: { m1: 'm2' } })
    expect(rewriteModel(t, Buffer.from('not-json'), CHAT).modelAfter).toBeUndefined()
    const arr = rewriteModel(t, Buffer.from('[1]'), CHAT)
    expect(arr.body.toString()).toBe('[1]')
    expect(arr.modelAfter).toBeUndefined()
    expect(rewriteModel(t, Buffer.from('5'), CHAT).body.toString()).toBe('5')
  })

  it('转义键 model 全量解析识别：有别名命中则改写，无命中则透传且 modelAfter 保留 wire 原值', () => {
    const rewritten = rewriteModel(tgt({ aliases: { m1: 'm2' } }), Buffer.from('{"mo\\u0064el":"m1"}'), CHAT)
    expect(JSON.parse(rewritten.body.toString()).model).toBe('m2')
    expect(rewritten.modelAfter).toBe('m2')
    const kept = rewriteModel(tgt(), Buffer.from('{"mo\\u0064el":"m1"}'), CHAT)
    expect(kept.body.toString()).toBe('{"mo\\u0064el":"m1"}')
    expect(kept.modelAfter).toBe('m1')
  })
})

describe('relay · 错误体翻译与解压读面', () => {
  it('translateUpstreamError：ctx 无 model 时 ? 占位；非 JSON 错误体包 upstream_error', () => {
    const notFound = JSON.parse(translateUpstreamError(404, '{"error":{"message":"model not found"}}', { providerId: 'p1' }))
    expect(notFound.modeldock.hint).toContain('refresh')
    expect(notFound.modeldock.model).toBeUndefined()
    expect(notFound.modeldock.hint).toContain('?')
    const ctxLimit = JSON.parse(translateUpstreamError(400, 'maximum context length exceeded', { providerId: 'p1' }))
    expect(ctxLimit.modeldock.hint).toContain('上下文')
    const plain = JSON.parse(translateUpstreamError(503, 'plain text', { providerId: 'p1' }))
    expect(plain.error.type).toBe('upstream_error')
    expect(plain.error.message).toContain('plain text')
  })

  it('readUpstreamErrorText：deflate（zlib/裸流两形态）、br、大写头、无 arrayBuffer 体、zstd', async () => {
    const raw = Buffer.from('{"error":"boom"}')
    const bodyOf = (b: Buffer) => {
      const ab = new ArrayBuffer(b.byteLength)
      new Uint8Array(ab).set(b)
      return { arrayBuffer: async () => ab, text: async () => b.toString('utf8') }
    }
    expect(await readUpstreamErrorText({ 'content-encoding': 'deflate' }, bodyOf(zlib.deflateSync(raw)))).toBe(raw.toString('utf8'))
    expect(await readUpstreamErrorText({ 'content-encoding': 'deflate' }, bodyOf(zlib.deflateRawSync(raw)))).toBe(raw.toString('utf8'))
    expect(await readUpstreamErrorText({ 'content-encoding': 'br' }, bodyOf(zlib.brotliCompressSync(raw)))).toBe(raw.toString('utf8'))
    expect(await readUpstreamErrorText({ 'Content-Encoding': 'gzip' }, bodyOf(zlib.gzipSync(raw)))).toBe(raw.toString('utf8'))
    if (typeof zlib.zstdCompressSync === 'function') {
      expect(await readUpstreamErrorText({ 'content-encoding': 'zstd' }, bodyOf(zlib.zstdCompressSync(raw)))).toBe(raw.toString('utf8'))
    }
    // undici body 无 arrayBuffer（异构 UpstreamBody）：回落 text() 直读，无压缩头原样返回
    expect(await readUpstreamErrorText({}, { text: async () => 'plain-error' })).toBe('plain-error')
  })

  // P-03：解压输出曾无上限——上游用高压缩比错误体可在事件循环上同步撑爆堆。
  // 4MB 零字节压缩后仅几 KB，修前解压返回 4MB；修后各解压器按 maxOutputLength 抛错、
  // 走既有 catch 回落原始字节（远小于上限）。测试自身内存只需 4MB 源缓冲。
  it('高压缩比错误体：gzip/deflate/br/zstd 解压输出均不超过上限', async () => {
    const bomb = Buffer.alloc(4 * 1024 * 1024)
    const bodyOf = (b: Buffer) => {
      const ab = new ArrayBuffer(b.byteLength)
      new Uint8Array(ab).set(b)
      return { arrayBuffer: async () => ab, text: async () => b.toString('utf8') }
    }
    const cases: Array<[string, Buffer]> = [
      ['gzip', zlib.gzipSync(bomb)],
      ['deflate', zlib.deflateSync(bomb)],
      ['br', zlib.brotliCompressSync(bomb)],
    ]
    if (typeof zlib.zstdCompressSync === 'function') cases.push(['zstd', zlib.zstdCompressSync(bomb)])
    for (const [enc, compressed] of cases) {
      // 前提：压缩体本身远小于读取上限（走的是解压路径，不是读取截断）
      expect(compressed.length).toBeLessThan(1024 * 1024)
      const text = await readUpstreamErrorText({ 'content-encoding': enc }, bodyOf(compressed))
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(UPSTREAM_ERROR_DECOMPRESS_MAX_BYTES)
    }
  })

  it('readBodyBounded 非流回落分支按 maxBytes 截断', async () => {
    const huge = new Uint8Array(64 * 1024)
    // UpstreamBody 的 text() 是必填成员（arrayBuffer 才是可选的快路径）：两条都给，
    // 走 arrayBuffer 分支，text 只在回落路径被读，这里给空串不影响断言。
    const buf = await readBodyBounded({ text: async () => '', arrayBuffer: async () => huge.buffer }, 1024)
    expect(buf.length).toBe(1024)
  })
})

// ---------------------------------------------------------------------------
// 模型级容灾（model_fallback M1）relay-gaps：熔断感知预改写（已熔断模型跳过上游往返）与
// 链尾合成跳数安全帽。真实入口 + 本地 mock 上游按请求体 model 分流，不 mock 模块。
describe('relay · 模型级容灾：熔断感知预改写 + MAX_MODEL_FALLBACK_HOPS 安全帽', () => {
  const QUOTA_BODY = JSON.stringify({ error: { message: 'Insufficient Balance (request_id: 1)' } })

  /** 按请求体 model 字段分流的 mock 上游：route(model) 决定响应；记录每次收到的模型名。 */
  async function startModelMock(
    route: (model: string) => { status: number; body: string; headers?: Record<string, string> }
  ): Promise<{ url: string; seen: string[]; raws: string[]; close: () => Promise<void> }> {
    const seen: string[] = []
    const raws: string[] = [] // 原始请求体（seen 对非 JSON 体恒 ''，验证「坏体原样透传」需看字节）
    const s = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        raws.push(raw)
        let model = ''
        try {
          model = (JSON.parse(raw || '{}') as { model?: string }).model ?? ''
        } catch {
          /* 非 JSON 体按空模型处理 */
        }
        seen.push(model)
        const out = route(model)
        res.writeHead(out.status, { 'content-type': 'application/json', ...(out.headers ?? {}) })
        res.end(out.body)
      })
    })
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
    return {
      url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`,
      seen,
      raws,
      close: () => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r()) }),
    }
  }

  const countOf = (arr: string[], m: string) => arr.filter((x) => x === m).length

  function fwd(body: Buffer, path = ROUTED): Record<string, unknown> {
    return { method: 'POST', path, headers: {}, body, idleTimeoutMs: 5000, retries: 0 }
  }

  it('模型熔断（60s 窗 3 次 quota）后第 4 个请求预改写直落备用模型：主模型路径零上游调用；TTL 过期恢复走主模型', async () => {
    const h = fakeHome()
    const mock = await startModelMock((model) =>
      model === 'mB' ? { status: 200, body: '{"ok":true}' } : { status: 402, body: QUOTA_BODY },
    )
    try {
      await setSecret('pa', 'sk-pa', 'file')
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa', model_fallback: { mA: 'mB' } })
      const rt = buildRt({ pa })
      const cfg = rt.config as Config
      const body = Buffer.from(JSON.stringify({ model: 'mA', messages: [] }))
      // 前三个请求：mA 402 → 链尾合成 mB → 200，每次给 mA 记一笔模型级 quota（第 3 笔熔断 15min）
      for (let i = 0; i < 3; i++) {
        const r = await forwardWithFailover(rt, baseOn(cfg, 'pa'), fwd(body) as never)
        expect(r.status).toBe(200)
        expect(r.reason).toBe('fallback_to:mB')
      }
      expect(countOf(mock.seen, 'mA')).toBe(3)
      expect(rt.modelHealth?.get('pa\u0000mA')?.meltdown_until).toBeDefined()
      // 第 4 个请求：mA 已熔断 → forwardToUpstream 预改写直发 mB，主模型路径零调用、预改写透明无 marks
      const r4 = await forwardWithFailover(rt, baseOn(cfg, 'pa'), fwd(body) as never)
      expect(r4.status).toBe(200)
      expect(r4.modelAfter).toBe('mB')
      expect(r4.reason).toBeUndefined()
      expect(countOf(mock.seen, 'mA')).toBe(3)
      expect(countOf(mock.seen, 'mB')).toBe(4)
      // 手动把熔断 TTL 拨到过去：第 5 个请求恢复试回主模型（402 → 合成 → 200）
      const mh = rt.modelHealth!.get('pa\u0000mA')!
      mh.meltdown_until = Date.now() - 1
      const r5 = await forwardWithFailover(rt, baseOn(cfg, 'pa'), fwd(body) as never)
      expect(r5.status).toBe(200)
      expect(r5.reason).toBe('fallback_to:mB')
      expect(countOf(mock.seen, 'mA')).toBe(4)
      expect(countOf(mock.seen, 'mB')).toBe(5)
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('熔断且无映射的模型快速失败：跳过注定 402 的上游往返（attempt 记 model_cooldown），TTL 过期恢复真实调用', async () => {
    const h = fakeHome()
    // mZ 故意不在 model_fallback 映射里；mock 对 mZ 回 200——若快速失败缺席，请求会真实打上游
    // 并拿到 200，status 断言即红（比「只数调用次数」对回归更敏感）
    const mock = await startModelMock((model) =>
      model === 'mZ' ? { status: 200, body: '{"ok":true}' } : { status: 402, body: QUOTA_BODY },
    )
    try {
      await setSecret('pa', 'sk-pa', 'file')
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa', model_fallback: { mA: 'mB' } })
      const rt = buildRt({ pa })
      const cfg = rt.config as Config
      // 直灌 3 笔 (pa, mZ) 模型级 quota（与 relay 真实记账同入口）：第 3 笔触发 15min 熔断
      for (let i = 0; i < 3; i++) recordModelOutcome(rt, 'pa', 'mZ', { ok: false, cls: 'quota' })
      expect(rt.modelHealth?.get('pa\u0000mZ')?.meltdown_until).toBeDefined()
      const err = await forwardWithFailover(rt, baseOn(cfg, 'pa'), fwd(Buffer.from(JSON.stringify({ model: 'mZ', messages: [] }))) as never).then(
        () => null,
        (e) => e,
      )
      expect(err).toBeInstanceOf(UpstreamError)
      expect((err as UpstreamError).status).toBe(402)
      expect((err as UpstreamError).cause).toBe('quota')
      expect((err as UpstreamError).hint).toBeTruthy()
      expect((err as UpstreamError).attempts).toEqual([expect.objectContaining({ provider: 'pa', note: 'model_cooldown' })])
      expect(mock.seen).toEqual([]) // 熔断期零上游往返（402 由网关直接合成）
      // TTL 拨到过去：恢复真实上游调用（现状回归——无映射模型照常发送）
      ;(rt.modelHealth!.get('pa\u0000mZ')!).meltdown_until = Date.now() - 1
      const r = await forwardWithFailover(rt, baseOn(cfg, 'pa'), fwd(Buffer.from(JSON.stringify({ model: 'mZ', messages: [] }))) as never)
      expect(r.status).toBe(200)
      expect(mock.seen).toEqual(['mZ'])
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('闸门吸收后 429 原地重试：整链共享去重，fallback/absorbed 只计一笔（重试重复命中闸门不叠加）', async () => {
    const h = fakeHome()
    let mBHits = 0
    const mock = await startModelMock((model) => {
      if (model !== 'mB') return { status: 402, body: QUOTA_BODY }
      mBHits++
      return mBHits === 1
        ? { status: 429, body: JSON.stringify({ error: { message: 'rate limited' } }), headers: { 'retry-after': '1' } }
        : { status: 200, body: '{"ok":true}' }
    })
    try {
      await setSecret('pa', 'sk-pa', 'file')
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa', model_fallback: { mA: 'mB' } })
      const rt = buildRt({ pa })
      const cfg = rt.config as Config
      // mA 灌满模型级熔断：闸门每次 forwardToUpstream 都会命中（首发 + 429 重试两次进闸门）
      for (let i = 0; i < 3; i++) recordModelOutcome(rt, 'pa', 'mA', { ok: false, cls: 'quota' })
      const body = Buffer.from(JSON.stringify({ model: 'mA', messages: [] }))
      const r = await forwardWithFailover(rt, baseOn(cfg, 'pa'), fwd(body) as never)
      expect(r.status).toBe(200)
      expect(r.reason).toBe('retried_429:pa')
      expect(mock.seen).toEqual(['mB', 'mB']) // 首发与重试都打 mB，主模型零往返
      // 一次请求 = 一次「被吸收」：重试复用同一改写决策，不得记成两笔（回归 2026-11-12 审查实证）
      expect(rt.modelFallbackCounts?.get('pa\u0000mA')).toEqual({ fallbackCount: 1, absorbedCount: 1 })
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('闸门改写后端点缺失（candidateSkip）：请求未发出不计改发——吸收计数落账在「确认发出」之后', async () => {
    const h = fakeHome()
    const mock = await startModelMock(() => ({ status: 200, body: '{"ok":true}' }))
    try {
      await setSecret('po', 'sk-po', 'file')
      // anthropic 协议 provider 未配 openai 端点；客户端走 /v1/chat/completions（openai 协议）→ candidateSkip
      const po = providerCfg({ name: 'po', base_url: mock.url, key_ref: 'file:po', model_fallback: { mA: 'mB' } })
      const rt = buildRt({ po })
      const cfg = rt.config as Config
      for (let i = 0; i < 3; i++) recordModelOutcome(rt, 'po', 'mA', { ok: false, cls: 'quota' })
      const body = Buffer.from(JSON.stringify({ model: 'mA', messages: [] }))
      const err = await forwardWithFailover(rt, baseOn(cfg, 'po'), fwd(body, '/v1/chat/completions') as never).then(
        () => null,
        (e) => e,
      )
      expect(err).toBeInstanceOf(UpstreamError)
      expect((err as UpstreamError).cause).toBe('proto_endpoint_missing')
      expect(mock.seen).toEqual([]) // 零上游往返
      // 改发未发生（什么都没发出）：不得虚记 fallback/absorbed（回归 2026-11-12 审查实证）
      expect(rt.modelFallbackCounts?.size ?? 0).toBe(0)
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('429 原地重试成功：lastMs 只记最后一发（不含首发与退避等待），attempts ms 保持整段墙钟（登记项①回归）', async () => {
    const h = fakeHome()
    let hits = 0
    const mock = await startModelMock(() => {
      hits++
      return hits === 1
        ? { status: 429, body: JSON.stringify({ error: { message: 'slow down' } }), headers: { 'retry-after': '1' } }
        : { status: 200, body: '{"ok":true}' }
    })
    try {
      await setSecret('pa', 'sk-pa', 'file')
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa' })
      const rt = buildRt({ pa })
      const cfg = rt.config as Config
      const body = Buffer.from(JSON.stringify({ model: 'mA', messages: [] }))
      const t0 = Date.now()
      const r = await forwardWithFailover(rt, baseOn(cfg, 'pa'), fwd(body) as never)
      const elapsed = Date.now() - t0
      expect(r.status).toBe(200)
      expect(r.reason).toBe('retried_429:pa')
      expect(mock.seen).toEqual(['mA', 'mA'])
      const health = rt.health.get('pa')
      expect(health?.lastMs).toBeDefined()
      // 整段调用含 1s 退避（对照基准）
      expect(elapsed).toBeGreaterThanOrEqual(1000)
      // 旧口径把首发 + 1s 退避 + 重发全记进 lastMs（≥1000ms）：备用链同优先级按 lastMs 升序决胜时
      // 该服务被伪装成最慢。修复后 lastMs 只含最后一发（本 mock 本地回包毫秒级）
      expect(health!.lastMs!).toBeLessThan(1000)
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('自映射 model_fallback（手编 config 绕过保存期校验）等同无映射：熔断模型快速失败不撞上游（读路径防御）', async () => {
    const h = fakeHome()
    const mock = await startModelMock(() => ({ status: 200, body: '{"ok":true}' }))
    try {
      await setSecret('pa', 'sk-pa', 'file')
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa', model_fallback: { mA: 'mA' } })
      const rt = buildRt({ pa })
      const cfg = rt.config as Config
      for (let i = 0; i < 3; i++) recordModelOutcome(rt, 'pa', 'mA', { ok: false, cls: 'quota' })
      const body = Buffer.from(JSON.stringify({ model: 'mA', messages: [] }))
      const err = await forwardWithFailover(rt, baseOn(cfg, 'pa'), fwd(body) as never).then(
        () => null,
        (e) => e,
      )
      expect(err).toBeInstanceOf(UpstreamError)
      expect((err as UpstreamError).status).toBe(402)
      expect((err as UpstreamError).cause).toBe('quota')
      expect((err as UpstreamError).attempts).toEqual([expect.objectContaining({ provider: 'pa', note: 'model_cooldown' })])
      expect(mock.seen).toEqual([]) // 快速失败：零上游往返（修复前映射条目挡住快速失败，会真实撞一次上游并拿 200）
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('自映射 model_fallback 不参与链尾合成：402 原样回传，不合成同模型候选空转多跳', async () => {
    const h = fakeHome()
    const mock = await startModelMock(() => ({ status: 402, body: QUOTA_BODY }))
    try {
      await setSecret('pa', 'sk-pa', 'file')
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa', model_fallback: { mA: 'mA' } })
      const rt = buildRt({ pa })
      const cfg = rt.config as Config
      const body = Buffer.from(JSON.stringify({ model: 'mA', messages: [] }))
      const r = await forwardWithFailover(rt, baseOn(cfg, 'pa'), fwd(body) as never)
      expect(r.status).toBe(402)
      // 修复前自映射把重复 402 放大成 3 次上游往返（熔断记账逐次累积到第 3 笔闸门才合拢）
      expect(mock.seen).toEqual(['mA'])
      expect(rt.modelFallbackCounts?.size ?? 0).toBe(0) // 同模型候选未合成：无改发计数
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('改写判定命中但注入失败（体可浅扫却全量解析失败）：原模型照发、不计吸收（计数与改发事实一致）', async () => {
    const h = fakeHome()
    const mock = await startModelMock(() => ({ status: 200, body: '{"ok":true}' }))
    try {
      await setSecret('pa', 'sk-pa', 'file')
      // 备用模型名含空格（SAFE_MODEL_NAME_RE 白名单外）→ 改写必须走全量解析路径 injectModel
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa', model_fallback: { mA: 'm B' } })
      const rt = buildRt({ pa })
      const cfg = rt.config as Config
      for (let i = 0; i < 3; i++) recordModelOutcome(rt, 'pa', 'mA', { ok: false, cls: 'quota' })
      // 体可浅扫（顶层 model 字符串值锁定字节区间）但全量 JSON.parse 失败 → 注入失败、改发未发生
      const body = Buffer.from('{"model":"mA","x":{bad}}')
      const r = await forwardWithFailover(rt, baseOn(cfg, 'pa'), fwd(body) as never)
      expect(r.status).toBe(200)
      // 坏体原样透传（字节保留，mock seen 对非 JSON 体恒 ''）：原始字节里有原模型、无备用名
      // ——改写注入失败，闸门意图未落地（mock.raws 验证字节，seen 验不了坏体）
      expect(mock.raws[0]).toContain('"model":"mA"')
      expect(mock.raws[0]).not.toContain('m B')
      expect(r.modelAfter).toBeUndefined()
      expect(rt.modelFallbackCounts?.size ?? 0).toBe(0) // 不得虚记「被吸收」（修复前记 1 笔 absorbed）
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('全候选被模型相容过滤剔除（主候选熔断 + auto 候选目录均不含请求模型）：503 model_mismatch 如实出口', async () => {
    const h = fakeHome()
    const mock = await startModelMock(() => ({ status: 200, body: '{"ok":true}' }))
    try {
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa' })
      const pb = providerCfg({ name: 'pb', base_url: mock.url, key_ref: 'file:pb', models: { m1: { source: 'preset' } } })
      const pc = providerCfg({ name: 'pc', base_url: mock.url, key_ref: 'file:pc', models: { m1: { source: 'preset' } } })
      const rt = buildRt({ pa, pb, pc }, { auto_fallback: true })
      const cfg = rt.config as Config
      // 主候选 pa 熔断（connect 3 次）→ 候选链只剩 auto 补尾 pb/pc；两者目录均不含 mZ → 全滤空
      for (let i = 0; i < 3; i++) recordOutcome(rt, 'pa', { ok: false, cls: 'connect' })
      const body = Buffer.from(JSON.stringify({ model: 'mZ', messages: [] }))
      const err = await forwardWithFailover(rt, baseOn(cfg, 'pa'), fwd(body) as never).then(
        () => null,
        (e) => e,
      )
      expect(err).toBeInstanceOf(UpstreamError)
      expect((err as UpstreamError).status).toBe(503)
      // 修复前落进链尾 transport 耗尽出口：502「所有候选服务连接失败（undefined）」——既没连接失败
      // 也没有 lastErr，文案自相矛盾；修复后如实报无候选可伺服该模型
      expect((err as UpstreamError).routeReason).toBe('model_mismatch')
      expect((err as UpstreamError).attempts).toEqual([
        expect.objectContaining({ provider: 'pb', note: 'model_mismatch' }),
        expect.objectContaining({ provider: 'pc', note: 'model_mismatch' }),
      ])
      expect(mock.seen).toEqual([]) // 无候选可发：零上游往返
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('MAX_MODEL_FALLBACK_HOPS=4：单请求最多合成 4 跳，达帽维持原样回传（mF 不再合成）', async () => {
    const h = fakeHome()
    const mock = await startModelMock(() => ({ status: 402, body: QUOTA_BODY }))
    try {
      await setSecret('pa', 'sk-pa', 'file')
      const pa = providerCfg({
        name: 'pa',
        base_url: mock.url,
        key_ref: 'file:pa',
        model_fallback: { mA: 'mB', mB: 'mC', mC: 'mD', mD: 'mE', mE: 'mF' }, // 5 级映射，安全帽截在 4 跳
      })
      const rt = buildRt({ pa })
      const body = Buffer.from(JSON.stringify({ model: 'mA', messages: [] }))
      const r = await forwardWithFailover(rt, baseOn(rt.config as Config, 'pa'), fwd(body) as never)
      expect(r.status).toBe(402)
      expect(r.cause).toBe('quota')
      expect(r.reason).toBe('fallback_to:mB,mC,mD,mE')
      expect(r.attempts).toHaveLength(5)
      expect(mock.seen).toEqual(['mA', 'mB', 'mC', 'mD', 'mE'])
      expect(mock.seen).not.toContain('mF')
    } finally {
      await mock.close()
      h.restore()
    }
  })

  it('容灾改发计数：闸门吸收 fallback/absorbed 双计、链尾合成只计 fallback、未触发无条目；熔断解除不清零', async () => {
    const h = fakeHome()
    const mock = await startModelMock((model) =>
      model === 'mB' || model === 'mC' ? { status: 200, body: '{"ok":true}' } : { status: 402, body: QUOTA_BODY },
    )
    try {
      await setSecret('pa', 'sk-pa', 'file')
      await setSecret('pn', 'sk-pn', 'file')
      const pa = providerCfg({ name: 'pa', base_url: mock.url, key_ref: 'file:pa', model_fallback: { mA: 'mB' } })
      const pn = providerCfg({ name: 'pn', base_url: mock.url, key_ref: 'file:pn' }) // 无映射：对照组
      const rt = buildRt({ pa, pn })
      const cfg = rt.config as Config
      // 未触发：配了映射但请求模型 200（mC 不在映射）、无映射 provider 的 402（mZ）——都不产生条目
      const rOk = await forwardWithFailover(rt, baseOn(cfg, 'pa'), fwd(Buffer.from(JSON.stringify({ model: 'mC', messages: [] }))) as never)
      expect(rOk.status).toBe(200)
      const rNoMap = await forwardWithFailover(rt, baseOn(cfg, 'pn'), fwd(Buffer.from(JSON.stringify({ model: 'mZ', messages: [] }))) as never)
      expect(rNoMap.status).toBe(402)
      expect(rt.modelFallbackCounts?.size ?? 0).toBe(0)
      // 链尾合成（mA 402 → mB 200）：只递增 fallback_count，absorbed 不动
      const body = Buffer.from(JSON.stringify({ model: 'mA', messages: [] }))
      for (let i = 0; i < 3; i++) {
        const r = await forwardWithFailover(rt, baseOn(cfg, 'pa'), fwd(body) as never)
        expect(r.status).toBe(200)
      }
      expect(rt.modelFallbackCounts?.get('pa\u0000mA')).toEqual({ fallbackCount: 3, absorbedCount: 0 })
      // 闸门吸收（mA 已熔断 → 预改写直发 mB，主模型零上游往返）：fallback/absorbed 双计
      const r4 = await forwardWithFailover(rt, baseOn(cfg, 'pa'), fwd(body) as never)
      expect(r4.status).toBe(200)
      expect(r4.modelAfter).toBe('mB')
      expect(countOf(mock.seen, 'mA')).toBe(3) // 第 4 发未触达主模型
      expect(countOf(mock.seen, 'mB')).toBe(4)
      expect(rt.modelFallbackCounts?.get('pa\u0000mA')).toEqual({ fallbackCount: 4, absorbedCount: 1 })
      // 熔断 TTL 过期恢复试回主模型（402 → 链尾合成）：fallback 续计，absorbed 不变（历史事实不清零）
      ;(rt.modelHealth!.get('pa\u0000mA')!).meltdown_until = Date.now() - 1
      const r5 = await forwardWithFailover(rt, baseOn(cfg, 'pa'), fwd(body) as never)
      expect(r5.status).toBe(200)
      expect(r5.reason).toBe('fallback_to:mB')
      expect(rt.modelFallbackCounts?.get('pa\u0000mA')).toEqual({ fallbackCount: 5, absorbedCount: 1 })
    } finally {
      await mock.close()
      h.restore()
    }
  })
})
