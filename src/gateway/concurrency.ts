import type { GatewayConfig, ProviderConfig } from '../config/types.js'
import type { GatewayRuntime } from './state.js'

/** per-provider 并发闸（P0②）：网关内存信号量，限制同一 provider 的在途转发请求数。
 *  动机：多 agent worker 并发打上游时 429 压力原样透传（GLM 实测并发≈2 就 429）；
 *  设 max_concurrency 后超额请求在网关内排队（≤ gateway.queue_wait_ms），削峰而非压垮上游。
 *  仅进程内存态（重启清零、不落盘），与 tokenlimits 的定位一致；每网关实例独立计数。 */

/** queue_wait_ms 缺省值：交互请求排队超过 ~2s 通常不如尽快失败/切换候选 */
export const DEFAULT_QUEUE_WAIT_MS = 2000

/** 读取 provider 的并发上限：0 / 缺省 / 非法值（负数、NaN、Infinity）一律 = 不限 */
export function providerConcurrencyLimit(p: ProviderConfig | undefined): number {
  const n = p?.max_concurrency
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/** 读取排队等待上限 ms：缺省 DEFAULT_QUEUE_WAIT_MS；非法值（负数、NaN）回落缺省 */
export function queueWaitMs(g: GatewayConfig | undefined): number {
  const n = g?.queue_wait_ms
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : DEFAULT_QUEUE_WAIT_MS
}

/** 已获取的并发槽位：响应结束（流式读完 / 错误回包发出）后必须 release，否则该 provider 永久少一个槽。
 *  release 幂等：重复调用是无操作（防御上层 finally 与显式释放双路径）。 */
export interface ProviderSlot {
  release(): void
}

/** 排队超时（queue_wait_ms 内未等到空闲槽位）。由 relay 层翻译为 429 + 可操作 hint 的 UpstreamError */
export class ProviderQueueTimeoutError extends Error {
  constructor(readonly providerId: string, readonly limit: number, readonly waitMs: number) {
    super(`provider "${providerId}" concurrency limit ${limit} busy; queued for ${waitMs}ms without a free slot`)
    this.name = 'ProviderQueueTimeoutError'
  }
}

/** 单 provider 的计数器 + 等待队列。limit 不固化在信号量上：每次 acquire 传当前配置值并记为
 *  lastLimit（无实时读取器时的回落基准）——热加载调大/调小 max_concurrency 即时生效
 *  （调小不驱逐在途请求，只等自然回落后生效；调大在下一次 acquire/release 事件时放行排队者）。 */
class ProviderSemaphore {
  private inFlight = 0
  private lastLimit = 0
  private waiters: Array<{ resolve: (s: ProviderSlot) => void; reject: (e: unknown) => void; timer?: NodeJS.Timeout; onAbort?: () => void; signal?: AbortSignal }> = []
  /** 实时上限读取器（semaphoreFor 注入 rt/providerId）：pump 每次唤醒都重读当前配置——
   *  release 路径不再吃陈旧 lastLimit（P2-9：热加载调小上限后窗口内仍按旧上限超放排队者） */
  private limitGetter?: () => number

  constructor(limitGetter?: () => number) {
    this.limitGetter = limitGetter
  }

  async acquire(limit: number, waitMs: number, signal: AbortSignal | undefined, makeTimeout: () => Error): Promise<ProviderSlot> {
    if (signal?.aborted) throw new Error('aborted')
    this.lastLimit = limit
    if (this.inFlight < limit && this.waiters.length === 0) {
      this.inFlight++
      return makeSlot(() => this.release())
    }
    // 排队：FIFO。入队后立即 pump 一次——limit 刚被热调大时队列不该干等到有人 release
    return new Promise<ProviderSlot>((resolve, reject) => {
      const w: { resolve: (s: ProviderSlot) => void; reject: (e: unknown) => void; timer?: NodeJS.Timeout; onAbort?: () => void; signal?: AbortSignal } = { resolve, reject, signal }
      const settle = (err: unknown) => {
        if (w.timer) clearTimeout(w.timer)
        if (w.onAbort) signal?.removeEventListener('abort', w.onAbort)
        const i = this.waiters.indexOf(w)
        if (i >= 0) this.waiters.splice(i, 1)
        reject(err)
      }
      // 排队期间响应 abort（与文档「signal 触发以 aborted 拒绝」一致）：客户端断开即让位出队，
      // 不占 FIFO 位置到唤醒/超时——被弃请求醒来才失败会白烧一轮槽位往返（review 2026-12-14 P3）
      if (signal) {
        w.onAbort = () => settle(new Error('aborted'))
        signal.addEventListener('abort', w.onAbort, { once: true })
      }
      w.timer = setTimeout(() => settle(makeTimeout()), waitMs)
      if (w.timer.unref) w.timer.unref()
      this.waiters.push(w)
      this.pump()
    })
  }

  /** 容量就位则按 FIFO 唤醒等待者（槽位所有权直接移交，授予即 inFlight++） */
  private pump(): void {
    // 实时重读配置上限：读到 0（热改为不限 / provider 已删——新 acquire 已不走信号量）回落
    // lastLimit，存量排队按取槽时的上限逐个自然排空；两者皆 0（不可能有排队者的形态）防御性
    // 视为不限
    const cfgLimit = this.limitGetter?.() ?? 0
    const cap = cfgLimit > 0 ? cfgLimit : this.lastLimit > 0 ? this.lastLimit : Number.POSITIVE_INFINITY
    while (this.waiters.length > 0 && this.inFlight < cap) {
      const w = this.waiters.shift()!
      if (w.timer) clearTimeout(w.timer)
      if (w.onAbort) w.signal?.removeEventListener('abort', w.onAbort) // 已授予：abort 不再拒绝
      this.inFlight++
      w.resolve(makeSlot(() => this.release()))
    }
  }

  release(): void {
    // 防御：上限被热调小后仍可能有多个 release 并发到达，不把计数打穿成负数
    if (this.inFlight > 0) this.inFlight--
    this.pump() // 释放的槽位按 FIFO 移交给队首等待者
  }

  stats(): { inFlight: number; queued: number } {
    return { inFlight: this.inFlight, queued: this.waiters.length }
  }
}

function makeSlot(release: () => void): ProviderSlot {
  let done = false
  return {
    release() {
      if (done) return
      done = true
      release()
    },
  }
}

/** rt 级信号量表：WeakMap 挂在 GatewayRuntime 上——reloadRuntime 复用同一 rt 对象（只换
 *  rt.config），表内计数跨热加载保留；实例重建（测试/重启）随旧 rt 一起可回收 */
const semaphores = new WeakMap<GatewayRuntime, Map<string, ProviderSemaphore>>()

function semaphoreFor(rt: GatewayRuntime, providerId: string): ProviderSemaphore {
  let m = semaphores.get(rt)
  if (!m) {
    m = new Map()
    semaphores.set(rt, m)
  }
  let s = m.get(providerId)
  if (!s) {
    s = new ProviderSemaphore(() => providerConcurrencyLimit(rt.config.providers[providerId]))
    m.set(providerId, s)
  }
  return s
}

/** 对 provider 获取一个并发槽：满载时排队等待至多 waitMs，超时抛 ProviderQueueTimeoutError。
 *  signal 触发（客户端断开）时以普通 Error('aborted') 拒绝——调用方按 aborted 分支处理。
 *  limit ≤ 0（不限）时调用方应直接跳过本函数，不产生信号量条目。 */
export async function acquireProviderSlot(
  rt: GatewayRuntime,
  providerId: string,
  limit: number,
  waitMs: number,
  signal: AbortSignal | undefined
): Promise<ProviderSlot> {
  return semaphoreFor(rt, providerId).acquire(limit, waitMs, signal, () => new ProviderQueueTimeoutError(providerId, limit, waitMs))
}

/** 供测试/诊断观测：该 provider 当前在途请求数与排队人数（无信号量条目时全 0） */
export function providerConcurrencyStats(rt: GatewayRuntime, providerId: string): { inFlight: number; queued: number } {
  const s = semaphores.get(rt)?.get(providerId)
  if (!s) return { inFlight: 0, queued: 0 }
  return s.stats()
}

/** 供 /metrics 并发水位投影：当前持有信号量条目的 provider id 清单。条目随首次 acquire 产生、
 *  随 rt 一起回收（不清零），故覆盖「首个请求还在途、尚未进耗时采样」的窗口——实时水位若只看
 *  有完成流量的 provider 会漏掉正在发生的满载。无流量 provider 不出现（与 metrics providers
 *  段口径一致：缺席 = 空闲，消费方按 0/0 处理）。 */
export function providerConcurrencyIds(rt: GatewayRuntime): string[] {
  const m = semaphores.get(rt)
  return m ? [...m.keys()] : []
}
