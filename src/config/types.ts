import type { Lang } from '../util/i18n.js'

export type Protocol = 'anthropic' | 'openai' | 'responses'
export type AuthStyle = 'bearer' | 'x-api-key'
export type ModelSource = 'preset' | 'fetched' | 'manual'
export type { Lang }

export interface ModelMeta {
  display_name?: string
  /** 输入上下文（tokens） */
  context_window?: number
  /** 最大输出（tokens） */
  max_output?: number
  capabilities?: string[]
  source: ModelSource
}

export interface ProviderConfig {
  name?: string
  base_url: string
  protocol: Protocol
  auth_style: AuthStyle
  /** file:<id> | keychain:<id> | env:<VAR> | 明文值（不推荐） */
  key_ref: string
  /** 多 key 池（可选）：每个元素与 key_ref 同格式（file:<id> | keychain:<id> | env:<VAR> | 明文）。
   *  网关在 key 间 round-robin 轮转（多客户端 worker 不再挤同一把 key 撞 429），上游 401/403
   *  自动把失效 key 打入冷却并轮转到下一把（见 src/gateway/state/keypool.ts）。
   *  向后兼容：缺省（或空数组/全非串条目）回落 [key_ref]，key_ref 字段保留不删；两处都不配 = 既有「无 key」行为。 */
  keys?: string[]
  /** direct | env | http://host:port */
  proxy?: 'direct' | 'env' | string
  /** 是否参与自动路由（默认 true；设 false = 手动下线，不探测也不作候选） */
  enabled?: boolean
  /** 自动路由候选排序权重（数值大者优先；缺省 0；仅 auto_failover 开启时生效） */
  priority?: number
  /** 每协议的 base_url（如同时支持 anthropic/openai/responses 供不同客户端直连）；base_url 作缺省/默认协议端点 */
  endpoints?: Partial<Record<Protocol, string>>
  /** 该服务的并发请求数上限（网关侧内存信号量，含排队中请求；0 或缺省 = 不限）。
   *  多 agent worker 并发打上游易触发上游 429（如 GLM 并发≈2 即限流），设为上游实测可承受的
   *  并发数可让超额请求在网关内排队等待（等待时长见 gateway.queue_wait_ms）而非压垮上游 */
  max_concurrency?: number
  models?: Record<string, ModelMeta>
  /** 模型级容灾映射（同服务商内）：上游模型 ID → 备用模型 ID。仅额度耗尽类错误（HTTP 402 或
   *  429 且错误体带额度特征）且该服务候选链走完后触发，改发同服务的备用模型重试；
   *  未映射的模型永不触发（审查/规划等质量敏感角色的模型保护由此天然成立）。
   *  写入口（CLI/控制台）检查价格闸：两模型 input/output 单价差超 5% 或查不到价时弹提醒，
   *  确认后放行（CLI --force）——防呆非红线；config.toml 手编只做形状校验（migrate），价格闸不拦启动。 */
  model_fallback?: Record<string, string>
  /** 探针代表模型（可选，probe-model-select）：探针套件与被动聚合用哪个模型代表本服务发请求
   *  （健康结论按 服务×key×模型 三元组记录）。贵模型当代表探针不划算时，可指定为便宜模型。
   *  解析顺序（resolveProbeModel 统一口径）：probe_model（须在本表内，非法回落）> 服务默认
   *  模型（引用本服务的 profile 的 default_model）> 模型表第一个。缺省字段 = 跟随默认模型。 */
  probe_model?: string
}

export interface ProfileConfig {
  name?: string
  provider: string
  default_model?: string
  /** 请求模型名（支持 * 通配）→ 上游模型名 */
  aliases?: Record<string, string>
  /** 故障切换候选（主服务不可达时依次尝试）。条目："<providerId>"（透传原模型名）或 "<providerId>:<modelId>"（改写为该模型） */
  fallback?: string[]
  /** 任务等级标签（自由短标签，如 heavy/light）：故障切换隔离依据——自动备用链与避开补链
   *  只在「被同 tier profile 引用的服务」内倒换，防止重活静默落到便宜服务（反之亦然）。
   *  未设 = 不隔离；手动 fallback 与「下一个切换」人工钉定是显式配置，不受限 */
  tier?: string
}

export interface HarnessEntry {
  /** gateway = 指向本地网关；file = 接管文件但客户端自管路由；direct = 独立直连（写上游 url+key，不经网关） */
  mode: 'gateway' | 'file' | 'direct'
  /** default = 跟随 active_profile；否则钉死到某 profile。direct 模式下 = 直连目标 profile（切回网关/换目标时用） */
  route?: string
  /** direct 模式：实际写入客户端的直连地址（PlanResult.writtenBaseUrl；workbuddy 等按 url 匹配自己条目时用） */
  direct_base?: string
  token?: string
  attached_at?: string
  files?: string[]
  /** attach 时选定的客户端自身 profile（如 dsh 的 desktop / web）；模式切换时按此范围重写 */
  client_profiles?: string[]
  /** 接入时写入的网关地址（如 http://127.0.0.1:8687）；detach 据此做精确匹配，避免误删用户其他本地代理配置 */
  gateway_base?: string
  /** 数据面限额（水密舱熔断丝，超限 429）：rpm = 每分钟请求数上限；daily_tokens = 本地日
   *  token 花费上限（input 含缓存读/建 + output，与 reconcile 对账口径一致）。不设 = 不限。
   *  计数在网关内存（重启清零）——定位是 runaway 熔断丝不是计费账本，计费事实在 usage 日志 */
  limits?: { rpm?: number; daily_tokens?: number }
}

export interface AdapterPack {
  format: 'json' | 'toml' | 'yaml'
  config_file: string
  detect?: { file_exists?: boolean; key_path?: string }
  /** 路径表达式 → 值模板，支持 {token} {port} {base_url} {base_url_openai} 变量 */
  upsert: Record<string, string>
}

export interface GatewayConfig {
  port?: number
  idle_timeout_ms?: number
  retries?: number
  /** 等待上游响应头的时限 ms（非流式长推理可能超 60s；默认 60000） */
  headers_timeout_ms?: number
  /** 网关请求体缓冲上限（MB，默认 16）。模型改写需完整缓冲请求体；超限返回 413。确需更大包体（大 PDF/多附件）时上调 */
  max_body_mb?: number
  /** JSONL 日志（gateway-*.jsonl / audit-*.jsonl）按天文件保留天数：早于该天数的日文件在网关启动与每日定时自动删除（默认 30）；0 = 禁用清理、全部保留 */
  log_retention_days?: number
  /** debug 日志开关：开启后向 logs/debug-<date>.jsonl 记录管理面访问、子进程调用等诊断明细（默认关）。与 `MODELRDOCK_DEBUG=1` 环境变量、`gateway start --debug` 旗标任一为真即生效；本键随热加载即时生效，适合排障时临时开启、定位后关闭 */
  debug?: boolean
  /** 开启「程序自动选主」（定时窗口按时间接管主服务；默认关=主服务完全由人工/默认路由决定）。故障切换（主服务不可达时切备用）不受此开关影响，始终可用 */
  auto_failover?: boolean
  /** 「当前」槽人工钉定的主服务 id：设置后实际路由优先走它（人为修改优先于程序自动，含定时窗口；它不可达时自动落回窗口/默认路由再故障切换）；留空=自动态，程序按窗口/默认路由选主 */
  auto_route_provider?: string
  /** 已送达状态下允许切换备用服务的上游状态码（如 [429,503]）；缺省空 = 不切换（安全边界：已送达的响应原样返回） */
  failover_status_codes?: number[]
  /** 连接被对端重置（ECONNRESET/EPIPE）时是否切换备用服务（默认 true = 保持切换）。这类错误
   *  可能在请求体已完整送达之后才发生——上游可能已处理甚至已计费，切换=可能重复计费；
   *  但 reset 绝大多数发生在连接/请求早期，双计只是尾部风险，业界（Envoy/Higress）同样
   *  保持切换。false = 严格不重放（计费敏感场景）：reset 类错误不再切候选、也不原地重发，
   *  直接按连接失败落错（请求日志留痕 note=reset_after_send 可审计）；ECONNREFUSED/
   *  ENOTFOUND/ETIMEDOUT 等其它传输错误（确未送达）不受本开关影响、照常切换 */
  failover_on_reset?: boolean
  /** provider 并发闸（max_concurrency）满载时的排队等待上限 ms（默认 2000）；超时按并发满载处理（跳下一候选或回 429） */
  queue_wait_ms?: number
  /** 上游 429 限流的原地重试预算（整条候选链共享，默认 2；0 = 关闭原地重试）。有 Retry-After 头按其等待（≤5s 才等），无头按 1s/2s 指数退避；额度耗尽体不重试 */
  rate_limit_retries?: number
  /** 「下一个切换」槽人工钉定：主服务不可达时优先切到它（插到备用链首位；它也不可用时按备用链自动顺延）；留空=按 priority/实测耗时自动排序 */
  route_next?: string
  /** 自动备用链：手动 fallback 之外，自动把已启用服务补进切换候选（按定时窗口/优先级/实测耗时排序，模型名原样透传）；缺省开，仅显式 false 关闭 */
  auto_fallback?: boolean
  /** 定时切换：时段内优先走指定服务/模型（每次请求实时求值，无定时器）；生效日由日类型判定（法定节假日数据源 holiday-cn） */
  schedule?: { enabled?: boolean; windows?: ScheduleWindow[] }
}

export interface ScheduleWindow {
  /** HH:mm（本地时间，含） */
  start: string
  /** HH:mm（本地时间，不含；小于 start 视为跨午夜，后半夜归属窗口起始日） */
  end: string
  /** 候选条目语法："<providerId>"（透传模型）或 "<providerId>:<modelId>"（改写模型） */
  target: string
  /** 生效的星期几（1=周一…7=周日）；缺省 = 不限。与 dayFilter 同时配置时取交集 */
  days?: number[]
  /** 生效日类型（日历判定，节假日数据源 holiday-cn）：workday=周一至五与调休补班日（不含法定节假日）；weekend=周六日；holiday=法定放假日；缺省 = 每天 */
  dayFilter?: 'workday' | 'weekend' | 'holiday'
  /** 窗口模式：'prefer'（缺省）= 时段内优先走 target；'avoid' = 时段内避开 target 服务（其余服务照常按优先级顺延；仅到服务粒度，模型部分被忽略） */
  mode?: 'prefer' | 'avoid'
}

/** 探针套件配置（provider test --probe / 控制台健康探针，见 src/gateway/probe/）。全字段有缺省，不配即按缺省工作。 */
export interface ProbeConfig {
  /** 探针套件总开关（默认 true）：显式 false 时引擎拒绝全部派发（含 P15 被动聚合） */
  enabled?: boolean
  /** 全局探针并发闸（整数，限 2–4，默认 2）；同 provider 内始终串行互斥 */
  concurrency?: number
  /** 探针月度预算（tokens，自然月累计实际 tokens 达到即硬停，默认 2000000；控制台探针自耗弹层可改） */
  budget_tokens?: number
  /** 周期调度触发时刻（0–23 整数小时；缺省空 = 周期调度只跑零 token 的 P15 被动聚合） */
  schedule_hours?: number[]
  /** 含 token 周期探针的持久成本授权（默认 false）：true 才允许周期调度跑 P1–P14，仍受 budget_tokens 约束 */
  cost_ack?: boolean
  /** 周期调度中排除的探针 id（缺省空 = 不排除） */
  disabled_ids?: string[]
  /** 深度探针开关名单（缺省空 = 只跑标准档） */
  deep_flags?: string[]
}

/** 元数据自进化配置（model-meta-evolution spec，见 src/gateway/probe/ctxgate.ts）。全字段有缺省，
 *  不配即按缺省工作；总闸三态（`!== false` 即开）：缺省 confirm 确认模式——读类活动自动跑、
 *  花钱动作（ctx 垫包）转待确认单；true=全自动；false=彻底关。 */
export interface EvolveConfig {
  /** 进化模式（三态，2026-11-28 船东决策缺省开+确认）：不写（缺省）= confirm 确认模式——
   *  读类活动（对账/沉淀/提案）自动跑，花钱动作（ctx 垫包）转「待确认」弹窗，用户确认才发；
   *  true = 全自动（确认模式确认过的同类动作不再弹）；false = 彻底关闭（零活动）。
   *  兼容：布尔 true/false 照旧解析。 */
  enabled?: boolean | 'confirm'
  /** 进化活动独立月预算（tokens，自然月；按账本 probe_id=ctx 条目过滤核算，与 [probe].budget_tokens 完全独立、互不挤占，默认 1 亿） */
  budget_tokens?: number
  /** ctx 探针月度次数闸（每模型；账本条目粒度=单次上游调用，降档重试逐次计次，默认 4） */
  ctx_probe_max_runs_per_model?: number
  /** ctx 探钢单次垫包硬钳（tokens）：首档垫包（≈声明值×90%）超过即不发请求、skip 留痕，默认 200000 */
  ctx_probe_max_pad_tokens?: number
}

export interface Config {
  version: number
  /** 界面语言（CLI 输出 / 报错 / 网关日志消息）：zh | en，缺省 zh；--lang 与环境变量 MODELRDOCK_LANG 可临时覆盖 */
  language?: Lang
  active_profile?: string
  providers: Record<string, ProviderConfig>
  profiles: Record<string, ProfileConfig>
  harness: Record<string, HarnessEntry>
  adapter_packs?: Record<string, AdapterPack>
  gateway?: GatewayConfig
  /** 手机简版控制台（LAN）：第二监听器，只读状态+切换；默认关。实现见 src/gateway/lan.ts */
  lan?: LanConfig
  security?: { store?: 'file' | 'keychain' }
  backup?: { keep?: number }
  update?: UpdateConfig
  import?: ImportStateConfig
  /** 文本资产同步白名单目录（家目录相对 POSIX 路径，见 src/sync/assets.ts）；每机自选属机器态，不随包同步 */
  sync_assets?: { dirs?: string[] }
  /** 探针套件（provider-probe-suite，见 src/gateway/probe/）；缺省整段不落盘，读取时按 ProbeConfig 字段缺省兜底 */
  probe?: ProbeConfig
  /** 元数据自进化（model-meta-evolution）；缺省整段不落盘 = 总闸 confirm 确认模式（读类自动跑、ctx 垫包转待确认单），显式 false 才零请求 */
  evolve?: EvolveConfig
}

/** 一键导入（存量收编）状态 */
export interface ImportStateConfig {
  /** 已忽略候选的归一化地址（「暂不导入」/导入完成后记忆）：自动弹卡不再提示；「添加服务 → 勾选导入」手动入口不受影响 */
  dismissed?: string[]
}

/** 手机简版控制台（LAN）配置 */
export interface LanConfig {
  enabled?: boolean
  /** LAN 监听端口（默认 8787，主端口顺延链 8687+10 之外避免撞车；冲突自动 +1） */
  port?: number
}

/** 自动更新（公开仓库匿名直连 + 可选 PAT + 镜像回退链，见 docs/design/design-auto-update.md §6） */
export interface UpdateConfig {
  /** 更新源仓库 owner/name（默认公开主仓库；改指私有仓库时需配 token_ref） */
  repo?: string
  /** 更新 feed 基地址（默认 GitHub API；自建源/本地 mock 可覆盖，见 docs/design/design-auto-update.md §4 三阶段） */
  api_base?: string
  /** PAT 在 secrets 中的 key_ref（setSecret 返回值；令牌本体存 secrets.json/keychain，不进 config 明文）。
   *  可选：公开仓库匿名即可更新，令牌仅私有仓库必需、或把匿名限流 60 次/时提到 5000 次/时 */
  token_ref?: string
  /** 下载镜像前缀列表（拼在 browser_download_url 前；仅资产走镜像，SHA256SUMS 永走官方 API）。
   *  空数组 = 关闭镜像只走官方直连；缺省用 DEFAULT_UPDATE_MIRRORS */
  mirror?: string[]
  /** 预取：检查发现新版本后后台静默预下载+校验适配安装包到 staging（~/.modeldock/updates/staging），
   *  一键更新就绪后跳过下载段秒级安装。缺省开启；false 显式关闭（回到「点击后才下载」） */
  prefetch?: boolean
}

export const CONFIG_VERSION = 1

/** 网关默认端口（唯一常量出处；config.gateway.port 可覆盖） */
export const DEFAULT_GATEWAY_PORT = 8687

/** JSONL 日志日文件默认保留天数（见 GatewayConfig.log_retention_days；0 = 禁用清理） */
export const DEFAULT_LOG_RETENTION_DAYS = 30

/** 自动更新默认源仓库（公开主仓库，匿名可读；见 docs/design/design-auto-update.md §6） */
export const DEFAULT_UPDATE_REPO = 'ObsidianTrine/model_dock'

/** 下载镜像回退链默认值（大陆加速；design §6 第 4 项）。官方直连是隐式末位，不在此列 */
export const DEFAULT_UPDATE_MIRRORS = ['https://gh-proxy.com/', 'https://ghfast.top/']

/** 手机简版控制台默认端口（主端口顺延链 8687+10 之外，避免撞车） */
export const DEFAULT_LAN_PORT = 8787

/** 探针全局并发闸缺省（[probe].concurrency；限 2–4，见 store 校验与 probe/engine.ts 信号量） */
export const DEFAULT_PROBE_CONCURRENCY = 2
/** 探针全局并发闸下限（design：2–4） */
export const PROBE_CONCURRENCY_MIN = 2
/** 探针全局并发闸上限（design：2–4，硬顶 4） */
export const PROBE_CONCURRENCY_MAX = 4
/** 探针月度预算缺省（[probe].budget_tokens，tokens；见 probe/ledger.ts 预算闸）。2M ≈ 2026-11
 *  实测预估月耗（213k）的 10 倍：人工用法（两段式逐次确认）等效用不完，bug/调度风暴仍在小时级
 *  刹住；旧值 50k 活跃用户月内必撞墙（预算闸硬停主动探针，健康信息静默过期）。 */
export const DEFAULT_PROBE_BUDGET_TOKENS = 2_000_000
/** 进化活动月度预算缺省（[evolve].budget_tokens，tokens；按 probe_id=ctx 过滤核算，与探针预算互不挤占；2026-11-28 船东定档 1 亿） */
export const DEFAULT_EVOLVE_BUDGET_TOKENS = 100_000_000
/** ctx 探针月度次数闸缺省（[evolve].ctx_probe_max_runs_per_model，次/模型） */
export const DEFAULT_EVOLVE_CTX_MAX_RUNS_PER_MODEL = 4
/** ctx 探钢单次垫包硬钳缺省（[evolve].ctx_probe_max_pad_tokens，tokens） */
export const DEFAULT_EVOLVE_CTX_MAX_PAD_TOKENS = 200_000

export function emptyConfig(): Config {
  return { version: CONFIG_VERSION, providers: {}, profiles: {}, harness: {} }
}
