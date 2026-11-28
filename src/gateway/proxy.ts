/**
 * 上游代理 dispatcher 构建。实现已下沉到 `src/util/net.ts`（无状态 undici 纯函数，供 providers
 *  与 gateway 两侧共用，避免 providers 层反向依赖 gateway 层——DESIGN-05）；本文件保留 re-export
 *  作为调用方 shim（diag.ts / 既有测试仍从 `gateway/proxy` 引入）。
 *
 *  `dispatcherFor` 从 state.ts 移入本文件（P1 启动链修复）：state.ts 是 gatewayLive/运行态的
 *  CLI 侧公共入口，此前对 `./proxy.js` 的静态 import 把 undici（net.ts 顶层 `new Agent`）拖进
 *  每条 CLI 命令的启动链——`--help` / `gateway stop` 都要白付。本文件只在网关侧（relay/server）
 *  被 import，undici 成本只由真正需要它的进程承担。
 */
import type { ProviderConfig } from '../config/types.js'
import type { GatewayRuntime } from './state.js'
import type { Dispatcher } from 'undici'
import { buildDispatcher, resolveProxyUrl } from '../util/net.js'

export { buildDispatcher } from '../util/net.js'

/** per-provider 代理：direct 直连；env 读环境变量；字符串视为代理 URL（兼容 clash）。
 *  缓存键 = 解析后的代理 URL（无代理归 'direct'，与 providers/fetch.ts 同款、util/net.ts 头注
 *  口径）：拿原始 'env' 字符串当键会把首次解析结果冻结（环境变量变了仍走旧代理）；更致命的是
 *  'env' 无代理环境变量时 buildDispatcher 回落共享 directAgent 单例，键成 'env' 后 reload 的
 *  disposeDispatchers 按「非 direct 键即销毁」会把单例连带 close，全进程直连从此报
 *  「client is destroyed」直到重启网关（2026-11-28 沙箱实测）。 */
export function dispatcherFor(rt: GatewayRuntime, provider: ProviderConfig): Dispatcher | undefined {
  const key = resolveProxyUrl(provider.proxy) ?? 'direct'
  if (rt.dispatchers.has(key)) return rt.dispatchers.get(key)
  const created = buildDispatcher(provider.proxy)
  rt.dispatchers.set(key, created)
  return created
}
