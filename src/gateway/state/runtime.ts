import { randomToken } from '../../util/fsx.js'
import type { Config } from '../../config/types.js'
import type { EphemeralHarnessState, GatewayRuntime } from './types.js'

export function buildTokenIndex(config: Config): Map<string, string> {
  const map = new Map<string, string>()
  for (const [id, he] of Object.entries(config.harness ?? {})) {
    if (he.token) map.set(he.token, id)
  }
  return map
}

// ===== runtime-only 临时 harness（C14 / P2⑧）：为无人值守 worker 供「用完即焚」凭据——
// 此前固定 tier token 永久有效、泄漏收敛只有整体重接；不落盘推演见 state/types.ts EphemeralHarnessState 注 =====

/** TTL 缺省 480 分钟（8 小时）：覆盖一个标准无人值守工作日；不够用由调用方显式加长而不是
 *  无限默认——「临时」凭据的默认寿命就该比持久 token 短一个量级。 */
export const EPHEMERAL_TTL_DEFAULT_MINUTES = 480
/** TTL 上限 1440 分钟（24 小时）：硬顶防止「临时」凭据事实上变成永久凭据（泄漏收敛靠短命）。 */
export const EPHEMERAL_TTL_MAX_MINUTES = 1440
/** TTL sweeper 节奏：60s（与熔断探活 sweeper 同频）。过期凭据最多多活一个间隔——worker
 *  凭据按分钟计精度足够，不再缩短白耗定时器。 */
export const EPHEMERAL_SWEEP_INTERVAL_MS = 60_000

export interface EphemeralHarnessInput {
  id: string
  /** 钉定 profile 名；缺省 = 跟随 active_profile */
  route?: string
  /** 生命周期分钟数（可含小数，测试注入短 TTL 用）；调用方负责先做范围校验 */
  ttlMinutes: number
  maxDailyTokens?: number
  now?: number
}

/** 签发临时 harness：登记生命周期元数据 + 把合成 HarnessEntry 注入 rt.config.harness
 *  （mode 'gateway' + route/token/limits——resolveTarget / checkTokenLimits / pickTarget 等
 *  既有链路零改动即生效）+ token 索引进 rt.tokens。返回状态（含 token 明文，调用方只在
 *  provision 响应里出现一次）。 */
export function registerEphemeralHarness(rt: GatewayRuntime, input: EphemeralHarnessInput): EphemeralHarnessState {
  const now = input.now ?? Date.now()
  const state: EphemeralHarnessState = {
    id: input.id,
    token: randomToken('mdk_eph'),
    ...(input.route ? { route: input.route } : {}),
    createdAt: now,
    expiresAt: now + Math.round(input.ttlMinutes * 60_000),
    ...(input.maxDailyTokens != null ? { maxDailyTokens: input.maxDailyTokens } : {}),
  }
  rt.ephemeral.set(input.id, state)
  applyEphemeralHarness(rt, state)
  return state
}

/** 把临时条目（重新）注入运行态：config.harness 合成条目 + token 索引。reload 后重登记与
 *  首次签发共用此路径。 */
function applyEphemeralHarness(rt: GatewayRuntime, e: EphemeralHarnessState): void {
  rt.config.harness[e.id] = {
    mode: 'gateway',
    ...(e.route ? { route: e.route } : {}),
    token: e.token,
    ...(e.maxDailyTokens != null ? { limits: { daily_tokens: e.maxDailyTokens } } : {}),
  }
  rt.tokens.set(e.token, e.id)
}

/** 吊销临时 harness（幂等）：不存在返回 false。只摘自己登记的条目——id 若已被真实 harness
 *  占用（先 provision 后 attach 同名，边角），不动 config 条目、只摘 token 索引与计数。 */
export function unregisterEphemeralHarness(rt: GatewayRuntime, id: string): boolean {
  const e = rt.ephemeral.get(id)
  if (!e) return false
  rt.ephemeral.delete(id)
  const he = rt.config.harness[id]
  if (he && he.token === e.token) delete rt.config.harness[id]
  if (rt.tokens.get(e.token) === id) rt.tokens.delete(e.token)
  rt.tokenUsage.delete(id)
  return true
}

/** 续期结果：ok 带续后条目与实际生效 TTL（分钟，可含小数）；not_found = 非在册临时条目
 *  （未知 id / 持久 harness / 已吊销或已被 sweeper 摘除）；expired = 仍在册但已过点
 *  （sweeper 60s 节奏未及摘除的窗口），与 not_found 分流以便端点拒绝时给出不同指引。 */
export type EphemeralRenewResult =
  | { ok: true; state: EphemeralHarnessState; ttlMinutes: number }
  | { ok: false; reason: 'not_found' | 'expired' }

/** 续期临时 harness（TTL 续期端点的核心逻辑）：新到期 = max(旧到期, now + ttl) 再收敛到与
 *  provision 同顶 1440min。只延不缩是刻意的——缩短请求等价 no-op（worker 凭据没有「提前作废
 *  续期」诉求，要提前作废走 revoke）；超顶收敛而非 400（provision 的 400 卡在签发口，续期口
 *  顶住即可，编排侧无需为超长 ttl 先做范围探测）。已过点拒绝：条目还在册也绝不复活，否则
 *  sweeper 摘除前的小窗口就成了僵尸凭据洗白通道。token / route / 日限额不动——config.harness
 *  合成条目无须重注，expiresAt 是 sweeper 与热加载 reapply 的唯一基准，改它即全链生效。 */
export function renewEphemeralHarness(rt: GatewayRuntime, id: string, ttlMinutes: number, now = Date.now()): EphemeralRenewResult {
  const e = rt.ephemeral.get(id)
  if (!e) return { ok: false, reason: 'not_found' }
  if (e.expiresAt <= now) return { ok: false, reason: 'expired' }
  const ttlMs = Math.round(ttlMinutes * 60_000)
  const expiresAt = Math.min(Math.max(e.expiresAt, now + ttlMs), now + EPHEMERAL_TTL_MAX_MINUTES * 60_000)
  e.expiresAt = expiresAt
  return { ok: true, state: e, ttlMinutes: (expiresAt - now) / 60_000 }
}

/** TTL 清扫：摘除全部过期条目，返回被摘的 id 清单（空转零开销）。 */
export function sweepEphemeralHarnesses(rt: GatewayRuntime, now = Date.now()): string[] {
  const swept: string[] = []
  for (const [id, e] of rt.ephemeral) {
    if (e.expiresAt > now) continue
    swept.push(id)
    unregisterEphemeralHarness(rt, id)
  }
  return swept
}

/** 热加载后的重登记：reloadRuntime 整包替换 rt.config / rt.tokens，会把 runtime-only 条目冲掉
 *  （worker 凭据不该因一次配置热加载集体掉线；重启清零是另一回事，设计如此）。先扫过期，
 *  幸存者重新注入；id 已被真实 harness 占用者让位并移除（真实配置优先，临时条目自灭）。 */
export function reapplyEphemeralHarnesses(rt: GatewayRuntime, now = Date.now()): void {
  sweepEphemeralHarnesses(rt, now)
  for (const e of [...rt.ephemeral.values()]) {
    const he = rt.config.harness[e.id]
    if (he && he.token !== e.token) {
      unregisterEphemeralHarness(rt, e.id)
      continue
    }
    applyEphemeralHarness(rt, e)
  }
}

export function buildRuntime(config: Config, adminToken: string): GatewayRuntime {
  return {
    config,
    tokens: buildTokenIndex(config),
    ring: [],
    okRing: [],
    startedAt: Date.now(),
    adminToken,
    reloads: 0,
    dispatchers: new Map(),
    health: new Map(),
    tokenUsage: new Map(),
    ephemeral: new Map(),
    metricsLatency: new Map(),
    seaErrors: new Map(),
    modelProbe: { results: new Map(), inflight: new Set() },
    keyPool: { cooldown: new Map(), rr: new Map() },
    modelHealth: new Map(),
    probeVerdicts: new Map(),
    probeRuntime: { cooldown: new Map(), inflight: new Set() },
  }
}

/** 销毁本代缓存的代理 dispatcher（ProxyAgent 连接池，随热加载/切换释放旧池）。
 *  共享 directAgent 单例是模块级、跨重载复用，**绝不 close**——isSharedDirectAgent 身份判别
 *  兜底任何缓存键持到它都不销毁。2026-11-28 事故：'env' 模式无代理环境变量时 buildDispatcher
 *  回落该单例，gateway/proxy.ts 按原样以 'env' 为键缓存，本销毁块的 'direct' 键豁免罩不住，
 *  单例被 close 后全进程直连请求报「client is destroyed」直到重启网关。
 *  动态 import util/net（其顶层 new Agent）：本模块在 CLI 启动链上，静态引会拖进 undici
 *  （startup-lazy 守卫口径，与 gateway/state.ts 对 ./proxy.js 同款）。 */
export async function disposeDispatchers(rt: GatewayRuntime): Promise<void> {
  const { isSharedDirectAgent } = await import('../../util/net.js')
  for (const d of rt.dispatchers.values()) {
    if (d && !isSharedDirectAgent(d) && typeof d.close === 'function') {
      Promise.resolve(d.close()).catch(() => {})
    }
  }
  rt.dispatchers.clear()
}

export async function reloadRuntime(rt: GatewayRuntime): Promise<void> {
  const { loadConfig, configStatKey } = await import('../../config/store.js')
  rt.config = await loadConfig()
  // debug 开关随热加载重算（config [gateway] debug 排障时改配置即时生效，旗标/env 由模块态保留）
  ;(await import('./debuglog.js')).refreshDebugOn(rt.config.gateway)
  // 记录本次加载对应的盘上指纹：main.ts 的 watcher 收到 config.toml 事件后按此去重——
  // persistConfig 自家写盘的 rename 事件不再触发第二次整包 reload（旧实现每次保存双次 reload：
  // dispatcher 连接池销毁重建 + key 池轮转态清零 + reloads 虚增一倍）
  rt.lastConfigKey = await configStatKey()
  rt.tokens = buildTokenIndex(rt.config)
  rt.reloads++
  // 写后预热新代数 overview（perf-p2-polish）：reloads 前进在 serve 决策已降级 SWR（不挡请求
  // 线程），这里把重建提前开跑——紧随写操作的 overview 读取（UI 保存后立即 load()）join 在飞
  // 重建即拿新数据，旧串可见窗口从下一轮轮询缩到毫秒级。无缓存（页面没开过）不动作，冷启动由
  // warmupOverview 兜。动态 import 断开 state ↔ overview-view 的循环依赖。
  void import('../overview-view.js')
    .then((ov) => ov.prewarmOverviewAfterWrite(rt))
    .catch(() => {})
  // 释放旧的代理 dispatcher（ProxyAgent 连接池）：共享 directAgent 单例跨重载复用绝不关（见 disposeDispatchers）
  await disposeDispatchers(rt)
  // 已删除的 provider 健康条目一并清掉：长生命周期进程反复增删服务不残留（recordOutcome 只增不删）
  for (const id of rt.health.keys()) {
    if (!rt.config.providers[id]) rt.health.delete(id)
  }
  // 海况分桶与模型探测缓存同口径清理：recordOutcome / 周期探测同样只增不删
  for (const id of rt.seaErrors?.keys() ?? []) {
    if (!rt.config.providers[id]) rt.seaErrors?.delete(id)
  }
  for (const id of rt.modelProbe?.results.keys() ?? []) {
    if (!rt.config.providers[id]) rt.modelProbe?.results.delete(id)
  }
  // 探针 verdict 三元组键前段 = providerId（\u0000 分隔，同 modelHealth 口径）同口径清理
  for (const key of rt.probeVerdicts?.keys() ?? []) {
    if (!rt.config.providers[key.split('\u0000')[0]]) rt.probeVerdicts?.delete(key)
  }
  for (const id of rt.probeRuntime?.cooldown.keys() ?? []) {
    if (!rt.config.providers[id]) rt.probeRuntime?.cooldown.delete(id)
  }
  // per-provider 延迟采样（logs.ts logRequest 按 entry.provider 只增不删）同口径清理：
  // 已删服务的采样环（各 500 条）与 count/lastMs 失去语义，长驻进程反复增删不再永驻内存
  for (const id of rt.metricsLatency.keys()) {
    if (!rt.config.providers[id]) rt.metricsLatency.delete(id)
  }
  // ctx 待确认单与确认放行标记（evolve-confirm-inline）同口径清理：键 = provider\u0000model
  // （review 2026-11-30 P2：漏清则已删服务的待确认单仍可批准、放行标记残留——30 分钟内
  // 重加同 id 服务即被旧票放行）
  for (const key of rt.ctxPendingConfirms?.keys() ?? []) {
    if (!rt.config.providers[key.split('\u0000')[0]]) rt.ctxPendingConfirms?.delete(key)
  }
  for (const key of rt.ctxConfirmedAt?.keys() ?? []) {
    if (!rt.config.providers[key.split('\u0000')[0]]) rt.ctxConfirmedAt?.delete(key)
  }
  // 模型粒度熔断运行态（model_fallback 域）同口径清理：provider 已删，或其 model_fallback 已
  // 不含该模型键（映射被移除 → 该键的熔断记账失去语义）时清掉；幸存键跨热加载保留
  for (const key of rt.modelHealth?.keys() ?? []) {
    const sep = key.indexOf('\u0000')
    const pid = sep === -1 ? key : key.slice(0, sep)
    const model = sep === -1 ? '' : key.slice(sep + 1)
    const mf = rt.config.providers[pid]?.model_fallback
    if (!rt.config.providers[pid] || !mf || !Object.hasOwn(mf, model)) rt.modelHealth?.delete(key)
  }
  // 改发计数同口径清理（键与 modelHealth 同形：model = 被改发的原请求模型，必是该 provider
  // model_fallback 的键）：映射被移除后计数失去语义，随之清掉；幸存键跨热加载保留观测连续性
  for (const key of rt.modelFallbackCounts?.keys() ?? []) {
    const sep = key.indexOf('\u0000')
    const pid = sep === -1 ? key : key.slice(0, sep)
    const model = sep === -1 ? '' : key.slice(sep + 1)
    const mf = rt.config.providers[pid]?.model_fallback
    if (!rt.config.providers[pid] || !mf || !Object.hasOwn(mf, model)) rt.modelFallbackCounts?.delete(key)
  }
  // 半开探针计数同口径清理（键与 modelHealth 同形：model = 被探的主模型）：provider 已删或
  // 映射键移除时清掉；幸存键跨热加载保留观测连续性
  for (const key of rt.modelProbeCounts?.keys() ?? []) {
    const sep = key.indexOf('\u0000')
    const pid = sep === -1 ? key : key.slice(0, sep)
    const model = sep === -1 ? '' : key.slice(sep + 1)
    const mf = rt.config.providers[pid]?.model_fallback
    if (!rt.config.providers[pid] || !mf || !Object.hasOwn(mf, model)) rt.modelProbeCounts?.delete(key)
  }
  // key 池运行态（失效冷却/轮转游标）全清：keys 配置可能已被改（换 key / 增删条目），
  // 按索引记账的冷却对新 key 不成立——人工换 key 后立即恢复轮转，无须等满 15min 冷却。
  // 内联清空而非引 state/keypool：state/ 四域模块互不引用（见本文件头拆分说明），types ← 四模块单向
  rt.keyPool.cooldown.clear()
  rt.keyPool.rr.clear()
  // 临时 harness 重登记（C14）：热加载整包替换了 config/tokens，runtime-only 的 eph 条目
  // 需重新注入（未过期者）；过期与 id 被真实条目占用者在 reapply 内自行清场
  reapplyEphemeralHarnesses(rt)
  // 已删 harness 的 token 限额计数（tokenlimits 按 harnessId 只增不删）同口径清理（P2-7）。
  // 必须放在 reapply 之后：临时 harness 幸存者此时已重新注入 config.harness，先清会把
  // 幸存临时条目的当日计数误删（unregisterEphemeralHarness 自己摘条目时会顺手清自己的计数）
  for (const id of rt.tokenUsage.keys()) {
    if (!rt.config.harness[id]) rt.tokenUsage.delete(id)
  }
}
