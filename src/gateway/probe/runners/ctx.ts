// ctx.ts — ctx 上下文长度探针（model-meta-evolution 任务 2，档位验证式，design §2.4）。
// 不做二分实测：按声明档位证真/证伪——发 ≈档位×90% 垫包（复用 P13_PADDING 同款积木行，垫料进
// system/instructions 槽），accepted → 实证「≥ 档位」；rejected（413 或错误体指向上下文长度）或
// 响应头超时（请求已送达、上游 prefill 撑不下/太慢，evolve-ctx-timeout）→ 降档重试（1/2、1/4、
// 1/8、1/16，8k 下限封底，最多 K=4 档降档）得实测上界。全部档位被拒 →
// degraded + advisory（连最低档都超限：声明值严重虚高或服务异常，人工复核）。
// 成本三闸在引擎派发期裁决（ctxgate.ts，skip 留痕零请求）；runner 只负责阶梯展开与判定。
// 结论经引擎 applyVerdictEvidence 落 verdict（source=probe:ctx，canary 单次判定）；实测素材挂
// advisory（claim/bound/claim_verified）供沉淀层（L4，后续任务）与人审消费。
// 判定用 status 不用 usage：垫包请求只需「被接受与否」，max_tokens 钳 32 不产出有效补全。

import { t } from '../../../util/i18n.js'
import type { Protocol } from '../../../config/types.js'
import { probeWirePath, upstreamErrorLine } from '../wire.js'
import { ctxClaimTokens, ctxLadderTokens, ctxPadTarget, ctxPadText } from '../ctxgate.js'
import { classifyUpstreamFailure, sendProbe, sumUsageTokens } from './shared.js'
import { P13_MAX_TOKENS, P13_PADDING_LINE } from './p13.js'
import type { ProbeUnitContext, ProbeUnitOutcome } from '../engine.js'

export const CTX_USER_PROMPT = 'Reply with exactly OK and nothing else.'

/** ctx 自有输出钳制（与 P13 同思路：只需「被接受」这个事实，不需要任何有效补全长度） */
export const CTX_MAX_TOKENS = P13_MAX_TOKENS

/** ctx 响应头窗口（evolve-ctx-timeout）：大垫包上游 prefill 数分钟，与引擎 idle 上限同窗——
 *  覆盖转发链路 60s 缺省（[gateway] headers_timeout_ms 只调主链路，探针侧固定放宽）。 */
export const CTX_HEADERS_TIMEOUT_MS = 10 * 60_000

/** 上游「上下文超限」拒识别：413 一票认定；400 且错误体指向上下文/长度限制才认。裸词不认——
 *  裸 `token`（"Invalid token" 鉴权文案）与裸 `context`（"Invalid context parameter" 之类参数
 *  错误文案）都会被误判成超限拒、白烧多档大垫包重试，必须与长度/窗口/超限特征组合出现——
 *  其余 400（参数错、鉴权形态错等）是真实故障，交 classifyUpstreamFailure 归档，不吞。 */
export function isCtxLengthRejection(status: number, bodyText: string | undefined): boolean {
  if (status === 413) return true
  if (status !== 400) return false
  return /context.{0,24}(length|window|limit|exceed)|maximum.{0,24}(length|tokens?)|too (long|large)|(prompt|input|token)[ _-]?limit|context_length_exceeded/i.test(
    bodyText ?? ''
  )
}

/** ctx advisory（挂 verdict 旁注：实测素材，供沉淀层与人审消费）。claim_verified=true = 首档
 *  （声明档位）被接受即「实证 ≥ 声明值」；false 时 bound_tokens = 实测上界（被接受档位的垫包
 *  目标），全档被拒为 null。 */
export interface CtxAdvisory extends Record<string, unknown> {
  claim: number | null
  bound_tokens: number | null
  tier_tokens: number | null
  claim_verified: boolean
  rejected_pad_tokens: number[]
}

/** ctx 请求体拼装：垫料进 system 槽（anthropic 顶层 system 块数组 / openai system 消息 /
 *  responses instructions），路径走 probeWirePath 单一事实源；键序对齐 p13Wire。 */
function ctxWire(proto: Protocol, model: string, padText: string): { path: string; body: Buffer } {
  const path = probeWirePath(proto)
  const body =
    proto === 'anthropic'
      ? {
          model,
          max_tokens: CTX_MAX_TOKENS,
          stream: false,
          system: [{ type: 'text', text: padText }],
          messages: [{ role: 'user', content: CTX_USER_PROMPT }],
        }
      : proto === 'responses'
        ? { model, max_output_tokens: CTX_MAX_TOKENS, stream: false, instructions: padText, input: CTX_USER_PROMPT }
        : {
            model,
            max_tokens: CTX_MAX_TOKENS,
            stream: false,
            messages: [
              { role: 'system', content: padText },
              { role: 'user', content: CTX_USER_PROMPT },
            ],
          }
  return { path, body: Buffer.from(JSON.stringify(body)) }
}

export async function runCtx(ctx: ProbeUnitContext): Promise<ProbeUnitOutcome> {
  const provider = ctx.rt.config.providers[ctx.target.providerId]
  const proto = provider?.protocol ?? 'openai'
  const ladder = ctxLadderTokens(ctxClaimTokens(ctx.rt, ctx.target.providerId, ctx.target.model))
  // 派发闸（ctxDispatchGate）已拦无声明档位：此处兜底不发明结论（空 ladder 不该到达）
  if (ladder.length === 0) return { noEvidence: true }
  const claim = ladder[0]
  const calls: Array<{ tokens?: number; ms?: number; status?: number }> = []
  const rejectedPadTokens: number[] = []
  let ms = 0
  let lastStatus: number | undefined
  for (let i = 0; i < ladder.length; i++) {
    const tier = ladder[i]
    const padTokens = ctxPadTarget(tier)
    const wire = ctxWire(proto, ctx.target.model, ctxPadText(P13_PADDING_LINE, padTokens))
    // 响应头窗口放宽到与 idle 同窗（10min）：大垫包上游 prefill 数分钟才回头，60s 缺省恒拦
    // （11-30 火山 coding 头超时失败、11-28 同探针成功的边界就在这；evolve-ctx-timeout）
    const s = await sendProbe(ctx, wire.path, wire.body, { headersTimeoutMs: CTX_HEADERS_TIMEOUT_MS })
    if (!s.ok) {
      // 头超时 ≠ 连接故障：请求已送达上游（可能已计费），是「此档位撑不住/太慢」的信号——
      // 降档重试（预算上限已向用户披露全档口径）；全档超时走 degraded 尾（上游可达但任何档位
      // 都撑不住）；连接层真故障（DNS/拒绝/复位）降档无意义，照旧 unreachable
      if (s.netErrHeadersTimeout) {
        calls.push({ ms: s.ms })
        ms += s.ms
        rejectedPadTokens.push(padTokens)
        if (i < ladder.length - 1) continue
        break
      }
      return { state: 'unreachable', err: s.netErr, ms: ms + s.ms, calls }
    }
    const r = s.resp
    ms += s.ms
    lastStatus = r.status
    calls.push({ tokens: sumUsageTokens(r.usage), ms: s.ms, status: r.status })
    if (r.status < 400) {
      // accepted：档位证真。首档 = 「≥ 声明值」；降档命中 = 实测上界（声明值证伪）
      const advisory: CtxAdvisory = {
        claim,
        bound_tokens: padTokens,
        tier_tokens: tier,
        claim_verified: i === 0,
        rejected_pad_tokens: [...rejectedPadTokens],
      }
      return { state: 'healthy', status: r.status, ms, calls, advisory, ctxWindow: { value: tier } }
    }
    if (!isCtxLengthRejection(r.status, r.bodyText)) {
      // 非超限拒绝：真实失败按家族统一口径归档（auth-dead/quota/429 退避/degraded）
      const failed = classifyUpstreamFailure(r.status, r.bodyText, r.headers?.['retry-after'])
      const errLine = upstreamErrorLine(r.bodyText)
      return { ...failed, status: r.status, ms, ...(errLine ? { err: errLine } : {}), calls }
    }
    rejectedPadTokens.push(padTokens)
  }
  // 全档被拒/头超时（连 8k 下限都不过）：声明值严重虚高或服务异常——能力结论而非故障（请求都跑通了），
  // 归 degraded + advisory 供人复核（与 P13「不支持是结论不判死」同口径）
  return {
    state: 'degraded',
    status: lastStatus,
    ms,
    err: t(
      '探针 ctx 全档垫包未通过（最低档 8000 tokens 亦被拒或头超时）：声明上下文档位不可信或服务异常，人工核对模型规格与上游配额',
      'Probe ctx failed at every tier (even the 8000-token floor was rejected or header-timed out): the declared context tier is untrustworthy or the service is abnormal; verify the model spec and upstream quota manually'
    ),
    calls,
    advisory: { claim, bound_tokens: null, tier_tokens: null, claim_verified: false, rejected_pad_tokens: [...rejectedPadTokens] } satisfies CtxAdvisory,
  }
}
