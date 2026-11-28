// ctxgate.ts — ctx 探针三闸与档位阶梯（model-meta-evolution 任务 2）。
// ctx 是全家族成本最高的探针（单次垫包 ≈声明值×90%，可达十万 token 量级），派发前过三道闸
// （design §2.3/§2.4，requirements R2.2/R2.3）：任一触发即 skip 留痕、零上游请求——
//   ① [evolve].enabled 总闸（opt-in，缺省关）：关 = 零请求；
//   ② 声明档位缺失无从验证（skip no-claim）、首档垫包超 [evolve].ctx_probe_max_pad_tokens 硬钳
//      （skip ctx-clamp，R2.2「不发请求」字面口径）；
//   ③ [evolve].budget_tokens 独立月预算 + ctx_probe_max_runs_per_model 月度次数闸：记账复用
//      ledger.ts 同一探针账本文件、按 probe_id=ctx 过滤核算，额度与 [probe].budget 完全独立
//      （互不挤占的双向语义：engine 侧 [probe] 预算核算也剔除 ctx 条目，见 engine.ts）。
// 次数口径说明：账本条目粒度 = 单次上游调用（无 run id），次数闸按条目数核算——降档重试的
// 每次调用都计次，保守从紧（一次 K 档降档运行最多耗 K 次额度），防止大垫包重试绕闸。
// 本文件零异步（账本条目由 engine 传入）：闸门判定是纯函数，engine 计划期一次读账本、
// 逐单元同步过闸，skip 归因落在引擎的 skipped[] 留痕面；engine 另持 in-run 工作副本
// （ledgerLive）在派发期对 ctx 单元复核本闸，同轮前序单元烧掉的额度即时生效。

import { resolveModelMeta } from '../../providers/resolve.js'
import {
  DEFAULT_EVOLVE_BUDGET_TOKENS,
  DEFAULT_EVOLVE_CTX_MAX_PAD_TOKENS,
  DEFAULT_EVOLVE_CTX_MAX_RUNS_PER_MODEL,
} from '../../config/types.js'
import { probeMonthKey } from './ledger.js'
import type { ProbeLedgerEntry } from './ledger.js'
import { CTX_PROBE_ID } from './registry.js'
import type { GatewayRuntime } from '../state/types.js'

/** ctx 探针 id：单一事实在 registry.ts（ledger 预算读数同样消费它），此处再导出保既有引用路径 */
export { CTX_PROBE_ID } from './registry.js'

/** 降档阶梯 = 声明值的分数（design §2.4：首档 1×claim，此后 1/2、1/4、1/8、1/16，最多 K=4 档降档） */
export const CTX_LADDER_FRACTIONS: readonly number[] = [1, 1 / 2, 1 / 4, 1 / 8, 1 / 16]
/** 阶梯下限封底（design §2.4：8k 下限） */
export const CTX_LADDER_MIN_TOKENS = 8_000
/** 垫包目标 = 档位 × 90%（design §2.4 ≈claim×90%：贴边留余量，防恰好等于边界的上游误拒） */
export const CTX_PAD_RATIO = 0.9
/** 垫料 token 估算系数（≈4 字符/token：P13_PADDING 同款英文行经验值） */
export const CTX_CHARS_PER_TOKEN = 4

export interface EvolveGateView {
  enabled: boolean
  budgetTokens: number
  ctxMaxRunsPerModel: number
  ctxMaxPadTokens: number
}

/** [evolve] 段解析视图：全字段带缺省（总闸缺省关），取值语义在此兜底（store 只拦形状）。 */
export function evolveGateView(rt: GatewayRuntime): EvolveGateView {
  const e = rt.config.evolve
  const num = (v: number | undefined, def: number): number => (v != null && Number.isFinite(v) && v > 0 ? v : def)
  return {
    enabled: e?.enabled === true,
    budgetTokens: num(e?.budget_tokens, DEFAULT_EVOLVE_BUDGET_TOKENS),
    ctxMaxRunsPerModel: num(e?.ctx_probe_max_runs_per_model, DEFAULT_EVOLVE_CTX_MAX_RUNS_PER_MODEL),
    ctxMaxPadTokens: num(e?.ctx_probe_max_pad_tokens, DEFAULT_EVOLVE_CTX_MAX_PAD_TOKENS),
  }
}

/** 声明档位（resolve 五级链头三层：config 显式 > 内置表 > models.dev 目录；config 显式值也是
 *  「声明」，同样值得实证）。无声明返回 undefined——无从验证，派发闸 skip no-claim。 */
export function ctxClaimTokens(rt: GatewayRuntime, providerId: string, model: string): number | undefined {
  const p = rt.config.providers[providerId]
  if (!p) return undefined
  const v = resolveModelMeta(model, p.models?.[model], { baseUrl: p.base_url })?.context_window
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined
}

/** 档位阶梯（token 数）：声明值 × 分数、8k 封底、去重保序。声明缺失/非法 → 空数组（调用方 skip）。 */
export function ctxLadderTokens(claim: number | undefined): number[] {
  if (claim == null || !Number.isFinite(claim) || claim <= 0) return []
  const out: number[] = []
  for (const f of CTX_LADDER_FRACTIONS) {
    const tier = Math.max(CTX_LADDER_MIN_TOKENS, Math.floor(claim * f))
    if (!out.includes(tier)) out.push(tier)
  }
  return out
}

/** 某档位的垫包 token 目标（≈档位 × 90%，向下取整） */
export function ctxPadTarget(tierTokens: number): number {
  return Math.max(1, Math.floor(tierTokens * CTX_PAD_RATIO))
}

/** 垫包字符串（复用 P13_PADDING 同款积木行）：按目标 token 数 × 4 字符/token 折算字符数、
 *  整行重复拼装。上取整保证不欠垫（少一行可能掉到闸下）。 */
export function ctxPadText(paddingLine: string, padTokens: number): string {
  const chars = Math.max(paddingLine.length, Math.ceil(padTokens * CTX_CHARS_PER_TOKEN))
  const lines = Math.ceil(chars / paddingLine.length)
  return paddingLine.repeat(lines)
}

/** ctx 当月账本读数（按 probe_id=ctx 过滤核算）：spend = 实际 tokens 合计（独立预算闸的计数），
 *  runsByModel = 每 (provider, model) 的调用次数（次数闸的计数，键 provider\0model）。 */
export interface CtxMonthUsage {
  spend: number
  runsByModel: Record<string, number>
}

export function ctxMonthUsage(entries: readonly ProbeLedgerEntry[], monthKey = probeMonthKey()): CtxMonthUsage {
  let spend = 0
  const runsByModel: Record<string, number> = {}
  for (const e of entries) {
    if (e.probe_id !== CTX_PROBE_ID) continue
    if (probeMonthKey(new Date(e.ts)) !== monthKey) continue
    spend += e.tokens
    const k = `${e.provider}\u0000${e.model}`
    runsByModel[k] = (runsByModel[k] ?? 0) + 1
  }
  return { spend, runsByModel }
}

/** 派发闸裁决（engine 计划期逐 ctx 单元调用；返回 undefined = 放行）。逐闸顺序：总闸 → 声明档位
 *  → 硬钳 → 独立预算 → 次数；reason 与引擎 ProbeSkipReason 同名。独立预算耗尽用 ctx 专属词
 *  evolve-budget-exhausted（不复用 [probe] 的 budget-exhausted）：文案要指向 [evolve].budget_tokens
 *  而非让用户去调 [probe] 段——额度不同源，修复入口必须不同。 */
export type CtxGateReason = 'evolve-disabled' | 'no-claim' | 'ctx-clamp' | 'evolve-budget-exhausted' | 'run-limit'

export function ctxDispatchGate(
  rt: GatewayRuntime,
  providerId: string,
  model: string,
  entries: readonly ProbeLedgerEntry[],
  monthKey = probeMonthKey()
): CtxGateReason | undefined {
  const g = evolveGateView(rt)
  if (!g.enabled) return 'evolve-disabled' // 总闸关：零请求（R2.3）
  const ladder = ctxLadderTokens(ctxClaimTokens(rt, providerId, model))
  if (ladder.length === 0) return 'no-claim' // 无声明档位：无从验证
  if (ctxPadTarget(ladder[0]) > g.ctxMaxPadTokens) return 'ctx-clamp' // 首档垫包超硬钳：不发请求（R2.2）
  const usage = ctxMonthUsage(entries, monthKey)
  if (usage.spend >= g.budgetTokens) return 'evolve-budget-exhausted' // 独立月预算耗尽（ctx 专属 skip 词）
  const runs = usage.runsByModel[`${providerId}\u0000${model}`] ?? 0
  if (runs >= g.ctxMaxRunsPerModel) return 'run-limit' // 月度次数闸（条目粒度，保守从紧）
  return undefined
}
