import { describe, expect, it } from 'vitest'
import { ProxyAgent, type Dispatcher } from 'undici'
import { dispatcherFor } from '../src/gateway/proxy.js'
import { disposeDispatchers } from '../src/gateway/state/runtime.js'
import { isSharedDirectAgent } from '../src/util/net.js'
import type { GatewayRuntime } from '../src/gateway/state.js'
import type { ProviderConfig } from '../src/config/types.js'

/** gateway/proxy dispatcherFor 缓存键 + runtime disposeDispatchers 销毁豁免的回归锚。
 *  'env' 无代理环境变量时 buildDispatcher 回落共享 directAgent 单例：若按 'env' 字符串当键缓存，
 *  reload 销毁块的「非 direct 键即销毁」会把单例连带 close——全进程直连请求从此报
 *  「client is destroyed」直到重启网关（2026-11-28 沙箱实测）。三处钉住：键归 'direct'、
 *  env 有代理按解析后 URL 分键不冻结、销毁豁免共享单例只关自有池。 */

const PROXY_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'] as const

function withProxyEnv(env: Partial<Record<(typeof PROXY_KEYS)[number], string>>, fn: () => void): void {
  const saved = new Map<string, string | undefined>()
  for (const k of PROXY_KEYS) {
    saved.set(k, process.env[k])
    delete process.env[k]
  }
  try {
    Object.assign(process.env, env)
    fn()
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

function stubRt(): GatewayRuntime {
  return { dispatchers: new Map() } as unknown as GatewayRuntime
}

function provider(proxy?: string): ProviderConfig {
  return { proxy } as unknown as ProviderConfig
}

describe('gateway dispatcher 缓存键与销毁豁免', () => {
  it('direct：共享单例缓存到 direct 键', () => {
    const r = stubRt()
    const d = dispatcherFor(r, provider(undefined))
    expect(isSharedDirectAgent(d as Dispatcher)).toBe(true)
    expect(r.dispatchers.has('direct')).toBe(true)
  })

  it("env 无代理变量：回落共享单例但键归 direct（回归：不得缓存到 'env' 键被 reload 销毁）", () => {
    withProxyEnv({}, () => {
      const r = stubRt()
      const d = dispatcherFor(r, provider('env'))
      expect(isSharedDirectAgent(d as Dispatcher)).toBe(true)
      expect(r.dispatchers.has('direct')).toBe(true)
      expect(r.dispatchers.has('env')).toBe(false)
    })
  })

  it('env 有代理变量：按解析后 URL 分键，变量变化不冻结首次结果', () => {
    const r = stubRt()
    let first: Dispatcher | undefined
    withProxyEnv({ HTTPS_PROXY: 'http://127.0.0.1:7891' }, () => {
      first = dispatcherFor(r, provider('env')) as Dispatcher
      expect(first).toBeInstanceOf(ProxyAgent)
      expect(r.dispatchers.has('http://127.0.0.1:7891')).toBe(true)
    })
    withProxyEnv({ HTTPS_PROXY: 'http://127.0.0.1:7892' }, () => {
      const second = dispatcherFor(r, provider('env')) as Dispatcher
      expect(second).toBeInstanceOf(ProxyAgent)
      expect(second).not.toBe(first)
    })
  })

  it('disposeDispatchers：自有池被关闭、共享单例被豁免、缓存清空', async () => {
    const r = stubRt()
    const shared = dispatcherFor(r, provider(undefined)) as Dispatcher
    let sharedClosed = false
    const origClose = (shared as { close: unknown }).close
    ;(shared as { close: unknown }).close = () => {
      sharedClosed = true
    }
    let ownedClosed = false
    const owned = {
      close: () => {
        ownedClosed = true
      },
    } as unknown as Dispatcher
    r.dispatchers.set('http://127.0.0.1:7899', owned)
    try {
      await disposeDispatchers(r)
    } finally {
      ;(shared as { close: unknown }).close = origClose
    }
    expect(ownedClosed).toBe(true)
    expect(sharedClosed).toBe(false)
    expect(r.dispatchers.size).toBe(0)
  })
})
