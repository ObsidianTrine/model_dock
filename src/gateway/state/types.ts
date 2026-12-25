import type { Dispatcher } from 'undici'
import type { Config, ProfileConfig, ProviderConfig } from '../../config/types.js'
import type { HolidayCalendar, HolidayDayNamed } from '../daytype.js'

/** failover 链逐候选记录：真实转发候选记 status+ms；被跳过候选（candidateSkip/排队超时）note=跳过原因短码。
 *  附着于 LogEntry.attempts / UpstreamError.attempts（链中途抛出时经错误对象带出）。 */
export interface LogAttempt {
  provider: string
  status?: number
  ms?: number
  /** 跳过/失败原因短码（与 LogEntry.cause 同一枚举）：proto_endpoint_missing / key_pool_empty / key_cooldown / key_pool_rejected / queue_full / model_mismatch / model_cooldown / connect_failed / headers_timeout / reset_after_send
   *  model_cooldown = 模型级熔断快速失败（(provider, model) 熔断且无 model_fallback 映射，relay.ts
   *  forwardToUpstream 候选级跳过，无真实上游往返；错误本身 cause 仍打 'quota'）
   *  reset_after_send = 连接被对端重置（ECONNRESET/EPIPE）——可能发生在请求体已送达之后（上游
   *  可能已处理甚至已计费），区别于「确未送达」的 connect_failed；重放边界定案与
   *  [gateway] failover_on_reset 严格模式见 docs/ops/known-issues.md */
  note?: string
}

export interface LogEntry {
  ts: string
  /** 默认 'request'（转发请求）；管理面连接测试也记为 request，便于排查 */
  kind?: 'request'
  harness: string
  profile: string
  provider: string
  model?: string
  path: string
  status?: number
  ms?: number
  err?: string
  /** 日志级别（结构化日志惯例，供按严重度筛选）：error=请求失败（status≥400/err）；warn=偏离主选直连成功（发生改发/排队/退避等事件，reason 非空）；info=普通成功。logRequest 统一补写，旧日志无此字段。 */
  level?: 'info' | 'warn' | 'error'
  /** 网关侧错误归类短码（机器可读；显示文案由前端按语言映射，服务端不固化语言）：
   *  proto_endpoint_missing / key_pool_empty / key_cooldown / key_pool_rejected / queue_full /
   *  connect_failed / headers_timeout / quota / upstream_4xx / upstream_5xx / unauthorized /
   *  local_limit / client_abort / stream_interrupt */
  cause?: string
  /** 可操作修复建议（来自 translateUpstreamError 的 modeldock 信封拆出，不再被 err 截断吞掉） */
  hint?: string
  /** failover 链逐候选记录：仅当链长>1 或最终失败时写入，直连成功不写（文件保持精简） */
  attempts?: LogAttempt[]
  /** 路由事件标记：仅在偏离主选直连成功时设置（failover_to:<id>、replayed_from:<id>、down_all、skip_all）；缺席=普通成功，日志过滤依赖「非空即事件」 */
  reason?: string
  /** 请求关联 ID（8 字节 hex）：handleRequest 入口生成，与响应头 x-modeldock-request-id、错误响应体
   *  modeldock.requestId 三处一致，供用户拿 id 在日志里检索一次失败请求的全链路。 */
  requestId?: string
  /** 401 归因线索：无效 token 的前 8 字符（绝不写完整 token）；err 文案按此前缀反查已知 harness 点名归属 */
  tokenHint?: string
  /** 上游响应观测到的 token 用量（总口径：缓存读计入输入成本）。
   *  从响应流旁路解析（SSE 逐行 / 小体积 JSON），尽力而为——旧日志与解析失败时缺省。
   *  billable_tokens 为可计费口径（剔除缓存读，公式见 src/gateway/usage.ts）：
   *  orchestrator token 熔断与 reconcile 分歧率用；旧日志无此字段。 */
  usage?: {
    input_tokens: number
    output_tokens: number
    cache_read_tokens: number
    cache_creation_tokens: number
    billable_tokens?: number
  }
  /** 上游限流信号（编排器 429 风暴前主动降并发的数据源）：上游响应带限流头才记、缺失不猜
   *  （旧日志与上游未带头时整个字段缺省，/logs/query 消费方零感知）。remaining = x-ratelimit-remaining；
   *  reset = x-ratelimit-reset 归一为 epoch ms（各上游单位不一，量级判单位见 parseRatelimitHeaders）；
   *  retry_after_ms = Retry-After 相对毫秒（与 relay 429 退避重试同一解析，parseRetryAfterMs）。
   *  429 次数本身已入 metrics 错误分桶（state/sea.ts SeaMinuteBucket['429']），此处只留信号值不重复计数。 */
  ratelimit?: {
    remaining?: number
    reset?: number
    retry_after_ms?: number
  }
}

/** 操作审计：Web 控制台修改类配置操作（添加/编辑/删除服务、切换、接入等） */
export interface AuditEntry {
  ts: string
  kind: 'audit'
  /** 操作名（中文渲染，如「添加服务」）；双语条目另有 op_en */
  op: string
  /** 操作名英文渲染；缺省 = 旧条目只有主字段语言，展示端按需回退 */
  op_en?: string
  /** 操作目标，如服务 id、客户端 id、路由名（原文照存，枚举型值另有 target_en） */
  target: string
  /** 操作目标英文渲染（仅 target 为枚举型文案时存在，如 开启/关闭） */
  target_en?: string
  /** 变更摘要（不含任何密钥明文；中文渲染） */
  detail?: string
  /** 变更摘要英文渲染；缺省 = 旧条目 */
  detail_en?: string
  ok: boolean
  err?: string
  /** err 的英文渲染（err 为动态文本时无对译则缺省） */
  err_en?: string
  /** 来源：web（本机控制台同源）、token（携带 admin token，CLI 兼容调用）、lan（手机简版控制台）、tray（系统托盘，x-modeldock-source 头标记）、
   *  cli（命令行直呼）、daemon（网关/同步后台收口——密钥收口审计专用：ops 层不感知请求来源，请求级来源见同日路由审计条目） */
  source: 'web' | 'token' | 'lan' | 'tray' | 'cli' | 'daemon'
}

/** 后台链路事件（无请求上下文的吞错上报）：定时任务、后台挂载、密钥迁移等失败，经
 *  logEvent（有 rt）/ reportEvent（ops 层无 rt）记录。op 是程序字段用英文短词；err 是错误
 *  原文（动态文本，可能是任一语言）。harness/profile/provider/path 为占位：页面日志表把非
 *  audit 条目按请求行渲染，占位保证各列不显示 undefined（UI 不必改）。 */
export interface EventEntry {
  ts: string
  kind: 'event'
  level: 'warn' | 'error'
  op: string
  err: string
  harness: '-'
  profile: '-'
  provider: '-'
  path: string
}

export type RingEntry = LogEntry | AuditEntry | EventEntry

export interface ResolvedTarget {
  harness: string
  profileName: string
  profile: ProfileConfig
  provider: ProviderConfig
  /** 故障切换候选的模型映射（"<providerId>:<modelId>" 条目）；设置时请求体模型强制改写为该值 */
  modelOverride?: string
  /** 该 target 由客户端钉住路由（harness.route）解析而来：pickTarget 以钉住服务为最高优先主候选，
   *  不随全局「正在使用」（当前槽/定时窗口）走——与展示层口径一致（overview 客户端卡、烤模型重写均豁免钉住） */
  viaHarnessPin?: boolean
}

export type ResolveResult =
  | { ok: true; target: ResolvedTarget }
  | { ok: false; status: number; message: string; hint?: string }

export interface GatewayRuntime {
  config: Config
  /** token → harness id */
  tokens: Map<string, string>
  ring: RingEntry[]
  /** 成功请求小环形缓冲（与 ring 同构、独立上限）：2xx 且无 err/reason 的转发请求才进，
   *  供控制台「成功请求」筛选页展示/复制（默认错误视图不受影响）。可选：测试手搭的 rt 可不建。 */
  okRing?: LogEntry[]
  startedAt: number
  adminToken: string
  reloads: number
  /** 最近一次 reloadRuntime 加载对应的 config.toml 盘上指纹（store.configStatKey，mtimeMs:size）。
   *  watcher 收到 config.toml 事件后按此去重：persistConfig 自家写盘已随写热加载，防抖到期
   *  指纹未变即跳过第二次整包 reload。undefined = 本进程尚未加载过（首个事件保守重载）。 */
  lastConfigKey?: string
  /** proxy 配置值 → dispatcher（undefined = 直连） */
  dispatchers: Map<string, Dispatcher | undefined>
  /** providerId → 自动路由健康/熔断状态（仅 auto_failover 开启时使用） */
  health: Map<string, HealthState>
  /** harnessId → 数据面限额计数（tokenlimits.ts；内存态重启清零，未配 limits 的 harness 无条目——
   *  ephemeral 例外：无条件建账计量，供编排器预算实测账读数，见 state/tokenlimits.ts） */
  tokenUsage: Map<string, TokenUsageState>
  /** runtime-only 临时 harness 注册表（id → 状态；provision/revoke/TTL sweeper 维护，
   *  逻辑见 state/runtime.ts）。内存态：进程重启即全部失效（设计如此——用完即焚凭据），
   *  config 热加载经 reapplyEphemeralHarnesses 重登记幸存条目。 */
  ephemeral: Map<string, EphemeralHarnessState>
  /** 实际监听端口（可能因占用与配置不同） */
  port?: number
  /** 手机简版控制台（LAN）第二监听器运行态；随网关生命周期启停。host=实际绑定地址（对外 URL 只列真正可达的地址） */
  lan?: { server: import('node:http').Server; port: number; token: string; host: string }
  /** 节假日日历的 rt 级缓存（30s TTL 懒加载，见 calendarCache；日历缓存文件更新最迟 30s 生效）：
   *  定时窗口 dayFilter 判定与 overview 日类型/假期展示共用 */
  calendar?: HolidayCalendar
  calendarDays?: HolidayDayNamed[]
  calendarAt?: number
  /** 配置目录 watcher 存活状态（main.ts 接线：watch 建立成功 → true，watcher close → false）。
   *  只读状态位：health 端点消费；未接线（嵌入式/测试直建 rt）为 undefined → health 报 null（未知）。 */
  watcherAlive?: boolean
  /** providerId → 轻量耗时 ring（最近 500 条 ms 采样 + 累计请求数；/_modeldock/metrics 消费）。
   *  logRequest 顺手累计，reload 不清空（跨热加载保留观测连续性）。 */
  metricsLatency: Map<string, ProviderLatencyRing>
  /** providerId → 海况滑窗错误分桶（/_modeldock/metrics 的 providers[].errors 与 sea_state 数据源）。
   *  recordOutcome 顺手记账（与熔断判定同源不同构，见 state/sea.ts）；reload 随服务删除清理。 */
  seaErrors?: Map<string, SeaProviderErrors>
  /** 上游模型可用性探测运行态（modelprobe.ts 周期探测写入；GET /_modeldock/model-availability 消费） */
  modelProbe?: ModelProbeState
  /** provider 多 key 池运行态（内存态，重启清零；配置热加载全清——key 可能已被替换，
   *  按索引记的失效冷却对换上的新 key 不成立）。逻辑见 state/keypool.ts。 */
  keyPool: KeyPoolState
  /** (provider, key 指纹, model) 三元组 → 服务探针 verdict 热态（probe/verdict.ts 维护；
   *  重启清零，probe-<date>.jsonl 启动回放重建；reload 清理已删 provider 条目） */
  probeVerdicts?: Map<string, ProbeVerdict>
  /** 探针运行轮次进度（p14-progress，runId → 最近轮次上报）：服务健康弹层「检测中 · 采样 n/m ·
   *  第 i/k 轮」的数据源。sample/samples 由引擎采样循环填（jittery 3 采样；0 = 已注册未开跑）。
   *  端点层注册建位/finally 删，引擎逐轮覆盖写；纯内存重启清零。 */
  probeRunProgress?: Map<string, { probe: string; provider: string; round: number; rounds: number; sample: number; samples: number; at: number }>
  /** ctx 待确认单（evolve-confirm-mode）：confirm 模式（enabled 缺省）下垫包探测转待确认的
   *  落点——控制台「确认花费」弹窗的数据源。ctxgate.ts 维护，30 分钟 TTL 纯内存清零。 */
  ctxPendingConfirms?: Map<string, import('../probe/ctxgate.js').CtxPendingConfirm>
  /** 用户确认放行时刻（key = provider\0model，30 分钟内单次有效）：engine 派发期复核读它放行。 */
  ctxConfirmedAt?: Map<string, number>
  /** 探针引擎运行态（probe/engine.ts 维护；纯内存重启清零） */
  probeRuntime?: ProbeEngineRuntime
  /** providerId+model → 模型粒度熔断状态（key = `${providerId}\u0000${model}`）：模型级容灾
   *  （provider.model_fallback 域）的记账面，见 state/routing.ts recordModelOutcome。内存态
   *  重启清零；reload 清理 provider 已删或其 model_fallback 已不含该模型键的条目。
   *  可选 + 惰性建表：兜底测试/嵌入式直建 rt 未带字段的场景（同 seaErrors/modelProbe 先例）。 */
  modelHealth?: Map<string, ModelHealthState>
  /** providerId+model → 模型级容灾改发计数（key/口径同 modelHealth，model = 被改发的原请求
   *  模型）：「改发已发生」的显式观测面，见 state/routing.ts recordModelFallback 与
   *  /_modeldock/metrics 的 model_fallback 段。内存态重启清零；reload 清理同 modelHealth 口径。
   *  可选 + 惰性建表（同上）。 */
  modelFallbackCounts?: Map<string, ModelFallbackCounter>
  /** providerId+model → 半开探针放行累计次数（key/口径同 modelHealth，model = 被探的主模型）：
   *  modelMeltdownGate 放行探针时 +1（markModelProbe），纯观测面，消费于 /_modeldock/metrics
   *  的 model_meltdown[].probe_count。单调累计（探针已发生是历史事实，重熔断不清零）；
   *  内存态重启清零；reload 清理同 modelHealth 口径。可选 + 惰性建表（同上）。 */
  modelProbeCounts?: Map<string, number>
}

/** 模型粒度熔断状态（model_fallback 域）：与 provider 级 HealthState 同构但更瘦——只由
 *  quota（额度耗尽）档记账（recordModelOutcome），无 okStreak/lastMs；解熔断靠 ok 记账
 *  或 15min TTL 自然过期。TTL 过期后进入「半开」：主模型角色经 modelMeltdownGate 每
 *  PROBE_INTERVAL_MS 放一个探针请求试回（probeAt 记上次放行时刻），其余流量继续按熔断
 *  语义改写/快速失败；探针失败立即重熔断，成功由 ok 记账全量恢复。备用模型角色仍走裸
 *  isModelMeltdown（链尾合成处不探，见 routing.ts）。 */
export interface ModelHealthState {
  /** 60s 滑动错误窗口（t0 起算点，count 错误次数） */
  errWindow: { t0: number; count: number }
  /** 熔断截止时间戳；未熔断则为 undefined */
  meltdown_until?: number
  /** 触发本次熔断的错误类（当前仅 quota） */
  meltdown_cls?: 'quota'
  /** 上次半开探针放行时刻（epoch ms；闸内同步登记，见 modelMeltdownGate）；仅在熔断
   *  TTL 已过期的半开期有语义，解熔断/重熔断时清 undefined */
  probeAt?: number
}

/** 模型级容灾改发计数条目（纯观测，不参与熔断/门禁判定）：fallbackCount = 改发累计
 *  （闸门预改写命中 + 链尾合成两路都计）；absorbedCount = 其中闸门吸收（请求被预改写、
 *  未触达原模型上游）的次数。键 = `${providerId}\u0000${model}`，model = 被改发的原请求
 *  模型（与 modelHealth 同口径）。单调累计、熔断解除不清零——改发已发生是历史事实。 */
export interface ModelFallbackCounter {
  fallbackCount: number
  absorbedCount: number
}

/** 多 key 池运行态：cooldown = providerId → key 池索引（providerKeyRefs 下标）→ 冷却截止 ms 时间戳；
 *  rr = providerId → round-robin 轮转游标（把并发 worker 的请求均摊到池内各 key，避免集中撞 429）。 */
export interface KeyPoolState {
  cooldown: Map<string, Map<number, number>>
  rr: Map<string, number>
}

/** per-provider 耗时采样的有界结构：samples 是环形窗口（超出裁最旧），count 是进程生命周期
 *  内该 provider 的总请求数（单调递增，不受窗口裁剪影响），lastMs 是最近一条耗时。 */
export interface ProviderLatencyRing {
  samples: number[]
  count: number
  lastMs?: number
}

/** 单 harness 的数据面限额计数状态（内存态，rt 级；重启清零）。见 state/tokenlimits.ts。 */
export interface TokenUsageState {
  /** rpm 固定窗口起点（实现为整窗清零：now - rpmStart > 60s 时 rpmCount 归零——窗口边界
   *  附近存在 2× 突发空间，对「熔断丝」定位可接受；如需精确限流改双桶/真滑动窗口） */
  rpmStart: number
  /** 窗口内请求数（含失败/中止——它们同样是上游压力） */
  rpmCount: number
  /** 本地日键（YYYY-MM-DD），跨日自动清零 */
  dayKey: string
  /** 当日累计 token（input 含缓存读/建 + output，与 reconcile 对账口径一致） */
  dayTokens: number
  /** 当日累计可计费 token（usage.billable_tokens：剔除缓存读；旧 usage 无该字段按 0 起步）。
   *  不参与 daily_tokens 限额判定（那是 runaway 熔断丝，总口径正确），仅供
   *  /_modeldock/harness-usage 消费方（编排器预算实测账）读用。 */
  dayBillableTokens: number
}

/** runtime-only 临时 harness（C14）：POST /_modeldock/harness/provision 签发的「用完即焚」
 *  worker 凭据。只活在网关内存（重启清零 = 全部临时凭据即刻失效，设计如此，短命凭据不值得
 *  持久化）；config.toml / secrets.json 永不落盘——mutateConfig 每次从盘上重读（loadConfig
 *  structuredClone），rt.config 里注入的临时条目没有任何写回路径。 */
export interface EphemeralHarnessState {
  id: string
  /** 随机 token（mdk_eph_ 前缀）；明文仅 provision 响应出现一次、绝不回显（口径见 server.ts hProvisionHarness 注） */
  token: string
  /** 钉定 profile 名；缺省 = 跟随 active_profile（与持久 harness 的 route 字段同语义） */
  route?: string
  /** 签发时刻（epoch ms） */
  createdAt: number
  /** 到期时刻（epoch ms）：TTL sweeper 过点即摘（60s 节奏，分钟级精度足够） */
  expiresAt: number
  /** 配了就挂进 tokenlimits per-harness 日限额（超限 429 与现有 daily_tokens 行为一致） */
  maxDailyTokens?: number
}

/** 健康状态：滑动窗口错误计数 + 熔断截止时间。窗口内错误数达阈值即熔断，冷却后探活恢复。 */
export interface HealthState {  /** 60s 滑动错误窗口（t0 起算点，count 错误次数） */
  errWindow: { t0: number; count: number }
  /** 熔断截止时间戳；未熔断则为 undefined */
  meltdown_until?: number
  /** 触发本次熔断的错误类（connect/429/5xx/quota）；随熔断清零一并清除。观测面暴露用
   *  （/_modeldock/metrics 熔断字段；编排侧风暴闸只对 quota/429 类外部风暴感兴趣）。 */
  meltdown_cls?: 'connect' | '429' | '5xx' | 'quota'
  /** 连续成功次数（≥3 清零熔断） */
  okStreak: number
  /** 最近一次成功请求/探活的耗时 ms（供 overview 展示与备用链同优先级决胜；失败不写，见 recordOutcome） */
  lastMs?: number
}

// ===== 海况观测（state/sea.ts 维护；全部内存态，重启清零）=====

/** 海况滑窗单分钟分桶：错误类与 HealthState.meltdown_cls 同枚举。total 含成功与中性 4xx
 *  （作错误率分母；未出网的本地跳过经 recordOutcome skipSea 旁路不进桶，见 routing.ts）；
 *  429 不含 quota——relay 分类互斥（429+quota 体归 quota），quota 单列。 */
export interface SeaMinuteBucket {
  /** epoch 分钟数（floor(ms / 60000)）：环形槽位与新鲜度判定键 */
  minute: number
  total: number
  connect: number
  '429': number
  '5xx': number
  quota: number
}

/** 窗口聚合视图（metrics providers[].errors 的 last_5m/last_60m 暴露形状）：
 *  error_rate = 四类错误合计 / total（中性 4xx 只摊分母），四位小数。 */
export interface SeaWindowView {
  total: number
  connect: number
  '429': number
  '5xx': number
  quota: number
  error_rate: number
}

/** providerId → 海况分桶运行态。slots 固定 60 槽环形（槽位 = minute % 60，槽内 minute 不匹配
 *  即陈旧数据、按需清零重用免裁剪）；lastError* 供排查定位最近一次错误（经 recordOutcome 记账）。 */
export interface SeaProviderErrors {
  slots: (SeaMinuteBucket | undefined)[]
  lastErrorAt?: number
  lastErrorCls?: 'connect' | '429' | '5xx' | 'quota'
}

/** 聚合海况信号（metrics 的 sea_state 字段形状）：storm 判定常量见 state/sea.ts 顶部。 */
export interface SeaState {
  storm: boolean
  /** 命中的风暴规则短码（meltdown_majority / rate_429_60m），storm=false 时为空数组 */
  reasons: string[]
  /** 当前处于熔断期的 enabled 服务数 */
  meltdown_count: number
  updated_at: string
}

// ===== 上游模型可用性探测（modelprobe.ts 维护；内存态，重启清零）=====

/** 单个 provider 的上游模型目录探测结果（GET /_modeldock/model-availability 的条目形状） */
export interface ProviderAvailability {
  ok: boolean
  /** ISO 时间戳：本次探测完成时刻（成功失败都刷新） */
  fetched_at: string
  /** ok=true：上游 /models 返回的模型 id（保持上游顺序） */
  model_ids?: string[]
  /** ok=false：失败原因（fetchModelIds 聚合报错，含逐候选端点尝试明细） */
  error?: string
}

/** 上游模型可用性探测运行态 */
export interface ModelProbeState {
  /** providerId → 最近一次探测结果（含失败负缓存：端点只读缓存，不触发补打失败上游） */
  results: Map<string, ProviderAvailability>
  /** 探测中的 providerId：调度 tick 与在飞请求去重，不重复打上游 */
  inflight: Set<string>
}

// ===== 服务探针（src/gateway/probe/ 维护；verdicts 热态重启清零、由 probe-<date>.jsonl 回放重建，
// cooldown/inflight 纯内存重启清零）=====

/** 探针 verdict 状态：unverified = 尚无定论证据（含 jittery 未达共识的首次采样）；stale = 证据
 *  超 7 天无刷新（读面经 effectiveVerdictState 兜底判定，不依赖清扫任务跑没跑）。 */
export type ProbeVerdictState =
  | 'healthy'
  | 'degraded'
  | 'quota'
  | 'auth-dead'
  | 'unreachable'
  | 'unverified'
  | 'stale'

/** verdict 证据五件套 {source, at, 状态码, 脱敏错误体摘要, 耗时}：err 已按 key 明文剥离并截断
 *  （probe/verdict.ts sanitizeErrorSummary），unverified 标记 jittery 冲突采样（未翻状态）。 */
export interface ProbeEvidence {
  source: string
  /** 证据时间（epoch ms）：freshness 与趋势时间线的锚点 */
  at: number
  status?: number
  err?: string
  ms?: number
  unverified?: boolean
}

/** jittery 冲突采样缓冲条目：样本主张的状态 + 其证据（3 取中位共识的输入） */
export interface ProbePendingSample {
  state: ProbeVerdictState
  evidence: ProbeEvidence
}

/** 能力实证记录（探针 P3–P7 落 verdict 的能力结论，任务 10）：ok=该能力实测拥有；
 *  at=证据时间（epoch ms）。evidence 只存最新一个样本（多探针共用三元组互相覆盖），
 *  能力结论必须按标记独立累积才能并存——P4 与 P5 各记各的，互不冲掉。 */
export interface ProbeCapabilityRecord {
  ok: boolean
  at: number
}

/** (provider, key 指纹, model) 三元组的健康结论。键 = `${provider}\u0000${keyFp}\u0000${model}`
 *  （与 modelHealth 同款分隔），keyFp 为 sha256(key) 前 8 位十六进制——绝不含 key 明文
 *  （对齐 keyPoolHealthView 红线）。 */
export interface ProbeVerdict {
  provider: string
  keyFp: string
  model: string
  state: ProbeVerdictState
  evidence: ProbeEvidence
  /** jittery 冲突采样缓冲（未达 3 取中位共识的待决样本；非 jittery 恒缺席） */
  pending?: ProbePendingSample[]
  /** advisory 观测旁注（P12 身份核对等）：最新一次 advisory 样本的观测值——只记录不参与
   *  状态判定（advisory 永不翻状态）；后续非 advisory 样本不清除，供人复核最近一次观测 */
  advisory?: Record<string, unknown>
  /** 能力实证记录（P3–P7，按能力标记累积；healthy/degraded 样本才记，其余状态不发明结论）。
   *  resolveModelMeta 探针层（probeCapabilityView 派生）与控制台「实测/目录」徽标的数据源 */
  capabilities?: Record<string, ProbeCapabilityRecord>
  /** ctx 探针档位实测记录（model-meta-evolution：probe:ctx 样本携带，档位验证通过的上界值）。
   *  probeContextWindowView 的鲜活腿素材；沉淀层（evolve/store）context_window 字段的实测来源 */
  ctxWindow?: { value: number; at: number }
}

/** 探针引擎运行态：cooldown = providerId → 探针冷却截止 ms（429 负缓存 10 分钟，与 keypool
 *  冷却互不相干——探针不打 markKeyCooldown）；inflight = 在飞 providerId（跨 run 同 provider
 *  串行互斥）。 */
export interface ProbeEngineRuntime {
  cooldown: Map<string, number>
  inflight: Set<string>
}
