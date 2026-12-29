import { request } from 'undici'
import zlib from 'node:zlib'
import { providerKeyRefs, resolveProviderKeys } from '../config/secrets.js'
import { matchAlias } from '../util/glob.js'
import { t } from '../util/i18n.js'
import type { Protocol, ProviderConfig } from '../config/types.js'
import { recordOutcome, pickTarget, keyInCooldown, markKeyCooldown, nextRotation, type GatewayRuntime, type OrderedCandidate, type ResolvedTarget } from './state.js'
import { isModelMeltdown, modelMeltdownGate, recordModelFallback, recordModelOutcome } from './state/routing.js'
import type { LogAttempt, LogEntry } from './state/types.js'
import { debugLog, debugOn } from './state/debuglog.js'
import { dispatcherFor } from './proxy.js'
import { acquireProviderSlot, ProviderQueueTimeoutError, providerConcurrencyLimit, queueWaitMs, type ProviderSlot } from './concurrency.js'

/** 需要模型名改写的业务端点（其余路径纯透传） */
const ROUTED_PATH_RE = /\/v1\/(messages|messages\/count_tokens|chat\/completions|completions|responses|embeddings)$/

/** Claude Code 内置模型 ID（未配置任何模型 env 时客户端就发这些名字，含新旧分层命名）。
 *  网关模式客户端配置不带模型映射、profile.aliases 又未覆盖时（常见：profile 只有
 *  default_model），原样透传上游必不认。rewriteModel 对命中此正则且未命中别名的请求名
 *  兜底改写为 profile.default_model——服务切换 / 定时切换 / 故障切换都即时跟随新目标，
 *  客户端零改动、长会话不用重启；显式别名仍然优先。仅在目标 profile 配了 default_model
 *  时才可能触发（那是「用这个服务的模型」的显式意图），无 default_model 的 profile 保持透传。 */
const CLAUDE_BUILTIN_RE = /^claude-/

/** 从客户端入站 path 推断其协议（出站据此选 Provider 对应协议端点，同协议直连）。
 *  embeddings 归 openai（OpenAI SDK 生态）；/v1/messages 与 count_tokens 是 anthropic 签名
 *  路径，显式归 anthropic——多协议 provider（protocol=openai + endpoints.anthropic）由此才可达；
 *  曾因回退 provider 自身协议，openai provider 配了 anthropic 端点也永远走不到（2026-11-01 实测）。
 *  未知路径（/v1/models、/v1/files 等非对话端点）回退 provider 自身协议原样转发，而不是硬编码
 *  anthropic 造成误导性的协议不匹配报错。 */
export function clientProtocolFromPath(path: string, fallback: Protocol = 'anthropic'): Protocol {
  const p = path.split('?')[0]
  if (/\/chat\/completions$/.test(p) || /\/completions$/.test(p) || /\/embeddings$/.test(p)) return 'openai'
  if (/\/responses$/.test(p)) return 'responses'
  if (/\/messages(\/count_tokens)?$/.test(p)) return 'anthropic'
  return fallback
}

/** 按协议取 Provider 的出站端点；默认协议(base_url 本来就是该协议)可回退，其余协议缺失则报可操作错误 */
export function upstreamEndpoint(provider: ProviderConfig, proto: Protocol): string {
  const ep = provider.endpoints?.[proto] ?? (provider.protocol === proto ? provider.base_url : undefined)
  if (!ep) {
    const e = new UpstreamError(
      400,
      t('服务商「{name}」未配置 {proto} 协议端点（客户端走的是 {proto} 协议）', 'Provider "{name}" has no {proto} endpoint configured (the client speaks the {proto} protocol)', { name: provider.name ?? '', proto }),
      t('在「编辑服务」里填入该协议的接口地址，或改用该服务商支持的协议', 'Fill in the endpoint URL for this protocol in "Edit Service", or use a protocol the provider supports')
    )
    e.candidateSkip = true // 该候选不支持客户端协议
    e.localSkip = true // 请求未出网：海况分桶旁路（skipSea）
    e.cause = 'proto_endpoint_missing'
    throw e
  }
  return ep
}

/** 出站 URL 拼接：默认把客户端路径（/v1/...）整段接到端点后。
 *  openai/responses 协议下，若端点路径以版本段（/v1、/v3、/v4…）结尾——厂商文档的
 *  base_url 常带版本，如方舟 /api/coding/v3、智谱 /api/paas/v4、Kimi /v1——则客户端
 *  路径的 /v1 前缀并入端点版本（拼 /responses 而非 /v1/responses），避免 /v1/v1 双版本。
 *  anthropic 各厂商路径约定不统一（.../anthropic + /v1/messages 是真实路由），维持整段拼接。 */
export function joinUpstreamUrl(endpoint: string, clientPath: string, proto: Protocol): string {
  const base = endpoint.replace(/\/+$/, '')
  if (proto !== 'anthropic') {
    try {
      if (/\/v\d+$/.test(new URL(base).pathname)) {
        return base + clientPath.replace(/^\/v1(?=\/|$)/, '')
      }
    } catch {
      // 端点不是合法 URL：按原样拼接，让后续请求自然报错
    }
  }
  return base + clientPath
}

function isLoopbackHost(host: string): boolean {
  if (host === 'localhost' || host === '[::1]' || host === '::1') return true
  const m = host.match(/^(\d+)\.\d+\.\d+\.\d+$/)
  return !!m && +m[1] === 127
}

function isPrivateHost(host: string): boolean {
  const m = host.match(/^(\d+)\.(\d+)\.\d+\.\d+$/)
  if (m) {
    const a = +m[1]
    const b = +m[2]
    if (a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) return true
  }
  return host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.corp')
}

/** 上游端点风险提示：公网明文 http（key 会裸奔）、本机/内网地址（确认是否有意）。
 *  只提示不拦截——内网穿透、自建网关、本机推理（ollama 等）都是合法场景，但配错地址会把真实 API key 发给错误的主机。 */
export function endpointRisks(endpoint: string): string[] {
  let u: URL
  try {
    u = new URL(endpoint)
  } catch {
    return [] // 非法 URL 由格式校验兜底（CLI requireValidBaseUrl / Web 端点 400）
  }
  const host = u.hostname.toLowerCase()
  const risks: string[] = []
  if (u.protocol === 'http:' && !isLoopbackHost(host)) {
    risks.push(t('使用明文 http：API key 会在网络上明文传输，确认该地址可信（建议 https）', 'Plaintext http: the API key is transmitted unencrypted over the network; confirm this address is trusted (https recommended)'))
  }
  if (isLoopbackHost(host) || isPrivateHost(host)) {
    risks.push(t('指向本机/内网地址：确认这是有意的（自建网关/本地推理），填错会把 API key 发给非预期主机', 'Points to a localhost/intranet address: confirm this is intended (self-hosted gateway/local inference); a wrong address would send the API key to an unexpected host'))
  }
  return risks
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

export class UpstreamError extends Error {
  status: number
  hint?: string
  /** 传输层失败分类：true = 连接层失败（请求未送达上游，可安全改发重试）；'timeout' = 请求已送达
   *  上游但等响应头超时（非流式长推理 > headers_timeout_ms 即触发）——上游可能已处理（甚至已计费）
 *  该请求，禁止自动改发重放（重复计费面），也不计入 connect 熔断（上游没挂，只是慢）；是否切换
 *  候选由 failover_status_codes 白名单显式授权。false/undefined = 已送达的应用层错误（禁止重放）。
 *  边界：ECONNRESET/EPIPE 归 transport=true（可切）但属重放边界歧义——可能已送达计费，定案为
 *  默认切换 + reset_after_send 留痕 + [gateway] failover_on_reset=false 严格不重放（见
 *  isResetLikeError 注与 docs/ops/known-issues.md 定案记录）。 */
  transport?: boolean | 'timeout'
  /** true = 候选本身不可用（key 缺失 / 协议端点缺失等配置级问题，请求未发出）：跳到下一候选而不是中止整条链 */
  candidateSkip?: boolean
  /** true = 本机配置级跳过且请求从未出网关（key 缺失/协议端点缺失/model 熔断快速失败——与
   *  candidateSkip 的区别：换 key 重试仍被 401/403 拒的 key_pool_rejected 也是 candidateSkip，
   *  但那次请求真实出过网）。海况分桶据此旁路（recordOutcome skipSea）：未出网尝试不进
   *  error_rate/风暴闸 429 率的分母（cruise1112 P2-12）。 */
  localSkip?: boolean
  /** 自动路由结果标记（down_all / failover / skip_all 等），用于日志 reason */
  routeReason?: string
  /** 网关侧错误归类短码（与 LogEntry.cause 同一枚举）：各抛出点就地打标，日志/前端据此显示可读原因，不再靠解析错误文本 */
  cause?: string
  /** attempts 逐候选记录的短码覆盖（缺省按 cause 分类）：cause 是面向客户端/日志的粗分类
   *  （如 quota），attempt note 需要更细的候选级原因时用——模型熔断快速失败（model_cooldown：
   *  该候选因 (provider, model) 熔断被跳过、无真实上游往返）是首个用例。forwardWithFailover
   *  的 classifyAttemptError 优先取它。 */
  attemptNote?: string
  /** failover 链已发生的逐候选记录（链中途抛出时经错误对象带出到日志，见 forwardWithFailover） */
  attempts?: LogAttempt[]
  /** 链上最后实际尝试候选的 providerId（forwardWithFailover 错误出口经 attachLastCandidate 填写，
   *  含未出网的本地跳过——「最后试图用谁」也是对账事实）：dataplane 错误落账 provider 列优先取它，
   *  此前固定写 profile 基准服务，failover 后与真实最后尝试对象不符；缺席回退旧口径 */
  lastProviderId?: string
  /** 链上最后实际尝试候选实际发送的模型名（别名/兜底改写后，resolveModelFinal 产物）：
   *  dataplane 错误落账 model 列优先取它；缺席回退 profile.default_model */
  lastModel?: string
  constructor(status: number, message: string, hint?: string) {
    super(message)
    this.name = 'UpstreamError'
    this.status = status
    this.hint = hint
  }
}

export interface ForwardOptions {
  method: string
  path: string
  headers: Record<string, string>
  body: Buffer
  idleTimeoutMs: number
  retries: number
  /** 响应头到达时限覆盖（缺省走 [gateway] headers_timeout_ms ?? 60s）：探针 ctx 大垫包
   *  （声明档位 × 90%，可达数十万 tokens）上游 prefill 数分钟才回头，60s 恒拦——探针侧
   *  固定放宽到与 idle 同窗（10min），转发主链路不受影响、仍走用户可调的 gateway 配置。 */
  headersTimeoutMs?: number
  /** 客户端断开信号：中止在途上游请求与 failover 候选迭代，不再为已离开的客户端白烧上游 token */
  signal?: AbortSignal
  /** 调用方对 body 本身已做过的顶层 model 浅扫描（forwardWithFailover 一次计算、候选切换与
   *  429 原地重试整链复用——改写层只造新 Buffer 从不原地改入参，body 全链不变，扫描全程有效）。
   *  undefined = 未提供（rewriteModel 自扫，行为同未提供时）；null = 已扫但拿不准（走全量解析）。
   *  必须是对同一 body Buffer 的扫描结果，否则改写字节区间错位。 */
  bodyScan?: TopModelScan | null
  /** 模型级容灾闸门吸收计数去重（forwardWithFailover 整链共享一个 Set）：一次请求内同一
   *  (provider, 原模型) 的闸门改发只计一笔。429 原地重试与同 provider 的合成候选会再次走
   *  forwardToUpstream、闸门判定随之重新命中——缺去重会把一次请求的「被吸收」记成多笔；
   *  直调方（admin 探针）不传 = 每次调用各计一笔，行为同旧。 */
  mfCounted?: Set<string>
  /** 探针专用（P2 逐 key 审计，design 方案 3）：强制用池内第 N 把 key 直发（索引 = 配置 refs
   *  的原始位置，与 resolveProviderKeys 返回的 index 同源）——跳过冷却过滤（审计对象恰包括
   *  已被打入冷却的 key）、跳过 401/403 换 key 重试（换 key 会把「这把死了」伪装成「那把活着」），
   *  且不打 markKeyCooldown（冷却标记只归转发热路径，池态必须不受探针影响）。
   *  缺省 undefined = 既有轮转路径行为逐字节不变。 */
  forceKeyIndex?: number
  /** 探针专用（design 方案 3）：跳过 mfGate 熔断感知预改写与 M3 熔断快速失败——熔断中模型
   *  按原模型直发、不调 recordModelFallback、不产生 modelAfter 改写。探测对象就是被点名的模型
   *  本身（预改写会把「探 m 的死活」偷换成「探 fb 的死活」，熔断快速失败则让探针只能看到本地
   *  402 而非上游真实状态）。缺省 undefined = 既有路径行为逐字节不变。 */
  skipModelFallbackGate?: boolean
  /** 探针专用（P1/P12 生产 transport，t4b）：豁免 401/403 的 markKeyCooldown 打标——探针
   *  探死 key 是观测行为，不得污染池态（15min 冷却会把刚探死的 key 从 P2 复审视野里过滤掉，
   *  且真实转发热路径的可用把位被探针单方面削减）。换 key 重试/透传逻辑不动（那是 forced
   *  专属语义之外的既有行为），只豁免「打标」这一个副作用。缺省 undefined = 打标照常。 */
  skipKeyCooldownMark?: boolean
}

export interface UpstreamBody {
  text(): Promise<string>
}

export interface UpstreamResult {
  status: number
  /** undici 原样透传：重复头（典型 set-cookie）的值是 string[]。折叠成 'a,b' 会破坏
   *  Set-Cookie（RFC 6265：Expires 含逗号，禁止折叠），客户端解析必错——保数组语义，
   *  由 node writeHead/setHeader 逐条写出。单值头仍是 string。 */
  headers: Record<string, string | string[]>
  body: UpstreamBody
  modelAfter?: string
  ms: number
}

function isConnectError(e: unknown): boolean {
  const err = e as { code?: string; cause?: { code?: string } }
  const code = err?.code ?? err?.cause?.code
  return (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'ENOTFOUND' ||
    code === 'ETIMEDOUT' ||
    code === 'EPIPE' ||
    code === 'UND_ERR_CONNECT_TIMEOUT'
  )
}

/** 超时类连接失败（连接挂死/被黑洞）：到达这一步前已等满整个超时窗口，原样重试只会把
 *  最坏等待翻倍才轮到 failover 下一候选（backlog B2）。拒绝类（ECONNREFUSED 等）失败是
 *  毫秒级，保留立即重试一次应对瞬时抖动。导出供单测断言分类口径。
 *  注意 ETIMEDOUT 也可能是「请求已送达、等响应超时」——但 undici 的 bodyTimeout/headersTimeout
 *  走的是另外的错误形态（UND_ERR_HEADERS_TIMEOUT / UND_ERR_BODY_TIMEOUT），不在此列，
 *  那类错误本就不重试（isConnectError 不含它们）；headers 超时另有单独分类（isHeadersTimeoutError）。 */
export function isConnectTimeoutError(e: unknown): boolean {
  const err = e as { code?: string; cause?: { code?: string } }
  const code = err?.code ?? err?.cause?.code
  return code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT'
}

/** 响应头超时分类（undici UND_ERR_HEADERS_TIMEOUT）：请求已送达、可能已计费——禁自动重放、
 *  不计 connect 熔断（三态语义见 UpstreamError.transport 注）。bodyTimeout 不归此分类
 *  （体超时在调用方读流阶段才浮出）；导出供单测断言分类口径。 */
export function isHeadersTimeoutError(e: unknown): boolean {
  const err = e as { code?: string; cause?: { code?: string } }
  const code = err?.code ?? err?.cause?.code
  return code === 'UND_ERR_HEADERS_TIMEOUT'
}

/** ECONNRESET/EPIPE 分类（连接被对端重置/写管道破裂）：与「从未送达」的连接失败（ECONNREFUSED
 *  等）不同，reset 可能发生在请求体已完整送达之后——上游可能已处理甚至已计费，据此重放=可能
 *  重复计费。业界（Envoy/Higress）无法根治此歧义，本网关定案：默认保持切换（reset 绝大多数
 *  发生在连接/请求早期），attempt note 记 reset_after_send 留痕可审计；计费敏感可用
 *  [gateway] failover_on_reset = false 严格不重放（见 docs/ops/known-issues.md 定案记录）。
 *  导出供单测断言分类口径。 */
export function isResetLikeError(e: unknown): boolean {
  const err = e as { code?: string; cause?: { code?: string } }
  const code = err?.code ?? err?.cause?.code
  return code === 'ECONNRESET' || code === 'EPIPE'
}

/** 错误出口统一挂「链上最后实际尝试候选」的 providerId 与实际发送模型：dataplane 错误落账的
 *  provider/model 列据此优先取值（此前固定写 profile 基准服务/默认模型，failover 后失真）。
 *  非 UpstreamError（裸 abort 错误等）静默跳过——落账侧自行回退 profile 基准口径。 */
function attachLastCandidate(e: unknown, providerId: string, model?: string): void {
  if (!(e instanceof UpstreamError)) return
  e.lastProviderId = providerId
  if (model !== undefined) e.lastModel = model
}

/** 组装上游请求头：剥离 hop-by-hop 与客户端凭据，按 provider 协议注入真实 key。
 *  cookie 与 x-modeldock-* 一并剥离：admin token / 会话 cookie 绝不能转发给第三方上游。
 *  accept-encoding 一并剥离（P2-5）：usage 旁路解析（usage tap）只能认明文字节，压缩成功体
 *  进 tap 时 'usage' 字面量匹配不到 / JSON.parse 失败 → 该请求 token 用量记 0，日限额护栏对
 *  这类流量失明。不向上游要压缩即恒回明文，tap 总能看到明文，错误体解压路径（readUpstreamErrorText）
 *  也只在异常上游违规压缩时才兜底。转发代价：上游→网关腿多走些字节（本机网关、响应体多为
 *  数 KB～百 KB 级 JSON/SSE，量级可忽略）；客户端→网关为 loopback，无压缩也无妨。 */
async function buildUpstreamHeaders(
  target: ResolvedTarget,
  incoming: Record<string, string>,
  key: string,
  proto: Protocol
): Promise<Record<string, string>> {
  const h: Record<string, string> = {}
  for (const [k, v] of Object.entries(incoming)) {
    const lk = k.toLowerCase()
    if (
      HOP_BY_HOP.has(lk) ||
      lk === 'host' ||
      lk === 'content-length' ||
      lk === 'accept-encoding' ||
      lk === 'authorization' ||
      lk === 'x-api-key' ||
      lk === 'cookie' ||
      lk.startsWith('x-modeldock-')
    ) {
      continue
    }
    h[k] = v
  }
  const { provider } = target
  if (proto === 'anthropic') {
    if (provider.auth_style === 'x-api-key') h['x-api-key'] = key
    else h.authorization = `Bearer ${key}`
    h['anthropic-version'] ??= '2023-06-01'
  } else {
    h.authorization = `Bearer ${key}`
  }
  return h
}

/** 顶层浅扫描的单次结果。value：顶层 model 字段值（JSON 解码语义，重复键取最后一个；
 *  无 model 键或末次出现为非字符串值时 undefined）。qStart/qEnd：value 为字符串时该值的
 *  字节区间（含两侧引号，qEnd 独占），供改写热路径做字节级原位替换；否则恒为 -1。 */
export interface TopModelScan {
  value: string | undefined
  qStart: number
  qEnd: number
}

/** 浅扫描执行计数（__test* 模块内计数器套路，同 fsx/secrets，不碰 vi.mock 跨文件雷区）：
 *  供测试断言「每请求全量体扫描次数收敛」，生产路径无读方，自增开销可忽略。 */
let scanCountForTest = 0
export function __testScanCount(): number {
  return scanCountForTest
}
export function __testResetScanCount(): void {
  scanCountForTest = 0
}

/** 从 JSON 请求体顶层对象浅扫描 "model" 字段（不解码整个文档、零大对象分配）。
 *  懒解析快路径的改写判定与日志 modelAfter 的数据源。返回值：
 *  - null：无法安全判定（非顶层对象 / 扫描器遇到不支持的结构），调用方退回完整 JSON.parse
 *  - TopModelScan：value 与模型值的字节区间（含引号），见接口注释
 *  安全性：UTF-8 多字节序列不会与 ASCII 结构字节混淆（自身同步编码），按键名逐一比较，
 *  任何含转义的键直接放弃（退回完整解析），值经 JSON.parse 单独解码保证与全量解析等价。
 *  区间追踪：qStart/qEnd 随最后一次命中的 model 字符串值更新——重复键取最后一个的语义
 *  在区间上同样成立；末次出现为非字符串值时区间作废（-1），改写回落全量路径。 */
function scanTopLevelModel(body: Buffer): TopModelScan | null {
  scanCountForTest++
  const n = body.length
  let i = 0
  const isWs = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d
  while (i < n && isWs(body[i])) i++
  if (body[i] !== 0x7b /* { */) return null
  i++
  let last: string | undefined
  let sawModel = false
  let qStart = -1 // 最后命中的 model 字符串值字节区间（含引号）；无字符串值时保持 -1
  let qEnd = -1
  for (;;) {
    while (i < n && isWs(body[i])) i++
    if (i >= n) return null
    if (body[i] === 0x7d /* } */) return sawModel ? { value: last, qStart, qEnd } : { value: undefined, qStart: -1, qEnd: -1 }
    if (body[i] !== 0x22 /* " */) return null
    // 读键名：含转义一律放弃（解码键名对比不值得为它保留扫描器复杂度）
    const keyStart = ++i
    while (i < n && body[i] !== 0x22) {
      if (body[i] === 0x5c /* \ */) return null
      i++
    }
    if (i >= n) return null
    const isModelKey = i - keyStart === 5 && body.toString('latin1', keyStart, i) === 'model'
    i++ // 跳过键名闭引号
    while (i < n && isWs(body[i])) i++
    if (body[i] !== 0x3a /* : */) return null
    i++
    while (i < n && isWs(body[i])) i++
    if (i >= n) return null
    const c = body[i]
    if (c === 0x22 /* 值是字符串 */) {
      const vStart = ++i
      while (i < n && body[i] !== 0x22) {
        if (body[i] === 0x5c) { i += 2; continue } // 转义对跳过
        i++
      }
      if (i >= n) return null
      if (isModelKey) {
        sawModel = true
        qStart = vStart - 1 // 值字节区间含两侧引号，原位替换时整段换掉
        qEnd = i + 1
        try {
          last = JSON.parse(body.toString('utf8', vStart - 1, i + 1)) as string // 含引号整体解码
        } catch {
          return null
        }
      }
      i++ // 跳过值闭引号
    } else {
      // 非字符串值（数字/字面量/嵌套结构）：按深度与字符串感知跳过；顶层 model 为非字符串
      // 时与 JSON.parse 后 typeof 检查同义 → requested = undefined
      if (isModelKey) {
        sawModel = true
        last = undefined
        qStart = -1 // 末次 model 值不是字符串：无可原位替换的引号区间，改写走全量路径
        qEnd = -1
      }
      if (c === 0x7b || c === 0x5b /* { [ */) {
        let depth = 0
        while (i < n) {
          const b = body[i]
          if (b === 0x22) {
            i++
            while (i < n && body[i] !== 0x22) {
              if (body[i] === 0x5c) i++
              i++
            }
            if (i >= n) return null
          } else if (b === 0x7b || b === 0x5b) depth++
          else if (b === 0x7d || b === 0x5d) {
            depth--
            if (depth === 0) { i++; break }
          }
          i++
        }
        if (depth !== 0) return null
      } else {
        while (i < n && !isWs(body[i]) && body[i] !== 0x2c && body[i] !== 0x7d) i++ // , }
      }
    }
    while (i < n && isWs(body[i])) i++
    if (body[i] === 0x2c /* , */) { i++; continue }
    if (body[i] === 0x7d /* } */) return sawModel ? { value: last, qStart, qEnd } : { value: undefined, qStart: -1, qEnd: -1 }
    return null
  }
}

/** 只取值的浅扫描包装（原导出，语义不变）：不需要字节区间的调用方用这个。 */
export function topLevelModel(body: Buffer): string | undefined | null {
  const scan = scanTopLevelModel(body)
  return scan === null ? null : scan.value
}

/** 纯模型名改写判定：仅输入字符串，输出最终改写目标。供「浅扫描快路径」（scan 非 null）与
 *  「全量解析路径」（scan === null）共用，避免两套判定逻辑漂移。语义与既有实现逐字段等价。 */
function resolveModelFinal(target: ResolvedTarget, wire: string | undefined): string | undefined {
  let requested = wire
  // discovery 别名剥壳：anthropic.<id> 仅当真实 ID 在服务目录里时还原——上游真有 anthropic. 开头
  // 的模型 ID 时保持原样，不误剥。wire 保留请求体原值，改写判定始终与它比较
  if (requested && /^anthropic\./i.test(requested)) {
    const stripped = requested.slice('anthropic.'.length)
    if (stripped && target.provider.models?.[stripped]) requested = stripped
  }
  const alias = requested ? matchAlias(target.profile.aliases, requested) : undefined
  // claude 内置模型名兜底（CLAUDE_BUILTIN_RE 注释）：别名未命中且服务目录里没有该 ID 时才改写为
  // 默认模型——上游真提供 claude-* 模型（中转服务）时客户端显式点名保持透传（与上方 anthropic.
  // 剥壳同规，只信服务目录）；目录未管理（缺省）时不拦，维持原兜底
  const tierFallback = alias === undefined && requested !== undefined && CLAUDE_BUILTIN_RE.test(requested) && target.provider.models?.[requested] === undefined
    ? target.profile.default_model
    : undefined
  // 候选级映射（"<provider>:<model>" 条目）优先于别名：它是为跨服务商切换显式配置的意图
  return target.modelOverride ?? alias ?? tierFallback ?? requested ?? target.profile.default_model
}

/** 确需改写时的模型注入 + 重序列化。解析失败 / 顶层非对象（含数组——typeof [] === 'object'
 *  拦不住，expando 写入会被 stringify 丢弃而 modelAfter 谎报已改写，CORRECT-09 ①）时返回 null，
 *  调用方原样透传（不进解析时已判模型，此处仅做改写所需的完整 parse，失败只能透传）。 */
function injectModel(body: Buffer, final: string): { body: Buffer; modelAfter: string } | null {
  let json: any
  try {
    json = JSON.parse(body.toString('utf8'))
  } catch {
    return null
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null
  json.model = final
  return { body: Buffer.from(JSON.stringify(json), 'utf8'), modelAfter: final }
}

/** JSON 字符串安全字符白名单（模型 ID 常见字符集）：全部 ASCII 且不含 JSON 特殊字符
 *  （引号 / 反斜杠 / 控制字符），字节拼接注入无需任何转义，与 stringify 的结果语义一致。
 *  刻意收窄为白名单而非「排除法」：`/` 与 `:` 覆盖 glm-4.6:deepseek 式复合命名与路径风格
 *  ID；白名单外的名字（unicode / 引号 / 空格等）一律回落全量 parse/stringify——结果正确
 *  只是慢，宁慢勿错。 */
const SAFE_MODEL_NAME_RE = /^[A-Za-z0-9._:@\/+-]+$/

/** 字节级原位替换顶层 model 值：[qStart, qEnd) 是浅扫描产出的旧值字节区间（含两侧引号），
 *  三段拼接「前缀原样 + 带引号新值 + 后缀原样」。除 model 值外其余字节原样保留（空白 /
 *  键序 / 重复键 / 转义序列都不动），不做全量 parse/stringify——大上下文体（数百 KB ~ MB 级）
 *  下那是 5~15ms 的纯 CPU 同步开销，Node 单线程下会串行化同实例所有并发 SSE 流。
 *  三段拼接天然处理新旧值不等长（新体长度即三段之和）；下游 content-length 无需关心：客户端
 *  头在 buildUpstreamHeaders 已剥离，undici 按新 Buffer 长度自动补。
 *  调用方保证：qStart ≥ 0（旧值是字符串）且 final 通过 SAFE_MODEL_NAME_RE（无需转义）。 */
function spliceModelValue(body: Buffer, qStart: number, qEnd: number, final: string): Buffer {
  return Buffer.concat([
    body.subarray(0, qStart),
    Buffer.from('"' + final + '"', 'utf8'),
    body.subarray(qEnd),
  ])
}

/** 请求体中的模型重写：aliases 精确/通配 → default_model 兜底；未命中透传。
 *  mfGate（可选，模型级容灾 M1）：resolveModelFinal 算出 final 后、注入判定前咨询——返回备用
 *  模型名则替换 final 再改写（熔断感知预改写，闸门见 forwardToUpstream）；返回 undefined 保持
 *  final。仅 ROUTED_PATH_RE 改写路径会被咨询（非对话端点在函数头已原样返回）。
 *  三层路径（改写判定的全部输入就是模型名字符串，无需完整文档）：
 *  ① 不需改写（final === wire）：返回入参同一个 Buffer 引用（body === body），零解析零分配。
 *  ② 确需改写且浅扫描已锁定顶层 model 字符串值的字节区间（qStart ≥ 0）、新名仅含 JSON 安全
 *     字符（SAFE_MODEL_NAME_RE，无需转义）：字节级三段拼接原位替换（spliceModelValue），
 *     其余字节原样保留——大上下文体下免掉全量 JSON.parse + stringify 的纯 CPU 同步开销
 *     （数百 KB ~ MB 级 5~15ms），不再阻塞事件循环串行化同实例并发 SSE 流。
 *  ③ 其余回落全量解析路径（injectModel），行为与原实现逐字节等价：扫描器拿不准（含转义键 /
 *     非顶层对象 / 非 JSON）、顶层 model 值非字符串（需整字段替换或新增注入）、新名需转义。 */
export function rewriteModel(
  target: ResolvedTarget,
  body: Buffer,
  path: string,
  prescan?: TopModelScan | null,
  mfGate?: (final: string) => string | undefined
): { body: Buffer; modelAfter?: string } {
  if (body.length === 0 || !ROUTED_PATH_RE.test(path.split('?')[0])) return { body }
  const gated = (final: string | undefined): string | undefined =>
    final !== undefined && mfGate ? (mfGate(final) ?? final) : final
  // prescan：调用方对同一 body 已有的浅扫描结果直接复用（failover 链整链共享一次全量体扫描，
  // 见 ForwardOptions.bodyScan）；undefined = 未提供照旧自扫，null = 已扫但拿不准 → 直接走全量
  // 解析路径。扫描是纯函数，同 Buffer 同结果，复用与自扫逐字节等价。
  const scan = prescan === undefined ? scanTopLevelModel(body) : prescan
  if (scan !== null) {
    // 快路径：全部改写判定只用顶层 model 值字符串完成，不再全量 parse
    const final = gated(resolveModelFinal(target, scan.value))
    let modelAfter = scan.value
    if (final !== undefined && final !== scan.value) {
      if (scan.qStart >= 0 && SAFE_MODEL_NAME_RE.test(final)) {
        return { body: spliceModelValue(body, scan.qStart, scan.qEnd, final), modelAfter: final }
      }
      return injectModel(body, final) ?? { body }
    }
    if (final !== undefined) modelAfter = final
    return { body, modelAfter }
  }
  // scan === null：退回全量解析路径（行为与原实现逐字节等价）
  let json: any
  try {
    json = JSON.parse(body.toString('utf8'))
  } catch {
    return { body }
  }
  if (!json || typeof json !== 'object') return { body }
  const wire = typeof json.model === 'string' ? json.model : undefined
  const final = gated(resolveModelFinal(target, wire))
  let modelAfter = wire
  if (final !== undefined && final !== wire) return injectModel(body, final) ?? { body }
  if (final !== undefined) modelAfter = final
  return { body, modelAfter }
}

export async function forwardToUpstream(
  rt: GatewayRuntime,
  target: ResolvedTarget,
  opts: ForwardOptions
): Promise<UpstreamResult> {
  const { provider } = target
  const providerId = target.profile.provider
  // ---- key 池解析（P0① 多 key 池）：keys 缺省回落 [key_ref]（向后兼容，单 key 行为不变）。
  // 逐 ref 复用既有 scheme 解析（file/keychain/env/plain）；单个 ref 解析失败/缺失只跳过该 key、
  // 不致命，也**不标记失效**（读不到 ≠ 无效——失效冷却只由上游 401/403 触发，见 state/keypool.ts）
  const pool = await resolveProviderKeys(providerKeyRefs(provider))
  if (pool.length === 0) {
    // 池内 0 把可用 key（全部读取失败或未配置）：与单 key 时代「key 读取失败/不可用」同规——
    // 包成 503+hint 的 candidateSkip（非 UpstreamError 会被 errorReply 落成 500「内部错误」），
    // 把机会让给链上其余候选，不中止整条 failover 链
    const e = new UpstreamError(
      503,
      t('provider「{profile}→{name}」没有可用的 key（key 池 {n} 个引用全部不可读或未配置）', 'Provider "{profile}→{name}" has no usable key (all {n} references in the key pool are unreadable or unset)', { profile: target.profileName, name: provider.name ?? providerId, n: String(providerKeyRefs(provider).length) }),
      t('检查系统钥匙环是否已解锁（解锁后重试）；或 modeldock provider set-key {id} 重新设置 key', 'Check that the system keyring is unlocked and retry; or run modeldock provider set-key {id} to set the key again', { id: providerId })
    )
    e.candidateSkip = true
    e.localSkip = true // 请求未出网：海况分桶旁路（skipSea）
    e.cause = 'key_pool_empty'
    throw e
  }
  // 探针逐 key 直发（ForwardOptions.forceKeyIndex）：锁定池内指定把位。越界（含该 ref 恰好
  // 解析失败被跳过）= 池在探针计划后已变更（keys 被编辑/钥匙环上锁），抛可操作错误让探针方
  // 重新展开目标，绝不落到错误的把位上
  const forced = opts.forceKeyIndex !== undefined
    ? pool.find((k) => k.index === opts.forceKeyIndex)
    : undefined
  if (opts.forceKeyIndex !== undefined && !forced) {
    throw new Error(
      t('探针指定的 key 索引 {index} 不在「{name}」当前 key 池内（解析成功 {n} 把）：池配置已变更，请重新发起探针', 'Probe key index {index} is not in the current key pool of "{name}" ({n} resolvable): the pool config changed; rerun the probe', { index: String(opts.forceKeyIndex), name: provider.name ?? providerId, n: String(pool.length) })
    )
  }
  // key 级健康过滤（P1⑥）：处于失效冷却期（上游 401/403 标记）的 key 直接跳过；全部在冷却
  // → 本候选本轮不可用，candidateSkip 换 provider 候选。冷却 15min 后自动解封重试（key 被
  // 人工修复/上游侧恢复时无须重启网关）；配置热加载会清零冷却，换 key 立即恢复。
  // 探针锁定把位（forced）时跳过该过滤：审计对象恰包括已打入冷却的 key，探测它是否仍被上游拒绝
  const now = Date.now()
  const healthy = forced ? [forced] : pool.filter((k) => !keyInCooldown(rt, providerId, k.index, now))
  if (healthy.length === 0) {
    const e = new UpstreamError(
      503,
      t('provider「{profile}→{name}」的全部 key（{n} 把）都因上游 401/403 失效，冷却中', 'All {n} keys of provider "{profile}→{name}" were rejected by the upstream (HTTP 401/403) and are cooling down', { profile: target.profileName, name: provider.name ?? providerId, n: String(pool.length) }),
      t('冷却 15 分钟后自动重试；已换新 key 可在 config.toml 保存 keys（热加载立即恢复），或 modeldock provider set-key {id} 更新', 'Cooldown ends in 15 minutes and retries automatically; after replacing a key, save the keys array in config.toml (hot-reload restores it immediately) or run modeldock provider set-key {id}', { id: providerId })
    )
    e.candidateSkip = true
    e.localSkip = true // 请求未出网：海况分桶旁路（skipSea）
    e.cause = 'key_cooldown'
    throw e
  }

  // 模型级容灾（M1）熔断感知预改写：主模型已熔断（60s 窗 3 次 quota → 熔断 15min）时直接换
  // model_fallback 备用模型发送，跳过注定 402 的上游往返（LiteLLM cooldown 语义）；15min TTL
  // 过期后不全体回摆——主模型角色经 modelMeltdownGate 半开探针：每 60s 放行一个真实请求试回
  // 主模型（闸内登记），其余继续改写；探针成功 ok 记账全量恢复，失败立即重熔断（半开语义见
  // routing.ts）。备用模型自身也在熔断期则不动——让它照常撞一次上游并按既有语义切换/回传，
  // 不静默吞掉。仅 provider 配了 model_fallback 才构造闸门（未配置零开销）；非对话端点
  // rewriteModel 函数头原样返回，闸门自然不被咨询。
  // 闸门此处只标记命中（mfHit）不计数：吸收计数在下方「确认发出」点落账——闸门命中后仍可能
  // 因端点缺失 candidateSkip（请求根本没发出，改发未发生），且 429 原地重试会再次进入本函数
  // 重新命中闸门（去重见 ForwardOptions.mfCounted）。
  const mfMap = provider.model_fallback
  let mfHit: string | undefined
  // skipModelFallbackGate（探针路径）：闸门整体不构造——mfGate 为 undefined 时 rewriteModel 的
  // 预改写判定短路，熔断中模型按原模型直发（mfHit 恒 undefined，下方 recordModelFallback 自然不计；
  // 探针套件路径也不经 modelMeltdownGate，不消耗半开探针窗口）
  const mfGate = !opts.skipModelFallbackGate && mfMap && isNonEmptyRecord(mfMap)
    ? (final: string): string | undefined => {
        const fb = mfMap[final]
        if (!fb || fb === final) return undefined // 无映射 / 自映射：不动
        const gate = modelMeltdownGate(rt, providerId, final) // 主模型角色三态闸（'probe' 时闸内已登记探针）
        if (gate !== 'melting' && gate !== 'probe-wait') return undefined // 未熔断 / 半开探针放行：不改写
        if (isModelMeltdown(rt, providerId, fb)) return undefined // 备用也在熔断：不去撞
        mfHit = final
        return fb
      }
    : undefined
  const rewritten = rewriteModel(target, opts.body, opts.path, opts.bodyScan, mfGate)
  // 模型级容灾（M3）熔断快速失败：final 模型仍在熔断期且无 model_fallback 映射（预改写帮不上）
  // 时，跳过注定 402 的上游往返——熔断语义就是「假设 15min 内死」，与 provider 级熔断经
  // pickTarget eligible() 跳过同语义（LiteLLM cooldown 同款）。有映射的熔断模型已被上方闸门
  // 预改写直落备用模型（modelAfter = 备用模型，未熔断），不会进到此分支；provider 未配映射时
  // 熔断判定恒 none（recordModelOutcome 只对配映射 provider 记账），显式判「无映射 /
  // 自映射」（下方 mfTo）是双保险。主模型角色走三态闸：TTL 过期后的半开期每 60s 放行一个
  // 真实请求探回主模型（闸内登记），窗口内其余请求继续快速失败。candidateSkip 跳链上下一候选
  // （同 key_cooldown 语义，链上别家可能伺服同一模型，不中止整条链）；attempt 记
  // note=model_cooldown（该候选无真实上游往返，经 attemptNote 覆盖——cause 保持 quota 供
  // 日志/前端按额度类展示）。
  const finalModel = rewritten.modelAfter
  // 自映射（手编 config.toml 绕过保存期校验，上方闸门已按 fb===final 不动）等同无映射：
  // 若仍算「有映射」，熔断模型的快速失败被架空——每请求照常撞注定 402 的上游
  const mfTo = finalModel !== undefined ? mfMap?.[finalModel] : undefined
  // skipModelFallbackGate（探针路径）同步绕过快速失败：探测熔断中的模型要拿到上游真实状态，
  // 而不是本地 402 快速失败的回声（也不消耗半开探针窗口）
  if (!opts.skipModelFallbackGate && finalModel !== undefined && (!mfTo || mfTo === finalModel)) {
    const gate = modelMeltdownGate(rt, providerId, finalModel) // 'probe' 时闸内已登记探针
    if (gate === 'melting' || gate === 'probe-wait') {
      const e = new UpstreamError(
        402,
        t('模型「{model}」在服务「{name}」处于额度熔断期（连续额度耗尽，冷却约 15 分钟），本次请求未发送上游', 'Model "{model}" on provider "{name}" is in quota meltdown (repeated quota exhaustion; ~15 min cooldown); this request was not sent upstream', { model: finalModel, name: provider.name ?? providerId }),
        t('冷却结束后自动恢复试回；或在「编辑服务」里为该模型配置 model_fallback 备用模型（熔断期间自动改发）', 'It retries the original model automatically after the cooldown; or configure a model_fallback mapping for it in "Edit Service" (traffic is auto-switched during meltdown)')
      )
      e.candidateSkip = true
      e.localSkip = true // 请求未出网（快速失败）：海况分桶旁路（skipSea）
      e.cause = 'quota'
      e.attemptNote = 'model_cooldown'
      throw e
    }
    // 'probe'：半开探针放行出网（成败由 recordModelOutcome 半开分支收口）；'none'：照旧不拦
  }
  const proto = clientProtocolFromPath(opts.path, provider.protocol)
  const url = joinUpstreamUrl(upstreamEndpoint(provider, proto), opts.path, proto)
  const dispatcher = dispatcherFor(rt, provider)
  // 闸门吸收计数落账点（「确认发出」）：端点解析已通过，此后的失败都是真实发送尝试——改发
  // 决策至此成立（fallback/absorbed 双计口径见 recordModelFallback 注）。同请求内同
  // (provider, 原模型) 只计一笔：mfCounted 由 forwardWithFailover 整链共享，429 原地重试与
  // 同 provider 合成候选重复命中闸门时不再叠加（直调方不传 Set = 每次调用各计一笔）。
  // modelAfter 缺省 = 改写判定命中但注入失败（体可浅扫却全量解析失败的边缘体，见 rewriteModel
  // 快路径 injectModel 回落）——改发并未发生、原模型照发上游，不得计「吸收」（2026-11-13 二轮审查）。
  if (mfHit !== undefined && rewritten.modelAfter !== undefined && !opts.mfCounted?.has(`${providerId}\u0000${mfHit}`)) {
    opts.mfCounted?.add(`${providerId}\u0000${mfHit}`)
    recordModelFallback(rt, providerId, mfHit, true)
  }

  // 用指定 key 发一轮：headers 含 key，换 key 必须重建。连接错误的立即重试循环原样保留
  //（transport 失败与 key 无关，不在 key 间轮转），只按 key 维度包了一层
  const sendWithKey = async (key: string): Promise<UpstreamResult> => {
    const headers = await buildUpstreamHeaders(target, opts.headers, key, proto)
    for (let attempt = 0; ; attempt++) {
      const t0 = Date.now()
      try {
        const up = await request(url, {
          method: opts.method as any,
          headers,
          body: rewritten.body.length > 0 ? rewritten.body : undefined,
          dispatcher,
          signal: opts.signal,
          // 响应头到达时限：非流式长推理的上游可能数分钟才回头，可用 gateway.headers_timeout_ms
          // 放宽；调用方可显式传 headersTimeoutMs 覆盖（ctx 探针大垫包固定 10min，见 makeRelayProbeTransport）
          headersTimeout: opts.headersTimeoutMs ?? rt.config.gateway?.headers_timeout_ms ?? 60_000,
          bodyTimeout: opts.idleTimeoutMs,
        })
        return {
          status: up.statusCode,
          // 保数组语义原样透传（折叠为 'a,b' 对 set-cookie 是有损转换，见 UpstreamResult 注释）
          headers: up.headers as Record<string, string | string[]>,
          body: up.body as unknown as UpstreamBody,
          modelAfter: rewritten.modelAfter,
          ms: Date.now() - t0,
        }
      } catch (e) {
        // 客户端已断开：中止错误原样上抛（不包 502、不重试——上游连接由 undici 对 signal 的响应就地释放）
        if (opts.signal?.aborted) throw e
        // reset 类（ECONNRESET/EPIPE）细分留痕：可能发生在请求体已送达之后——上游可能已处理甚至
        // 已计费（isResetLikeError 注）。attemptNote 随错误带出，链循环 classifyAttemptError 据此
        // 记 reset_after_send（区别于 connect_failed），[gateway] failover_on_reset=false 严格模式
        // 据此识别「不再重放」的边界
        const resetLike = isResetLikeError(e)
        const resetNoRetry = resetLike && rt.config.gateway?.failover_on_reset === false
        // B2：拒绝类连接错误保留立即重试；超时类（已等满超时窗口）不再重试，直接抛出走 failover（最坏等待 2×→1×）；
        // reset 类在严格模式下同样不原地重发——「严格不重放」必须覆盖同候选立即重试才成立（其它传输错误照常）
        if (attempt < opts.retries && isConnectError(e) && !isConnectTimeoutError(e) && !resetNoRetry) continue
        // 响应头超时单独分类（transport='timeout'）：请求已送达、可能已计费——禁重放、不计 connect 熔断（三态见 UpstreamError.transport 注）
        const headersTimeout = isHeadersTimeoutError(e)
        // 连接超时类已等满整个窗口（error-hints-audit ③）：排查口径与拒绝类分开——「连不上」查网络，「连上无响应」查上游过慢/挂死
        const timeoutLike = isConnectTimeoutError(e)
        const errNew = new UpstreamError(
          502,
          headersTimeout
            ? t('上游响应头超时：{url}（请求已送达上游，等待响应头超时——非流式长推理常见）', 'Upstream response headers timed out: {url} (the request was delivered; waiting for response headers timed out — common with non-streaming long inference)', { url })
            : timeoutLike
              ? t('上游连接超时：{url}（已等满超时窗口仍无响应）', 'Upstream connection timed out: {url} (no response after the full timeout window)', { url })
              : t('上游连接失败：{msg}（{url}）', 'Upstream connection failed: {msg} ({url})', { msg: (e as Error).message, url }),
          headersTimeout
            ? t('上游还在处理但响应慢：非流式长推理可调大 [gateway] headers_timeout_ms（modeldock config edit）；已送达的请求网关不自动重放，避免重复计费', 'The upstream is still processing but slow: raise [gateway] headers_timeout_ms for non-streaming long inference (modeldock config edit); delivered requests are never auto-replayed to avoid double billing')
            : timeoutLike
              ? t('上游过慢或代理黑洞：modeldock test 验证；慢上游可在 modeldock config edit 调大 [gateway] 超时与 retries', 'The upstream is slow or the proxy swallows traffic: verify with modeldock test; for slow upstreams raise the [gateway] timeouts and retries in modeldock config edit')
              : t('检查网络/代理（modeldock config edit 里 provider.proxy），或 modeldock test 直接验证', 'Check network/proxy (provider.proxy in modeldock config edit), or verify directly with modeldock test')
        )
        errNew.transport = headersTimeout ? 'timeout' : true
        // reset 与 headers/连接超时错误码互斥，走到这里必是 transport=true 档（与下方硬包一致）
        if (resetLike && !headersTimeout && !timeoutLike) errNew.attemptNote = 'reset_after_send'
        throw errNew
      }
    }
  }

  // round-robin 起始 key：并发 worker 的请求被均摊到池内各把（单 key 池恒取唯一一把，
  // 行为与既有单 key 完全一致），不再全体挤同一把 key 撞 429。healthy 非空已在上游保证
  //（length===0 已 candidateSkip 短路），轮转必有所得
  const first = nextRotation(rt, providerId, healthy)!
  let up = await sendWithKey(first.key)
  // 401/403 的 key 级失效处理只认模型 API 端点（ROUTED_PATH_RE，与模型改写同口径）：非对话
  // 端点的 401 可能是路径级权限/资源问题（不代表 key 失效），据此把 key 冷却 15 分钟会误伤——
  // 那类响应维持既有透传行为（客户端看得到上游错误体），不标记、不重试。
  // 探针锁定把位（forced）时整段跳过：既不打 markKeyCooldown（池态零扰动），也不换 key 重试
  //（换 key 会让 P2 把「这把 401」误读成下一把的响应），401/403 原样返回由探针归档 verdict。
  // P1/P12 生产 transport（skipKeyCooldownMark）只豁免打标：换 key 重试/透传照走既有路径，
  // 冷却标记是池态写入，探死 key 的观测行为不得削减真实转发的可用把位
  const routedApi = ROUTED_PATH_RE.test(opts.path.split('?')[0])
  if (!forced && routedApi && (up.status === 401 || up.status === 403)) {
    // 上游 401/403 = 鉴权层明确拒绝该 key，请求未进入业务处理（未产出内容、未计费）——
    // 该 key 打入冷却；换池内下一把 healthy key 重试一次是安全的，与「transport 未送达才重放」
    // 边界一致且更早：鉴权拒绝发生在请求体被消费之前，不存在重复处理/重复计费
    if (!opts.skipKeyCooldownMark) markKeyCooldown(rt, providerId, first.index)
    const rest = healthy.filter((k) => k.index !== first.index)
    if (rest.length > 0) {
      // 排空首个 401 响应体释放连接再改发（与 failover 切换前排空同语义）；有界读（P2-6），
      // 排空只为释放连接，读满上限即断流不整体进堆
      try { await readBodyBounded(up.body, UPSTREAM_ERROR_BODY_MAX_BYTES) } catch { /* 排空失败不影响换 key 重试 */ }
      const second = nextRotation(rt, providerId, rest)!
      up = await sendWithKey(second.key)
      if (up.status === 401 || up.status === 403) {
        // 换 key 仍被拒：本轮可用 key 全部失效（已逐把标记冷却）——candidateSkip 进入 failover
        // 链换下一个 provider 候选。仅多 key 池（≥2 把可用）会走到这里；单 key 池没有「换 key
        // 重试」，401 保持既有透传行为（客户端看得到上游错误体），失效跳过从下一次请求生效
        //（本次已标记冷却 → 下次 healthy 为空 → candidateSkip）
        if (!opts.skipKeyCooldownMark) markKeyCooldown(rt, providerId, second.index)
        try { await readBodyBounded(up.body, UPSTREAM_ERROR_BODY_MAX_BYTES) } catch { /* 排空释放连接；失败不影响抛错换候选 */ }
        const e = new UpstreamError(
          503,
          t('provider「{profile}→{name}」的 key 池被上游整体拒绝（HTTP 401/403，换 key 重试后仍失败，共 {n} 把）', 'The key pool of provider "{profile}→{name}" was rejected by the upstream (HTTP 401/403; still rejected after retrying with another key, {n} keys in total)', { profile: target.profileName, name: provider.name ?? providerId, n: String(pool.length) }),
          t('key 已自动冷却并切换备用服务；更换 key 后热加载立即恢复：modeldock provider set-key {id}', 'Keys were cooled down automatically and traffic moved to the fallback; replacing a key restores it immediately via hot-reload: modeldock provider set-key {id}', { id: providerId })
        )
        e.candidateSkip = true
        e.cause = 'key_pool_rejected'
        throw e
      }
    }
  }
  return up
}

/** 模型不匹配类错误特征：上游 400 体里点名模型不存在 / 不支持 / 无效（正反两种语序都算：
 *  「model ... not supported」与「invalid model name」）。中文原文错误同样覆盖。
 *  （真实案例 2026-10：claude-direct 只认 Claude 系模型，glm-5.3-flash 被 400 拒绝，客户端只看到原始英文报错）
 *  unsupportedmodel 一词（2026-11-16 夜航）：火山方舟 coding-plan 对不支持模型回 404 体
 *  {"code":"UnsupportedModel","message":"The requested model does not support the coding plan feature."}
 *  ——message 语序（does not support）不落既有分支，靠结构化 code 命中；404-model 判活切候选
 *  （forwardWithFailover carve-out）与 400 hint 共用本正则。 */
export const MODEL_MISSING_RE =
  /model.*(?:does not exist|is not supported|not available|not found|invalid)|(?:invalid|unsupported|unknown|no such)\s+model|unsupportedmodel|模型.*(?:不存在|不支持|无效|不可用)/i

/** 上游 4xx/5xx → 附带可执行修复建议 */
export function translateUpstreamError(
  status: number,
  bodyText: string,
  ctx: { providerId: string; model?: string }
): string {
  let parsed: any = null
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    /* 非 JSON 错误体 */
  }
  let hint: string
  if (status === 401 || status === 403) {
    hint = t('上游认证失败（HTTP {status}）：key 可能失效或无权限。执行 modeldock provider set-key {id} 更新', 'Upstream authentication failed (HTTP {status}): the key may be invalid or lack permission. Run modeldock provider set-key {id} to update it', { status, id: ctx.providerId })
  } else if (status === 404 && /model/i.test(bodyText)) {
    hint = t('模型不存在：{model}。执行 modeldock model refresh {id} 拉取可用模型，或 modeldock profile use 切换 profile', 'Model not found: {model}. Run modeldock model refresh {id} to fetch available models, or switch profile with modeldock profile use', { model: ctx.model ?? '?', id: ctx.providerId })
  } else if (status === 400 && /(context|max.?imum|too long|length limit)/i.test(bodyText)) {
    hint = t('疑似超出模型上下文限制（model={model}）。查看限额：modeldock model list {id}', 'Likely over the model context limit (model={model}). Check limits: modeldock model list {id}', { model: ctx.model ?? '?', id: ctx.providerId })
  } else if (status === 402) {
    hint = t('上游额度不足（HTTP 402）：余额/套餐额度已耗尽。等待额度重置、更换 key，或在服务上手动挂起；有备用服务时网关会自动切换', 'Upstream out of quota (HTTP 402): balance/plan quota exhausted. Wait for reset, replace the key, or suspend the service; the gateway fails over automatically when a fallback exists')
  } else if (status === 429) {
    hint = t('上游限流或额度不足：稍后重试，或切换 profile（modeldock profile use）', 'Upstream rate-limited or out of quota: retry later, or switch profile (modeldock profile use)')
  } else if (status === 400 && MODEL_MISSING_RE.test(bodyText)) {
    hint = t('模型不匹配或不存在：{model}。检查模型名称拼写，或执行 modeldock model refresh {id} 拉取可用模型', 'Model mismatch or not found: {model}. Check the model name spelling, or run modeldock model refresh {id} to fetch available models', { model: ctx.model ?? '?', id: ctx.providerId })
  } else {
    hint = t('上游返回 HTTP {status}；网络/凭据问题可执行 modeldock test 排查', 'Upstream returned HTTP {status}; for network/credential issues run modeldock test to diagnose', { status })
  }
  const modeldock = { hint, provider: ctx.providerId, model: ctx.model }
  if (parsed && typeof parsed === 'object') {
    return JSON.stringify({ ...parsed, modeldock })
  }
  return JSON.stringify({
    error: { type: 'upstream_error', message: bodyText.slice(0, 500) },
    modeldock,
  })
}

/** 响应头过滤：hop-by-hop 与 content-length 交给 node 重新计算（值原样透传，数组语义保留）。
 *  每头只小写化一次（热路径零分配优化：双次 toLowerCase 的小字符串分配收敛为单次，语义不变） */
export function filterResponseHeaders(headers: Record<string, string | string[]>): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase()
    if (HOP_BY_HOP.has(lk) || lk === 'content-length') continue
    out[k] = v
  }
  return out
}

/** zstd 解压器（zlib.zstdDecompressSync，Node ≥22.15 提供）。运行时探测而非比对版本号：
 *  22.15+ / 23.x / 24.x 都应有该 API，按版本字符串判断会在 22.16 或 24 上误关。
 *  缺失（旧运行时）时保持 null，错误体回落按 utf8 直读，不抛错、不影响 gzip/deflate/br。 */
type ZstdDecoder = (buf: Buffer, opts?: { maxOutputLength?: number }) => Buffer
const zstdDecoder: ZstdDecoder | null =
  typeof zlib.zstdDecompressSync === 'function' ? zlib.zstdDecompressSync : null

/** 上游体读取上限（P2-6）：错误体只用于日志/诊断/错误翻译（translateUpstreamError 只取
 *  前 500 字符等），探测体只取 usage/错误 message，1MB 足够任何真实 JSON。异常/恶意上游对
 *  4xx 回超大（或无限流式）body 时不再整体进堆——入站 readBody 有 16MB 上限，出站此前无界，
 *  是网关单实例无请求级内存护栏下的堆膨胀点；超限截断保留头部（错误详情在前部，截尾不损
 *  诊断价值）。server.ts 探针（modeldock test 后端）同口径复用（cruise1112 P2-6 收尾）。 */
export const UPSTREAM_ERROR_BODY_MAX_BYTES = 1024 * 1024

/** sync 解压输出上限（P-03）：1MB 压缩体经高压缩比（gzip/br/zstd 对零字节可达千倍）可解出
 *  数百 MB，同步解压会撑爆堆并卡住事件循环。2MB 足够任何真实错误 JSON；超限时各解压器抛
 *  ERR_BUFFER_TOO_LARGE，走既有 catch 回落原始压缩字节（截断保留头部，仍可诊断）。 */
export const UPSTREAM_ERROR_DECOMPRESS_MAX_BYTES = 2 * 1024 * 1024
const DECOMPRESS_LIMITS = { maxOutputLength: UPSTREAM_ERROR_DECOMPRESS_MAX_BYTES } as const

/** 有界读上游体（字节上限截断保留头部）：undici BodyReadable 本体是 Readable，优先逐块累计、
 *  达上限即停（for-await break 走 Readable.return() → 流就地销毁、连接关闭不复用——错误路径
 *  换候选/回包本就不依赖连接复用）。无流形态时优先 arrayBuffer（字节精确，压缩体解压必需；
 *  text() 会按 utf8 解码把二进制体读坏，只作两者皆缺的最后回落）。读取失败不向上抛（错误体
 *  拿不到就按空串处理），返回已收到的部分。 */
export async function readBodyBounded(body: UpstreamBody & { arrayBuffer?(): Promise<ArrayBuffer> }, maxBytes: number): Promise<Buffer> {
  const it = (body as unknown as AsyncIterable<unknown>)[Symbol.asyncIterator]
  if (typeof it === 'function') {
    const chunks: Buffer[] = []
    let total = 0
    try {
      for await (const chunk of body as unknown as AsyncIterable<unknown>) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
        total += b.length
        chunks.push(b)
        if (total >= maxBytes) break
      }
    } catch {
      /* 流中途断掉：保留已读部分 */
    }
    return Buffer.concat(chunks)
  }
  try {
    if (typeof body.arrayBuffer === 'function') return sliceToMax(Buffer.from(await body.arrayBuffer()), maxBytes)
    return sliceToMax(Buffer.from(await body.text(), 'utf8'), maxBytes)
  } catch {
    return Buffer.alloc(0)
  }
}

/** 非流回落同样按上限截断（流分支在读取中截断，回落分支此前忽略 maxBytes） */
function sliceToMax(buf: Buffer, maxBytes: number): Buffer {
  return buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf
}

/** 读上游错误体为文本：按 content-encoding 解压后再解码，读取有 1MB 上限（见
 *  UPSTREAM_ERROR_BODY_MAX_BYTES）。
 *  undici request 不自动解压，压缩错误体（如火山方舟的 gzip 400 体）直读是一段乱码，
 *  客户端只会看到不可诊断的 upstream_error，错误分类（额度特征识别）也随之失效。
 *  解压失败 / 无压缩头回落原始字节按 utf8 解码，不向上抛。
 *  zstd（上游新出现的压缩算法）同样按此规则处理。 */
export async function readUpstreamErrorText(
  headers: Record<string, string | string[]>,
  body: UpstreamBody & { arrayBuffer?(): Promise<ArrayBuffer> }
): Promise<string> {
  const buf = await readBodyBounded(body, UPSTREAM_ERROR_BODY_MAX_BYTES)
  const rawEnc = headers['content-encoding'] ?? headers['Content-Encoding'] ?? ''
  const enc = (Array.isArray(rawEnc) ? rawEnc.join(',') : String(rawEnc)).toLowerCase().trim()
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf, DECOMPRESS_LIMITS).toString('utf8')
    if (enc === 'deflate') {
      // deflate 有 zlib 包头与裸流两种形态，上层无法区分，逐个尝试
      try { return zlib.inflateSync(buf, DECOMPRESS_LIMITS).toString('utf8') } catch (e) {
        // 超限不是形态不匹配，换 inflateRaw 只会再撞一次上限（还白耗 CPU）
        if ((e as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw e
        return zlib.inflateRawSync(buf, DECOMPRESS_LIMITS).toString('utf8')
      }
    }
    if (enc === 'br') return zlib.brotliDecompressSync(buf, DECOMPRESS_LIMITS).toString('utf8')
    if (enc === 'zstd' && zstdDecoder) return zstdDecoder(buf, DECOMPRESS_LIMITS).toString('utf8')
  } catch {
    /* 回落原文 */
  }
  return buf.toString('utf8')
}

export interface FailoverResult extends UpstreamResult {
  usedProviderId: string
  /** 改发/重放事件标记（failover_to:<id>、replayed_from:<id>）；主选直连成功不设——日志过滤与 Web 展示依赖「非空即事件」约定 */
  reason?: string
  /** 最终候选的错误归类短码（仅失败时非空：quota / upstream_4xx / upstream_5xx 等），供日志 cause 列 */
  cause?: string
  /** failover 链逐候选记录：链长>1 或最终失败才有（直连成功不写，日志保持精简） */
  attempts?: LogAttempt[]
  /** 并发闸槽位释放句柄（该候选配了 max_concurrency 时非空）：响应结束（错误回包发出 / 流式读完）后必须调用，
   *  流式响应要等客户端收完才释放。转发失败路径由 forwardWithFailover 内部就地释放，不经此字段 */
  release?: () => void
}

function isTransportFailure(e: unknown): boolean {
  return e instanceof UpstreamError && e.transport === true
}

/** 额度特征词（message 字段/非 JSON 全文扫描用）：402，或 429 且特征命中。
 *  中文特征（额度/配额/余额/欠费）必须保留：国内上游 429 额度体常为中文，只认英文会漏判、
 *  致使该切换的不切（2026-11-01 T28 存疑项坐实转正）。此类请求上游未产出内容，恒可安全切换
 *  （不依赖 failover_status_codes 白名单）；熔断归 'quota' 类，冷却比普通限流久。 */
export const QUOTA_BODY_RE = /quota|insufficient|额度|配额|余额|欠费/i

/** 额度耗尽类错误判定：HTTP 402 恒算；429 按结构化字段判别（2026-12-29 生产实证收窄口径）：
 *  - error.type/code 明示 rate_limit（rate_limit_error / rate_limit_exceeded）→ 普通限流，不算
 *    额度——此前全文扫描会把报文 solution 文案里的「剩余配额」字样误判成额度类，熔断冷却从
 *    2 分钟放大成 15 分钟，钉住/主选服务被一次并发限流整段下线；
 *  - type/code 明示 quota/insufficient/billing → 额度（火山 AccountQuotaExceeded、OpenAI
 *    insufficient_quota 结构化形态）；
 *  - JSON 体无结构化特征 → 退回 error.message/message 字段匹配（中文额度体在 message，
 *    solution/cause 等 hint 字段不进扫描面——「剩余配额」这类提示文案不再误伤）；
 *  - 非 JSON 体维持全文扫描（无结构可区分，保守沿用旧行为）。
 *  modeldock 信封安全：转发层包装只追加顶层 modeldock 键，error.* 原样保留，hint 不进扫描面。
 *  单一口径消费方：relay 记账与 429 退避、P1/P15 探针归类（p15/p1/shared）。 */
export function isQuotaError(status: number, bodyText: string): boolean {
  if (status === 402) return true
  if (status !== 429) return false
  let parsed: Record<string, unknown> | undefined
  try {
    const v: unknown = JSON.parse(bodyText)
    if (v && typeof v === 'object' && !Array.isArray(v)) parsed = v as Record<string, unknown>
  } catch {
    return QUOTA_BODY_RE.test(bodyText) // 非 JSON 体：无结构可区分，保守沿用全文扫描
  }
  const errRaw = parsed?.error
  const errObj = errRaw && typeof errRaw === 'object' && !Array.isArray(errRaw) ? (errRaw as Record<string, unknown>) : undefined
  const type = String(errObj?.type ?? parsed?.type ?? '')
  const code = String(errObj?.code ?? parsed?.code ?? '')
  if (/rate_limit/i.test(type) || /rate_limit/i.test(code)) return false
  if (/quota|insufficient|billing/i.test(type) || /quota|insufficient|billing/i.test(code)) return true
  const message = String(errObj?.message ?? parsed?.message ?? '')
  return QUOTA_BODY_RE.test(message)
}

/** 模型级容灾（model_fallback 域）单请求可合成的模型跳数安全帽：映射链在配置期已拒环，
 *  但为防超长映射链把一次请求放大成上游打爆，每请求最多合成 4 跳（同 provider 内换模型），
 *  达帽后维持原样回传（后续请求因模型熔断预改写会直接跳过已熔断段，实际链长自然收敛）。 */
const MAX_MODEL_FALLBACK_HOPS = 4

/** 上游 429 Retry-After 退避重试的等待上限：交互请求不宜长等——上游要 5s 以上才让重试时，
 *  原地干等不如维持既有 failover 语义换候选（或把 429 交还客户端自行退避） */
const RETRY_AFTER_MAX_WAIT_MS = 5_000

/** 解析 Retry-After 头（RFC 7231：delta-seconds 或 HTTP-date 两种格式）→ 距今应等待的 ms。
 *  无头 / 无法解析返回 null（不重试，维持既有语义）；HTTP-date 已过期（负差值）钳为 0（立即重试）。 */
export function parseRetryAfterMs(v: string | string[] | undefined, now = Date.now()): number | null {
  if (v == null) return null
  const raw = (Array.isArray(v) ? v[0] : String(v)).trim()
  if (!raw) return null
  if (/^\d+$/.test(raw)) return Number(raw) * 1000
  const at = Date.parse(raw)
  if (Number.isNaN(at)) return null
  return Math.max(0, at - now)
}

/** x-ratelimit-reset → epoch ms（尽力而为，判不出返回 undefined）。各上游单位不一（OpenRouter 系
 *  epoch ms、GitHub 系 epoch s、部分网关 delta 秒、RFC3339/HTTP-date 时间戳），只按量级与可解析性
 *  归一、不做业务猜测：整数值 ≥1e12 视为 epoch ms（当前量级）；1e9~1e12 视为 epoch s（×1000，
 *  2286 年前两种秒/毫秒量级不会相撞）；更小值在 epoch 语义下不可能，按 delta 秒折算绝对时刻。
 *  非数值走 Date.parse（RFC3339 / HTTP-date 通吃），失败即缺省（「存在才记、判不出不猜」）。
 *  两类边界宁缺毋滥：数值串但非整数格式（小数/科学计数）不进 Date.parse——引擎回退解析器会把
 *  "1.5" 当日期重排（V8 → 2001-01-05）；结果夹在 ECMA time-clip 范围（±8.64e15）内，超界大整数
 *  返回 undefined（消费方 toISOString 不炸 RangeError）。 */
const DATE_MS_CLIP = 8.64e15

function parseResetHeaderMs(raw: string, now = Date.now()): number | undefined {
  if (/^-?\d+$/.test(raw)) {
    const n = Number(raw)
    const ms = n >= 1e12 ? n : n >= 1e9 ? n * 1000 : now + n * 1000
    return ms >= -DATE_MS_CLIP && ms <= DATE_MS_CLIP ? ms : undefined
  }
  if (!Number.isNaN(Number(raw))) return undefined
  const at = Date.parse(raw)
  return Number.isNaN(at) ? undefined : at
}

/** Go duration（OpenAI 系 x-ratelimit-reset-requests/-tokens，如 "6m0s"/"1h2m30s"/"500ms"）→ ms。
 *  最小实现只认 h/m/s/ms 四段组合（time.ParseDuration 的常用子集，覆盖上游真实输出）；
 *  全串必须被完整消费（含空白/杂字符判不出），至少含一段。µs/ns 未见于限流头，不猜。 */
export function parseGoDurationMs(raw: string): number | undefined {
  let total = 0
  let consumed = 0
  for (const m of raw.matchAll(/(\d+(?:\.\d+)?)(h|ms|s|m)/g)) {
    const [, num, unit] = m
    const mult = unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : unit === 's' ? 1_000 : 1
    total += Number(num) * mult
    consumed += m[0].length
  }
  if (consumed === 0 || consumed !== raw.length) return undefined
  return Math.round(total)
}

/** 解析上游限流响应头 → LogEntry.ratelimit。键族覆盖三大家族（主力上游零信号缺口补齐）：
 *  OpenRouter/GitHub 系 x-ratelimit-{remaining,reset}、OpenAI 系 x-ratelimit-reset-{requests,tokens}
 *  （Go duration delta）、Anthropic 系 anthropic-ratelimit-*-reset/-remaining（RFC3339）。
 *  头存在才记、缺失不猜：子项解析失败缺省该子项、三子项全缺返回 undefined（日志零新增字段，
 *  /logs/query 只增不改）。键名大小写不敏感；重复头取首值（与 parseRetryAfterMs 同口径），
 *  新增键族先到先得不覆盖主键已得值。remaining 为上游原值（Number 可解析才记）。 */
export function parseRatelimitHeaders(
  headers: Record<string, string | string[]>,
  now = Date.now(),
): LogEntry['ratelimit'] {
  let remaining: number | undefined
  let reset: number | undefined
  let retryAfterMs: number | undefined
  for (const [k, raw] of Object.entries(headers)) {
    const v = Array.isArray(raw) ? raw[0] : raw
    if (typeof v !== 'string' || !v.trim()) continue
    const lk = k.toLowerCase()
    if (lk === 'x-ratelimit-remaining') {
      const n = Number(v.trim())
      if (Number.isFinite(n)) remaining = n
    } else if (lk === 'x-ratelimit-reset') {
      reset = parseResetHeaderMs(v.trim(), now)
    } else if (lk === 'x-ratelimit-reset-requests' || lk === 'x-ratelimit-reset-tokens') {
      if (reset === undefined) {
        const ms = parseGoDurationMs(v.trim())
        if (ms !== undefined) reset = now + ms
      }
    } else if (lk.startsWith('anthropic-ratelimit-') && lk.endsWith('-reset')) {
      if (reset === undefined) reset = parseResetHeaderMs(v.trim(), now)
    } else if (lk.startsWith('anthropic-ratelimit-') && lk.endsWith('-remaining')) {
      if (remaining === undefined) {
        const n = Number(v.trim())
        if (Number.isFinite(n)) remaining = n
      }
    } else if (lk === 'retry-after') {
      const ms = parseRetryAfterMs(v, now)
      if (ms !== null) retryAfterMs = ms
    }
  }
  if (remaining === undefined && reset === undefined && retryAfterMs === undefined) return undefined
  return {
    ...(remaining !== undefined ? { remaining } : {}),
    ...(reset !== undefined ? { reset } : {}),
    ...(retryAfterMs !== undefined ? { retry_after_ms: retryAfterMs } : {}),
  }
}

/** 可中断 sleep：signal 触发（客户端断开）时立刻 reject，不为已离开的客户端占着并发槽等退避 */
function sleepInterruptible(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 并发闸排队超时 → 429 + 可操作 hint：点名哪个服务满了、建议调大 max_concurrency 或降低客户端并发 */
function queueTimeoutError(e: ProviderQueueTimeoutError, p: ProviderConfig | undefined): UpstreamError {
  const err = new UpstreamError(
    429,
    t('服务「{name}」并发已达上限 {n}，排队等待 {ms}ms 仍无空闲槽位', 'Provider "{name}" is at its concurrency limit of {n}; no free slot after queuing for {ms}ms', { name: p?.name ?? e.providerId, n: e.limit, ms: e.waitMs }),
    t('调大 config.toml 中该服务的 max_concurrency（Web 控制台「编辑服务」可改），或降低客户端并发数', 'Raise max_concurrency for this provider in config.toml (editable under "Edit Service" in the web console), or reduce client concurrency')
  )
  err.routeReason = 'queue_full'
  err.cause = 'queue_full'
  return err
}

/** 摘掉 content-encoding 头（大小写不敏感）：体被解压/重包为明文后不得再声明压缩 */
function withoutContentEncoding(headers: Record<string, string | string[]>): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'content-encoding') continue
    out[k] = v
  }
  return out
}

/** O(1) 非空判定（命中首个自有键即短路）：服务目录可有数百条模型条目，每请求每候选
 *  Object.keys 整份键数组分配纯浪费；Object.hasOwn 守住与 Object.keys 一致的「自有可枚举键」口径。 */
function isNonEmptyRecord(o: Record<string, unknown> | undefined): boolean {
  if (!o) return false
  for (const k in o) {
    if (Object.hasOwn(o, k)) return true
  }
  return false
}

/** 网关代选候选（窗口目标 / 手动 fallback /「下一个切换」/ 自动补尾与避开补链）的模型相容过滤：
 *  按「别名/兜底改写后实际会发给候选的模型名」对照候选服务目录（provider.models），目录已管理
 *  （非空）且不含该模型的候选剔除——重放过去必然 400 Unsupported model（2026-11-08 实证：
 *  bigmodel-2 限流 429 → 自动补尾把 glm-4.7 原样发往不支持它的服务，整链失败，错误日志被
 *  「模型不存在」噪音淹没、真因 429 反被掩盖；2026-12-29 二次实证：熔断降级让窗口目标收到
 *  别家模型，整链 400 噪音——船东批准替代候选统一对账，跳到下一级而不是送错门）。
 *  两类豁免（宁放过不误杀，2026-12-29 审查 9 例 gateway 套件红后收窄定案）：
 *  - 客户端自身路由的服务（base.profile.provider，含 harness 钉住——base 即钉定 profile）与
 *    「当前」槽人工钉定（auto_route_provider）：用户对「请求去哪家」的最强显式意图，客户端点名
 *    模型 = 点名意图，目录过期/手填模型名（添加服务明示容忍拉取失败）不应被网关拒服；
 *  - 显式替代候选在客户端未点名模型（wire undefined）时豁免：注入的 default_model 来自目标
 *    服务自己的 profile 配置，簿记脱节不是路由错误；自动候选维持 default_model 注入对账
 *    （9b2229f 口径：改写层注入什么就按什么对账）。
 *  目录未管理（models 缺省或空）不拦——没有证据不判死刑。全部候选被剔（cands 空）时由
 *  forwardWithFailover 链前出口报「无候选可伺服该模型」（503，routeReason=model_mismatch）。
 *  wire（请求体顶层 model）拿不准（扫描 null）或非 routed path 时整体不过滤。
 *  <provider>:<model> 显式映射经 resolveModelFinal 解析，映射目标在目录内即相容。
 *  被剔候选留痕：attempts 记 note=model_mismatch（与 queue_full 同风格），modelSkip 供 reason 标记；
 *  但主选直连成功且无其他改发事件时留痕从随行 reason/attempts 剥离（见 forwardWithFailover 的
 *  deviated 注）——预剔是静态链构图而非已发生事件，不该把健康请求打成 warn 进错误视图。 */
function filterModelCompatible(
  ordered: OrderedCandidate[],
  wire: string | undefined | null,
  routedPath: boolean,
  attempts: LogAttempt[],
  modelSkip: string[],
  ownProviderId: string,
  forcedPinId: string | undefined
): OrderedCandidate[] {
  if (!routedPath || wire === null) return ordered
  const kept: OrderedCandidate[] = []
  for (const c of ordered) {
    if (c.providerId === ownProviderId || (forcedPinId !== undefined && c.providerId === forcedPinId)) {
      kept.push(c)
      continue
    }
    if (!c.auto && wire === undefined) {
      kept.push(c)
      continue
    }
    const final = resolveModelFinal(c.target, wire)
    const catalog = c.target.provider.models
    // !!catalog 前缀保住 TS 别名窄化（下方 catalog[final] 需非空收窄），判空本身走 isNonEmptyRecord
    const managed = !!catalog && isNonEmptyRecord(catalog)
    if (!final || !managed || catalog[final] !== undefined) {
      kept.push(c)
      continue
    }
    if (!modelSkip.includes(c.providerId)) modelSkip.push(c.providerId)
    attempts.push({ provider: c.providerId, note: 'model_mismatch' })
  }
  return kept.length === ordered.length ? ordered : kept
}

/**
 * 请求级故障切换：按 pickTarget 排出的候选依次转发（手动链优先，自动备用链补尾）。
 * 安全边界：仅 transport=true（未送达）与额度耗尽类（未产出内容）才改发下一候选；已送达的真实
 * status（含 5xx）就地返回、不重放；headers 超时（transport='timeout'，已送达可能已计费）默认不切换、
 * 不计 connect 熔断，仅 failover_status_codes 白名单显式含其包装 status 且有剩余候选才切（三态见 UpstreamError.transport 注）。
 * 例外：failover_status_codes 列出的状态码（如 429/503，未产出内容）有剩余候选时切换，切换前排空响应体释放连接；
 * 但剩余候选经模型目录核对全都伺服不了本模型时不切（进墙必败，见循环内 gated），当前响应原样回传。
 * 404 model 类 carve-out（2026-11-16 夜航）：ROUTED_PATH 上游 404 且错误体命中 MODEL_MISSING_RE 时视同
 * 额度类切下一存活候选——上游明确拒绝该模型、未产出内容、无重复计费；仅链中段适用，链尾/非 routed
 * 路径/错误体不匹配（可能是路径级资源不存在）一律原样回传。
 * 候选本身不可用（key 缺失 / 协议端点缺失，candidateSkip=true）时跳到下一候选，不中止整条链。
 * 并发闸（P0②）：每个候选转发前先取 per-provider 并发槽（max_concurrency，0/缺省不限），
 * 满载排队 ≤ gateway.queue_wait_ms；超时候选被跳过（queue_full 标记），链尾回 429+hint。
 * 429 退避（P0③ 扩展）：上游 429 带 Retry-After ≤ 5s 按其等待、无头按 1s/2s 指数退避（单发帽 5s），
 * 同候选原地重试；预算整条链共享（rate_limit_retries，默认 2，0=关；额度体除外），留痕 retried_429:。
 * 模型相容：网关代选候选（窗口目标/手动链/下一个切换/自动补尾）按请求模型（别名改写后）对照
 * 服务目录，目录已管理且不含该模型的进循环前剔除（model_mismatch 留痕，见 filterModelCompatible；
 * 2026-12-29 起窗口目标不再豁免——送错门必 400，跳到下一级）；base 主选（客户端自身路由，含
 * harness 钉住）与「当前」槽人工钉定豁免（用户最强显式意图，宁放过不误杀）；全部代选候选被剔且
 * base 不在链时链前出口 503「无候选可伺服该模型」。切换前相容闸门（gated）保留作防御网：M1 链尾
 * 合成的 modelFallback 候选不经 filterModelCompatible，剩余候选全部不容时不进墙改发。
 */
export async function forwardWithFailover(
  rt: GatewayRuntime,
  target: ResolvedTarget,
  opts: ForwardOptions & { fallbackIds?: string[] }
): Promise<FailoverResult> {
  const picked = pickTarget(rt, target, opts.fallbackIds)
  if (!picked.ok) {
    const e = new UpstreamError(503, t('自动路由：候选服务全部不可达（已熔断或下线）', 'Auto route: every candidate service is unreachable (in meltdown or down)'), t('检查各服务 enabled/priority，或 modeldock provider list 查看健康', 'Check enabled/priority of each service, or run modeldock provider list for health'))
    e.routeReason = 'down_all'
    throw e
  }
  const codes = rt.config.gateway?.failover_status_codes
  const switchable = Array.isArray(codes) && codes.length ? new Set(codes) : null
  // 并发闸排队等待上限（每次请求读实时配置：热加载 queue_wait_ms 即时生效）
  const waitMs = queueWaitMs(rt.config.gateway)
  // 429 原地重试预算：整条候选链共享（不按候选重置——N 候选 × 每候选各重试会把最坏等待乘起来，
  // 交互请求等不起）。rate_limit_retries 缺省 2，0 = 关闭（回到「429 即切链」旧行为）；
  // 上界钳 10（review 2026-11-30 P3：无上界时配大值 + 上游每次 Retry-After 5s ≈ 单请求
  // 长时间占用并发槽，备用链整链共享预算会被一笔拖死）
  const rlCfg = rt.config.gateway?.rate_limit_retries
  let retries429Left = typeof rlCfg === 'number' && Number.isFinite(rlCfg) ? Math.min(10, Math.max(0, Math.floor(rlCfg))) : 2
  let lastErr: unknown
  // 记录因重放而跳过的候选（传输层失败/限流切换/候选不可用），便于日志对账——
  // 数组累积去重：A→B→C 连续重放时单变量会反复覆盖，最终 reason 只剩最后一跳（CORRECT-09 ③）
  const replayedFrom: string[] = []
  const markReplay = (id: string) => {
    if (!replayedFrom.includes(id)) replayedFrom.push(id)
  }
  // 并发闸排队超时被跳过的候选与做了 429 退避重试的候选（reason 留痕，同 replayed_from 风格）
  const queueFull: string[] = []
  const retried429: string[] = []
  // 模型级容灾（M1）：本请求内已合成的备用模型序列（reason marks 的 fallback_to:）与跳数
  // （安全帽 MAX_MODEL_FALLBACK_HOPS，见常量注）
  const fallbackTo: string[] = []
  let mfHops = 0
  // 因模型目录不含请求模型被剔除的自动候选（reason 留痕，同 replayed_from 风格）
  const modelMismatch: string[] = []
  // 逐候选 attempt 记录（日志 attempts 列）：真实转发记 status+ms，被跳过记 note 短码——
  // 排障时能看出「哪个候选因什么被跳过」，不再只有 replayed_from:<id> 一个 id 痕迹
  const attempts: LogAttempt[] = []
  /** 候选失败/跳过的原因短码：抛出点已打标（attemptNote > UpstreamError.cause）的优先；传输层失败按 transport 分类 */
  const classifyAttemptError = (e: unknown): string | undefined => {
    if (!(e instanceof UpstreamError)) return 'connect_failed'
    return e.attemptNote ?? e.cause ?? (e.transport === 'timeout' ? 'headers_timeout' : e.transport === true ? 'connect_failed' : undefined)
  }
  // 全量体浅扫描整链一次（9b2229f 回归修复）：此前此处无条件 topLevelModel 全量扫描 + 逐候选
  // rewriteModel 内再各扫一次（单候选常态链 2 次、N 候选 N+1 次）。改为算一次经 opts.bodyScan
  // 下沉复用——改写层只造新 Buffer 从不原地改入参，候选切换 / 429 原地重试后 body 不变，同一
  // 扫描全程有效；非 routed / 空体时改写层与过滤层都不需要它，直接跳过（零扫描）。
  const routedPath = ROUTED_PATH_RE.test(opts.path.split('?')[0])
  const bodyScan = routedPath && opts.body.length > 0 ? scanTopLevelModel(opts.body) : null
  const fwdOpts: ForwardOptions = { ...opts, bodyScan, mfCounted: new Set() }
  // 自动候选模型相容过滤（见 filterModelCompatible）：目录不含请求模型的服务不重放，剔除留痕 attempts/reason
  const cands = filterModelCompatible(
    picked.ordered,
    bodyScan === null ? null : bodyScan.value,
    routedPath,
    attempts,
    modelMismatch,
    target.profile.provider, // base（客户端自身路由，含 harness 钉住）豁免对账
    rt.config.gateway?.auto_route_provider, // 「当前」槽人工钉定豁免对账
  )
  // 预剔 note 占据 attempts 头部的条数（filterModelCompatible 只在循环前写入，真实发送 attempt
  // 从下标 preCullCount 起）：直连成功且无其他偏离事件时从随行 attempts 剥离（见 deviated 注）
  const preCullCount = attempts.length
  // 候选模型相容判定（切换闸门用，与 filterModelCompatible 同口径）：按别名/兜底改写后实际会发给
  // 候选的模型名对照其目录，目录已管理且不含该模型 = 伺服不了。非 routed / 体没扫 / 目录未管理 /
  // 拿不准模型名一律放行（没有证据不判死刑）；显式 <provider>:<model> 映射经 resolveModelFinal
  // 对账，映射目标在目录内即兼容。filterModelCompatible 已预剔 auto 候选，此判定实际拦的是
  // 显式配置候选（手动链/钉定/窗口）在「剩余候选全部不容」时的进墙改发（见循环内 gated）。
  const candidateServesModel = (cand: OrderedCandidate): boolean => {
    if (!routedPath || bodyScan === null) return true
    const final = resolveModelFinal(cand.target, bodyScan.value)
    const catalog = cand.target.provider.models
    if (!final || !catalog || !isNonEmptyRecord(catalog)) return true
    return catalog[final] !== undefined
  }
  // 当前候选实际会发送的模型名（别名/兜底改写后，resolveModelFinal 与改写层同源）：错误出口
  // attachLastCandidate 的 model 实参。mfGate 吸收改写不在其中（错误路径拿不到改写层产物）——
  // 预改写命中的请求随后在熔断快速失败前的错误上模型名可能差一档，属边缘边缘，接受
  const modelFor = (cand: OrderedCandidate): string | undefined =>
    resolveModelFinal(cand.target, bodyScan === null ? undefined : bodyScan.value)
  // 链上最后实际尝试的候选（每轮迭代开头更新，含未出网的本地跳过/排队超时）：各错误出口
  // attachLastCandidate 的数据源——链尾出口在循环外，只能从它回看
  let lastTried: OrderedCandidate | undefined
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i]
    lastTried = c
    // 并发闸（P0②）：转发前对实际选中候选的 provider 取槽；满载排队 ≤ queue_wait_ms。
    // 槽位生命周期到响应结束（成功路径挂在返回值上由 server.ts 释放）；失败路径就地释放
    let slot: ProviderSlot | undefined
    const limit = providerConcurrencyLimit(c.target.provider)
    if (limit > 0) {
      try {
        slot = await acquireProviderSlot(rt, c.providerId, limit, waitMs, opts.signal)
      } catch (e) {
        // 排队超时 ≠ 上游故障（不记熔断）：链中还有候选就跳过去换一家，链尾才回 429+hint
        if (e instanceof ProviderQueueTimeoutError) {
          if (i < cands.length - 1) {
            if (!queueFull.includes(c.providerId)) queueFull.push(c.providerId)
            attempts.push({ provider: c.providerId, note: 'queue_full' })
            markReplay(c.providerId)
            continue
          }
          const qe = queueTimeoutError(e, rt.config.providers[c.providerId])
          qe.attempts = attempts
          attachLastCandidate(qe, c.providerId, modelFor(c)) // 链尾 429 也落「最后试图用谁」
          throw qe
        }
        attachLastCandidate(e, c.providerId, modelFor(c)) // 排队中断开：已视图用该候选（落 499 日志 provider 列）
        throw e // 客户端断开（aborted）：原样上抛，handleRequest 落 499
      }
    }
    // 计时起点在取槽成功之后（P2-4）：排队等待是网关自己的背压，不是上游耗时——计进去会让
    // recordOutcome.ms（→ health.lastMs「按耗时决胜」）、熔断耗时与 attempts 逐候选 ms 全部失真
    // （满载服务被系统性记成慢服务）。排队时长不另记账：queue_full 留痕已覆盖排障需要。
    let t0 = 0
    try {
      t0 = Date.now()
      let up = await forwardToUpstream(rt, c.target, fwdOpts)
      // 429 退避（P0③ 扩展）：带 Retry-After 按其等待（> 5s 不原地干等，交由切换决策），无头按
      // 1s→2s→…指数退避（单发帽 5s）同候选原地重试——瞬时限流就地吸收，不再直接切链把可重试
      // 429 送给后备（2026-11-29 实证：火山 429 无头 → 切小米 → 400 Unsupported model 掩盖真因）。
      // 429 = 请求未被上游处理，重放无重复计费风险；额度耗尽体不重试（重试只放大账单）。
      // 预算 retries429Left 整条链共享；留痕 retried_429:<id>。
      let drained: string | undefined
      let retrySendT0: number | undefined // 429 原地重试那一发的起点（lastMs 口径用，见下方 lastSendMs）
      let noHeader429Count = 0 // 无头退避已用次数（退避节奏按此翻倍）
      while (up.status === 429 && retries429Left > 0) {
        const raMs = parseRetryAfterMs(up.headers['retry-after'])
        if (raMs !== null && raMs > RETRY_AFTER_MAX_WAIT_MS) break
        drained = await readUpstreamErrorText(up.headers, up.body) // 排空释放连接后再判别/等待/重试
        if (isQuotaError(up.status, drained)) break
        const backoffMs = raMs ?? Math.min(1000 * 2 ** noHeader429Count++, RETRY_AFTER_MAX_WAIT_MS)
        if (backoffMs > 0) await sleepInterruptible(backoffMs, opts.signal)
        // 被重试吸收的中间 429 同样入海况/熔断记账：重试成功时最终响应记成功并把 errWindow 清零
        // （不改变熔断结论——429 阈值 5 且每请求至多贡献 1 次），但 rate_429_60m 风暴分桶从此
        // 看得见「每发必 429、重试才成功」的限流事件——此前该形态 429 率恒 0%（review 2026-12-14 P3）
        recordOutcome(rt, c.providerId, { ok: false, cls: '429', ms: Date.now() - t0 })
        retries429Left--
        if (!retried429.includes(c.providerId)) retried429.push(c.providerId)
        retrySendT0 = Date.now()
        up = await forwardToUpstream(rt, c.target, fwdOpts)
        drained = undefined // 重试产生的是新响应，体未读
      }
      const ms = Date.now() - t0
      // lastMs 决胜口径（登记项①回归，2026-11-13 第二轮审查）：t0 基点下成功 ms 含首发 + 退避等待 +
      // 重发——重试成功会把「最近成功耗时」记成两发加退避（可到 5s+），备用链同优先级按 lastMs
      // 升序决胜时该服务被伪装成最慢。成功账只记最后一发；attempts 的 ms 保持整段墙钟（候选级对账
      // 口径不变），recordOutcome 失败档本就不消费 ms（只 ok 写 lastMs）。
      const lastSendMs = retrySendT0 !== undefined ? Date.now() - retrySendT0 : ms
      attempts.push({ provider: c.providerId, status: up.status, ms })
      // 429/402 排空读体判别额度类（切换前本就要排空释放连接）；额度类恒可切换（未产出内容，无重复计费风险）
      let bodyText: string | undefined
      // 404 model 类探测（2026-11-16 夜航模式 A 判死链）：仅 ROUTED_PATH 且链中段（有剩余候选）才读体
      // 判别——链尾 404 无候选可切，不读不判原样回传（response 字节与 cause 语义零改动，含既有
      // relay.test ①「末跳真实 404」断言）；非 routed 路径的 404 多为路径级资源不存在，一律不判
      const probeModel404 = up.status === 404 && routedPath && i < cands.length - 1
      if (up.status === 429 || up.status === 402 || probeModel404) {
        bodyText = drained ?? (await readUpstreamErrorText(up.headers, up.body))
      }
      const quota = bodyText !== undefined && isQuotaError(up.status, bodyText)
      // 404 model 类 carve-out：错误体命中 MODEL_MISSING_RE = 上游明确点名拒绝该模型——请求未产出
      // 内容、无重复计费，与额度类同理可安全改发；这是对函数头「已送达真实 status 就地返回」安全
      // 边界的显式豁免（404 不在 failover_status_codes 白名单，此前只能原样回传）。
      // 实证链：claude 会话中途辅助模型请求经 tierFallback 改写为 profile.default_model，钉定主候选
      // 目录不含该模型 → 404 UnsupportedModel 原样回传 → CLI [claude-code:unrecognized_model] 退出
      // → 编排器三路识别皆失明 → 任务判死。切候选即根治；错误体不匹配（路径级 404）不切。
      const modelMissing = probeModel404 && bodyText !== undefined && MODEL_MISSING_RE.test(bodyText)
      // 本次 attempt 实际发送的模型（rewriteModel 产物；非对话端点 / 体无 model 时 undefined）：
      // 模型级熔断记账与链尾映射查找的 key
      const sentModel = up.modelAfter
      const mfMap = rt.config.providers[c.providerId]?.model_fallback
      if (up.status >= 500) recordOutcome(rt, c.providerId, { ok: false, cls: '5xx', ms })
      else if (quota && mfMap && isNonEmptyRecord(mfMap) && sentModel !== undefined) {
        // 模型级容灾记账分流（M1）：quota 事件在 (provider, model) 粒度记账（recordModelOutcome），
        // provider 级熔断窗口不累计（modelScoped）——否则 provider 熔丝会把同服务备用模型一起封死
        // （功能自我否定）；海况是 provider 级上游健康视图，经 recordOutcome 内部 recordSeaOutcome
        // 照旧记账，402 风暴对风暴闸保持可见。connect/429/5xx 与未配映射路径行为不变。
        recordOutcome(rt, c.providerId, { ok: false, cls: 'quota', ms, modelScoped: true })
        recordModelOutcome(rt, c.providerId, sentModel, { ok: false, cls: 'quota', ms })
      }
      else if (quota) recordOutcome(rt, c.providerId, { ok: false, cls: 'quota', ms })
      else if (up.status === 429) recordOutcome(rt, c.providerId, { ok: false, cls: '429', ms })
      else if (up.status >= 400) recordOutcome(rt, c.providerId, { ok: false, ms }) // 4xx 中性不计熔断（口径见 state/routing.ts recordOutcome 注）
      else {
        recordOutcome(rt, c.providerId, { ok: true, ms: lastSendMs })
        // 模型级熔断的 ok 记账（半开探针成功的全量回摆收口，2026-12-25）：此前 relay 只在 quota
        // 失败路喂 recordModelOutcome，成功从不喂——熔断只能靠 TTL 过期「裸恢复」，半开探针
        // 200 后 meltdown_until 仍是过期时间戳、闸永远停在 probe-wait，模型永远回不到 none。
        // 只为已有 modelHealth 条目的键喂 ok（成功流不建账，无熔断史的模型零开销）；
        // recordModelOutcome 的 ok 分支清熔断与探针标记（见 state/routing.ts）。
        if (sentModel !== undefined && rt.modelHealth?.has(`${c.providerId}\u0000${sentModel}`)) {
          recordModelOutcome(rt, c.providerId, sentModel, { ok: true, ms: lastSendMs })
        }
      }
      const canSwitch = (switchable?.has(up.status) ?? false) || quota || modelMissing
      // 切换闸门（B，2026-11-29）：剩余候选经目录核对全都伺服不了本模型时，改发是必然失败的
      // 「进墙重放」——可重试的 429/额度被降级成 Unsupported-model 400 且真因被掩盖（实证见
      // candidateServesModel 注）。不切，当前响应（429 含 Retry-After / 额度体）原样回传，
      // 客户端对 429 自带退避重试可自愈；被闸候选留痕同 filterModelCompatible 口径。
      const rest = cands.slice(i + 1)
      const gated = canSwitch && rest.length > 0 && !rest.some(candidateServesModel)
      if (gated) {
        for (const nc of rest) {
          if (!modelMismatch.includes(nc.providerId)) modelMismatch.push(nc.providerId)
          attempts.push({ provider: nc.providerId, note: 'model_mismatch' })
        }
        if (debugOn()) debugLog('relay', 'skip', { provider: c.providerId, code: 'model_gate', ms })
      }
      if (canSwitch && !gated && i < cands.length - 1) {
        if (bodyText === undefined) await readUpstreamErrorText(up.headers, up.body) // 排空响应释放连接后再改发
        slot?.release() // failover 切换候选：先释放旧候选槽再取新候选槽（下一轮自行取）
        slot = undefined
        markReplay(c.providerId)
        // model_mismatch 留痕（同 filterModelCompatible 剔除口径）：该候选被上游点名不支持本模型，
        // 与「目录核对剔除」同为模型级不匹配，日志对账时同一签名可查
        if (modelMissing && !modelMismatch.includes(c.providerId)) modelMismatch.push(c.providerId)
        if (debugOn()) debugLog('relay', 'skip', { provider: c.providerId, code: modelMissing ? 'model_missing' : quota ? 'quota' : `http_${up.status}`, ms })
        continue
      }
      // 模型级容灾（M1 链尾合成）：到这里还带 quota 的必是链尾候选（链中段已在上方分支切走）——
      // 同 provider 内按 model_fallback 映射换备用模型再试一跳。合成候选 push 进 cands（本次迭代的
      // 候选数组：无剔除时即 picked.ordered 同一引用，有剔除时为过滤副本，push picked.ordered 进不了循环）；
      // 备用模型再 402 时按其键继续查映射（配置期已拒环）。
      // 备用模型已熔断 / 达跳数安全帽 / 该模型无映射或自映射 → 不合成，402 维持原样回传（现状行为）。
      if (quota && sentModel !== undefined && mfMap) {
        const fbModel = mfMap[sentModel]
        // 自映射（手编 config.toml 绕过保存期校验，闸门同规 fb===final 不动）不再合成同模型
        // 候选——否则重复 402 会被放大成最多 4 跳同模型空转（2026-11-13 二轮审查）
        if (fbModel && fbModel !== sentModel && mfHops < MAX_MODEL_FALLBACK_HOPS && !isModelMeltdown(rt, c.providerId, fbModel)) {
          // 链尾合成 = 改发已发生（只计 fallback：原模型已被真实请求过，非闸门吸收）
          recordModelFallback(rt, c.providerId, sentModel, false)
          cands.push({
            target: { ...c.target, modelOverride: fbModel }, // 全新对象：绝不改共享候选引用
            providerId: c.providerId,
            isPrimary: false,
            modelOverride: fbModel,
            modelFallback: true,
          })
          mfHops++
          if (!fallbackTo.includes(fbModel)) fallbackTo.push(fbModel)
          slot?.release() // 同 provider 下一轮取新槽：先释放旧槽（与切 provider 候选同规，防槽位泄漏）
          slot = undefined
          if (debugOn()) debugLog('relay', 'skip', { provider: c.providerId, code: 'model_fallback', model: fbModel, ms })
          continue
        }
      }
      const finalBad = up.status >= 400 || !!quota // 与 out.status 同值（out 仅换头/换体）
      // 偏离主选判定（预剔留痕的随行闸门，2026-11-26）：最终候选非主选 / 最终失败 / 发生过任何
      // 真实改发事件（切候选、排队超时跳过、429 退避重试、模型容灾合成候选）。预剔型 model_mismatch
      // （filterModelCompatible 循环前剔除）只是「链上潜在候选被目录核对剔除」的静态事实而非已发生
      // 事件——主选直连成功时拼进 reason 会把健康请求打成 warn 进错误环形缓冲、且进不了成功页
      // （okRing 只收无 reason 条目），健康流量系统性污染错误视图（与该特性 2026-11-08 防噪初衷相悖）；
      // 失败/改发路径留痕照旧，「链为何变短」的对账价值不丢。
      const deviated =
        !c.isPrimary || finalBad || replayedFrom.length > 0 || queueFull.length > 0 || retried429.length > 0 || fallbackTo.length > 0
      const marks: string[] = []
      if (!c.isPrimary && !c.modelFallback) marks.push(`failover_to:${c.providerId}`) // modelFallback 候选 provider 没换，不打 failover_to
      if (fallbackTo.length) marks.push(`fallback_to:${fallbackTo.join(',')}`)
      if (queueFull.length) marks.push(`queue_full:${queueFull.join(',')}`)
      if (retried429.length) marks.push(`retried_429:${retried429.join(',')}`)
      if (modelMismatch.length && deviated) marks.push(`model_mismatch:${modelMismatch.join(',')}`)
      if (replayedFrom.length) marks.push(`replayed_from:${replayedFrom.join(',')}`)
      // 已排空的错误体（429/402 但未切换）重新包一层交还客户端，错误原样保留；
      // 体已解压为明文，content-encoding 头一并摘掉，客户端不能再按压缩体解包
      const outDrained = bodyText
      const out: UpstreamResult = outDrained !== undefined
        ? { ...up, headers: withoutContentEncoding(up.headers), body: { text: async () => outDrained } }
        : up
      // 成功路径不在此释放：流式响应要等客户端收完才释放槽（server.ts 于响应结束后调用 release）
      const held = slot
      // attempts 只在「发生过改发」或「最终失败」时随行（直连成功不写，日志保持精简）；
      // 未偏离时把头部的预剔 note 一并剥离，随行 attempts 与「无预剔链的直连成功」同形
      const outAttempts = deviated ? attempts : attempts.slice(preCullCount)
      return {
        ...out,
        usedProviderId: c.providerId,
        reason: marks.length ? marks.join(',') : undefined,
        ...(finalBad ? { cause: quota ? 'quota' : out.status >= 500 ? 'upstream_5xx' : 'upstream_4xx' } : {}),
        ...(outAttempts.length > 1 || finalBad ? { attempts: outAttempts } : {}),
        ...(held ? { release: () => held.release() } : {}),
      }
    } catch (e) {
      slot?.release() // 异常路径必须释放槽，否则该 provider 永久少一个并发额度
      slot = undefined
      // 客户端已断开：中止错误不记熔断、不迭代下一候选，直接终止整条链
      if (opts.signal?.aborted) {
        attachLastCandidate(e, c.providerId, modelFor(c)) // 中断时的在途候选落 provider/model 列（499 日志）
        throw e
      }
      lastErr = e
      attachLastCandidate(e, c.providerId, modelFor(c)) // 链中/链尾抛出点的 provider/model 列数据源
      const ms = Date.now() - t0
      // 响应头超时（transport='timeout'）：请求已送达、可能已计费——禁按「未送达」自动改发、不计 connect 熔断；
      // 是否切换由 failover_status_codes 白名单显式授权（包装 status=502，还有剩余候选才切；三态见 UpstreamError.transport 注）
      const timeoutTransport = e instanceof UpstreamError && e.transport === 'timeout'
      const whitelistSwitch =
        timeoutTransport && i < cands.length - 1 && (switchable?.has((e as UpstreamError).status) ?? false)
      // reset 严格模式（failover_on_reset=false，见 isResetLikeError 注）：reset 类传输错误
      // 不再切下一候选（可能已送达计费）；attemptNote=reset_after_send 是包装点打的唯一边界标记
      const resetStrict =
        e instanceof UpstreamError && e.transport === true && e.attemptNote === 'reset_after_send' &&
        rt.config.gateway?.failover_on_reset === false
      const skip = e instanceof UpstreamError && (e.transport === true || e.candidateSkip === true) && !resetStrict
      // 未出网的本地跳过不进海况分桶（P2-12）：total 是 error_rate 与风暴闸 429 率的分母，
      // 混入会稀释两率；真实出网失败（transport/timeout/真实 status）照记。熔断侧不变
      //（cls 缺席本就不累计窗口，见 routing.ts recordOutcome skipSea 注）
      const localSkip = e instanceof UpstreamError && e.localSkip === true
      recordOutcome(rt, c.providerId, { ok: false, cls: isTransportFailure(e) ? 'connect' : undefined, ms, skipSea: localSkip })
      const note = classifyAttemptError(e)
      attempts.push(note ? { provider: c.providerId, note, ms } : { provider: c.providerId, ms })
      if (resetStrict) {
        // 计费敏感严格模式：就地终止整条链，落进循环后方的既有链尾终端出口（502 down_all +
        // cause=connect_failed + attempts 随行，attempts 内该候选已带 reset_after_send note 可审计）
        break
      }
      // 切换闸门（catch 路径，同上方 gated 口径）：传输层失败/白名单超时本要改发下一候选，但剩余
      // 全不容时改发必进墙（下一候选会替我们吃下 Unsupported-model 400 掩盖真因）——原样上抛当前
      // 错误（502 连接/超时或候选不可用 hint），保住客户端可重试语义。链尾候选不在此拦（skip_all
      // 出口照旧）
      if (i < cands.length - 1 && (skip || whitelistSwitch) && !cands.slice(i + 1).some(candidateServesModel)) {
        if (e instanceof UpstreamError) e.attempts = attempts
        throw e
      }
      if (skip || whitelistSwitch) {
        markReplay(c.providerId)
        if (debugOn()) debugLog('relay', 'skip', { provider: c.providerId, code: note, ms })
      } else {
        // 非传输层错误：不重放，原样上抛——链上已发生的 attempts 经错误对象带出（供日志 cause/attempts 列）
        if (e instanceof UpstreamError) e.attempts = attempts
        throw e
      }
    }
  }
  // 候选被模型相容过滤全部剔除（②后覆盖窗口目标/手动链/自动补尾等网关代选候选；base 主选与
  // 「当前」钉定豁免——两者都在链时 cands 不会空）：循环未跑、lastErr 为空——如实报
  // 「无候选可伺服该模型」，不落进下方「连接失败（undefined）」的误导出口
  // （2026-11-13 二轮审查：attempts 里已有逐候选 model_mismatch 留痕，随错误对象带出）。
  if (cands.length === 0) {
    const e = new UpstreamError(
      503,
      t('自动路由：没有候选可伺服该请求模型（可用候选经模型目录对账全部剔除）', 'Auto route: no candidate can serve the requested model (all routable candidates were filtered out by the model catalog check)'),
      t('执行 modeldock model refresh <服务id> 更新目录（目录过期是最常见原因），或确认请求模型名是否正确', 'Run modeldock model refresh <service-id> to update catalogs (a stale catalog is the most common cause), or verify the requested model name')
    )
    e.routeReason = 'model_mismatch' // 日志 cause 经 server 侧 e.cause ?? e.routeReason 落 model_mismatch
    e.attempts = attempts
    throw e
  }
  // 链尾出口（CORRECT-09 ②）：候选全部 candidateSkip 耗尽时从未发生真实连接——透传最后一个
  // skip 错误的 status 与 hint（如钥匙环锁定的 503 + 解锁指引），routeReason 用 skip_all
  // （不能谎报 down_all）；transport 类耗尽（含白名单授权切换后的 headers 超时耗尽）保持
  // 既有 502 包装 + down_all 语义不变。
  if (lastErr instanceof UpstreamError && lastErr.candidateSkip === true) {
    lastErr.routeReason = 'skip_all'
    lastErr.attempts = attempts
    throw lastErr
  }
  const e = new UpstreamError(
    502,
    t('自动路由：所有候选服务连接失败（{msg}）', 'Auto route: all candidate services failed to connect ({msg})', { msg: (lastErr as Error)?.message }),
    t('modeldock test 逐个验证候选服务；常见根因：key 失效（modeldock provider set-key）、网络/代理不通、上游宕机', 'Verify each candidate with modeldock test; common causes: a stale key (modeldock provider set-key), network/proxy down, or the upstream being down')
  )
  e.routeReason = 'down_all'
  e.cause = 'connect_failed'
  e.attempts = attempts
  if (lastTried) attachLastCandidate(e, lastTried.providerId, modelFor(lastTried))
  throw e
}
