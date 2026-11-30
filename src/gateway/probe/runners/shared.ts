// shared.ts — P3/P6/P7 runner 共享件（provider-probe-suite 任务 7；任务 8 起含 P4/P5 共用件）。
// 失败归档与 usage 记账与 runners/p1.ts（任务 3）同口径：探针家族对同一上游失败必须得出同一
// verdict 分类（口径漂移正是本 spec 要消灭的东西）；任务 3 合并后两处实现收敛为单一函数。

import { isQuotaError, isHeadersTimeoutError } from '../../relay.js'
import type { ProbeUnitContext, ProbeUnitOutcome, ProbeUpstreamResponse } from '../engine.js'

/** canary 探针的单请求输出钳制（card 硬约束 max_tokens≤200；registry unitTokens 是成本预估
 *  口径，与实际请求钳制分属两事——预估按档位、请求按钳制） */
export const PROBE_CANARY_MAX_TOKENS = 200

/** usage 正数字段合计 → 账本 tokens。白名单具名字段口径（eval-findings-fixes-b2）：
 *  input/prompt_tokens、output/completion_tokens、cache_read、cache_creation——与请求日志
 *  dayTokens 同口径（缓存读/建计入）。旧实现「正数字段全加」会把 openai 线的 total_tokens
 *  （= prompt+completion）与明细重复加总，账本与月度预算按 ~2× 实际消耗扣减；prompt_tokens
 *  已含 cached_tokens（openai 语义），与 cache_read 不并存，无重复面。具名白名单比黑名单稳：
 *  上游新增统计字段（如 reasoning_tokens）不会再被误计。 */
const USAGE_TOKEN_FIELDS = [
  'input_tokens',
  'prompt_tokens',
  'output_tokens',
  'completion_tokens',
  'cache_read_tokens',
  'cache_read_input_tokens',
  'cache_creation_tokens',
  'cache_creation_input_tokens',
] as const

export function sumUsageTokens(usage: Record<string, number> | undefined): number {
  let sum = 0
  if (!usage) return 0
  for (const k of USAGE_TOKEN_FIELDS) {
    const v = usage[k]
    if (typeof v === 'number' && v > 0) sum += v
  }
  return sum
}

/** 最近秩法百分位（nearest-rank）：升序第 ceil(p/100×n) 个。5 样本固定口径下 p50 = 排序后
 *  取 [2]、p95 = 取 [4]（card 指定并在测试中锚定）。空集返回 undefined。
 *  P14 性能画像与 P15 被动延迟聚合（自 p14.ts 收编）共用同一分位口径。 */
export function nearestRankPercentile(values: number[], p: number): number | undefined {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)))
  return sorted[rank - 1]
}

/** 模型吐出的 JSON 字符串 → 对象：trim + 一次剥 code fence 兜底（模型常包 ```json 围栏，与
 *  P4/P9 的「一次剥引号」同思路——剥一层后仍非 JSON 即放弃，不递归不猜测）；对象形态才合格
 *  （数组/标量按无约定字段处理）。任务 8 自 p6.ts 迁入：P6 约定字段与 P5 工具 args 的「JSON
 *  合法」判定共用同一 parse 口径（object 非数组非 null），防两处实现漂移。 */
export function parseCanaryJson(reply: string | undefined): Record<string, unknown> | undefined {
  if (!reply) return undefined
  let s = reply.trim()
  const fence = s.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?\s*```$/)
  if (fence) s = fence[1].trim()
  try {
    const j: unknown = JSON.parse(s)
    if (j && typeof j === 'object' && !Array.isArray(j)) return j as Record<string, unknown>
  } catch {
    /* 非 JSON：交调用方从严判定 */
  }
  return undefined
}

/** canary 词精确匹配（P9）：trim 后全等即过；不中则剥一层成对引号再比（模型常把 canary 词
 *  用引号整个包起来当作「引用作答」：/"Banana"/ 与 “Banana” 都是忠实转述）。只剥一层、剥后
 *  仍须全等——I am Banana-2 这类改写一律不匹配（design 宁严勿松：假阴性留人工复核，不引入
 *  模糊匹配）。 */
export function canaryExactReply(reply: string | undefined, expected: string): boolean {
  const s = (reply ?? '').trim()
  if (s === expected) return true
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ['"', '"'],
    ['“', '”'],
    ["'", "'"],
    ['‘', '’'],
  ]
  for (const [l, r] of pairs) {
    if (s.length >= 2 && s.startsWith(l) && s.endsWith(r)) return s.slice(1, -1).trim() === expected
  }
  return false
}

/** 上游失败归档（仅 ≥400 有结论）：401/403 → auth-dead；402 或 429+额度特征 → quota（relay
 *  isQuotaError 单一口径）；普通 429 → degraded + rateLimited（引擎退避重试 + provider 探针
 *  冷却）；其余 4xx/5xx → degraded。成功（<400）返回 undefined，能力判定交 runner 主逻辑。 */
export function classifyUpstreamFailure(
  status: number,
  bodyText: string | undefined,
  retryAfter: string | string[] | undefined
): Pick<ProbeUnitOutcome, 'state' | 'rateLimited' | 'retryAfter'> | undefined {
  if (status === 401 || status === 403) return { state: 'auth-dead' }
  if (isQuotaError(status, bodyText ?? '')) return { state: 'quota' }
  if (status === 429) {
    return { state: 'degraded', rateLimited: true, ...(retryAfter != null ? { retryAfter } : {}) }
  }
  if (status >= 400) return { state: 'degraded' }
  return undefined
}

/** 发一次探针请求（runner 经 engine transport 发请求，不自行 fetch）+ 网络层失败统一按
 *  unreachable 归档的兜底：连接拒绝/超时/DNS 无响应状态可归档，错误消息入证据。
 *  netErrHeadersTimeout 标记响应头超时（undici UND_ERR_HEADERS_TIMEOUT，请求已送达上游、
 *  等头超限）——ctx 降档重试靠它区分「撑不住大垫包」与连接层真故障（后者降档无意义）。 */
export type ProbeSend =
  | { ok: true; resp: ProbeUpstreamResponse; ms: number }
  | { ok: false; netErr: string; netErrHeadersTimeout?: boolean; ms: number }

export async function sendProbe(
  ctx: ProbeUnitContext,
  path: string,
  body: Buffer,
  opts: { headersTimeoutMs?: number } = {}
): Promise<ProbeSend> {
  const t0 = Date.now()
  const req = {
    providerId: ctx.target.providerId,
    model: ctx.target.model,
    path,
    body,
    ...(opts.headersTimeoutMs != null ? { headersTimeoutMs: opts.headersTimeoutMs } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  }
  try {
    const resp = await ctx.transport(req)
    return { ok: true, resp, ms: resp.ms ?? Date.now() - t0 }
  } catch (e) {
    return { ok: false, netErr: e instanceof Error ? e.message : String(e), netErrHeadersTimeout: isHeadersTimeoutError(e), ms: Date.now() - t0 }
  }
}
