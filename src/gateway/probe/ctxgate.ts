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
  /** 三态模式（2026-11-28 缺省开+确认）：'off' = 关（零活动）；'confirm' = 确认模式（缺省）——
   *  读类活动自动跑、花钱动作（ctx 垫包）转待确认；'auto' = 全自动（enabled=true）。 */
  mode: 'off' | 'confirm' | 'auto'
  budgetTokens: number
  ctxMaxRunsPerModel: number
  ctxMaxPadTokens: number
}

/** [evolve] 段解析视图：全字段带缺省（mode 缺省 'confirm'，船东决策「默认开+确认」），取值
 *  语义在此兜底（store 只拦形状）。enabled 布尔兼容：true→auto、false→off、'confirm'→confirm、
 *  不写→confirm。 */
export function evolveGateView(rt: GatewayRuntime): EvolveGateView {
  const e = rt.config.evolve
  const num = (v: number | undefined, def: number): number => (v != null && Number.isFinite(v) && v > 0 ? v : def)
  const raw = e?.enabled
  const mode: EvolveGateView['mode'] = raw === false ? 'off' : raw === true ? 'auto' : 'confirm' // 'confirm' 与不写同路
  return {
    mode,
    budgetTokens: num(e?.budget_tokens, DEFAULT_EVOLVE_BUDGET_TOKENS),
    ctxMaxRunsPerModel: num(e?.ctx_probe_max_runs_per_model, DEFAULT_EVOLVE_CTX_MAX_RUNS_PER_MODEL),
    ctxMaxPadTokens: num(e?.ctx_probe_max_pad_tokens, DEFAULT_EVOLVE_CTX_MAX_PAD_TOKENS),
  }
}

/** 兼容旧消费方的布尔投影（off=false，confirm/auto=true） */
export function evolveEnabledOf(g: EvolveGateView): boolean {
  return g.mode !== 'off'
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
 *  而非让用户去调 [probe] 段——额度不同源，修复入口必须不同。
 *  确认模式（mode='confirm'，缺省）：闸全过时返回 'pending-confirm' 而非放行——ctx 是花钱动作，
 *  转待确认（engine 记 pending 事件 + 控制台弹窗，用户确认后以 confirmOverride 放行，见
 *  ctxPendingConfirm）；'off' 才返回 'evolve-disabled'。
 *  确认放行（ctxIsConfirmed，30 分钟内）只豁免 pending-confirm 这一档：off/钳/预算/次数判定
 *  无条件保留——人工拍板的是「这次垫包花费」，不是「无视一切护栏」（review 2026-11-30 P0）。 */
export type CtxGateReason = 'evolve-disabled' | 'no-claim' | 'ctx-clamp' | 'evolve-budget-exhausted' | 'run-limit' | 'pending-confirm'

export function ctxDispatchGate(
  rt: GatewayRuntime,
  providerId: string,
  model: string,
  entries: readonly ProbeLedgerEntry[],
  monthKey = probeMonthKey()
): CtxGateReason | undefined {
  const g = evolveGateView(rt)
  if (g.mode === 'off') return 'evolve-disabled' // 彻底关：零活动（R2.3）——确认放行也不豁免
  const ladder = ctxLadderTokens(ctxClaimTokens(rt, providerId, model))
  if (ladder.length === 0) return 'no-claim' // 无声明档位：无从验证
  if (ctxPadTarget(ladder[0]) > g.ctxMaxPadTokens) return 'ctx-clamp' // 首档垫包超硬钳：不发请求（R2.2）——同上不豁免
  const usage = ctxMonthUsage(entries, monthKey)
  if (usage.spend >= g.budgetTokens) return 'evolve-budget-exhausted' // 独立月预算耗尽（ctx 专属 skip 词）——同上不豁免
  const runs = usage.runsByModel[`${providerId}\u0000${model}`] ?? 0
  if (runs >= g.ctxMaxRunsPerModel) return 'run-limit' // 月度次数闸（条目粒度，保守从紧）——同上不豁免
  if (g.mode === 'confirm') return ctxIsConfirmed(rt, providerId, model) ? undefined : 'pending-confirm' // 确认模式：已拍板放行，否则转待确认（缺省行为）
  return undefined // auto：放行
}

// ---------------------------------------------------------------- 待确认层（confirm 模式）

/** 待确认条目（confirm 模式下 ctx 转待确认的落点）：id 确定性生成（provider\0model 维度——
 *  同模型重复转待确认覆盖同条目，不堆积），at 为最近一次产生时刻，过期 30 分钟自动清理。 */
export interface CtxPendingConfirm {
  provider: string
  model: string
  /** 预估 tokens（首档垫包目标，供弹窗成本知情确认） */
  estimate: number
  at: number
}

const CTX_PENDING_TTL_MS = 30 * 60_000

/** 待确认 id（provider\0model 的短哈希形）：确定性——同模型覆盖不堆积 */
export function ctxPendingId(provider: string, model: string): string {
  const k = `${provider}\u0000${model}`
  let h = 0
  for (let i = 0; i < k.length; i++) h = (h * 31 + k.charCodeAt(i)) | 0
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** 记一条待确认（engine 闸遇 pending-confirm 时调用；同模型覆盖写，30 分钟 TTL 由清扫兜底） */
export function ctxPendingConfirmAdd(rt: GatewayRuntime, providerId: string, model: string, estimate: number, now = Date.now()): string {
  if (!rt.ctxPendingConfirms) rt.ctxPendingConfirms = new Map()
  const id = ctxPendingId(providerId, model)
  rt.ctxPendingConfirms.set(id, { provider: providerId, model, estimate, at: now })
  return id
}

/** 用户确认放行：从待确认表移除并返回条目（undefined = 已过期/不存在）；放行标记进
 *  ctxConfirmedAt（engine 派发期复核读它放行单次运行，30 分钟内有效防无限重放）。 */
export function ctxPendingConfirmTake(rt: GatewayRuntime, id: string, now = Date.now()): CtxPendingConfirm | undefined {
  const e = rt.ctxPendingConfirms?.get(id)
  if (!e || !rt.ctxPendingConfirms) return undefined
  rt.ctxPendingConfirms.delete(id)
  if (now - e.at > CTX_PENDING_TTL_MS) return undefined // 陈旧确认单：拒绝执行（弹窗挂太久）
  ctxMarkConfirmed(rt, e.provider, e.model, now)
  return e
}

/** 显式放行标记：人工已当场拍板该 (provider, model) 的 ctx 垫包花费，30 分钟内放行
 *  （engine 计划期/派发期双复核读它）。两个确认入口同源共用：面板待确认单批准
 *  （ctxPendingConfirmTake）+ probe/run 二段（弹层/CLI 已带 confirmToken——
 *  当场点过「确认花费」的人不该再被转去别处批第二次，待确认单只留给无人在场的自动触发）。 */
export function ctxMarkConfirmed(rt: GatewayRuntime, providerId: string, model: string, now = Date.now()): void {
  if (!rt.ctxConfirmedAt) rt.ctxConfirmedAt = new Map()
  rt.ctxConfirmedAt.set(`${providerId}\u0000${model}`, now)
}

/** 该 (provider, model) 最近 30 分钟内是否已有确认放行（engine 派发期复核） */
export function ctxIsConfirmed(rt: GatewayRuntime, providerId: string, model: string, now = Date.now()): boolean {
  const at = rt.ctxConfirmedAt?.get(`${providerId}\u0000${model}`)
  return at != null && now - at <= CTX_PENDING_TTL_MS
}

/** 清扫过期待确认（scheduler 每日 tick 或读面顺带调用；返回清理数） */
export function ctxPendingConfirmSweep(rt: GatewayRuntime, now = Date.now()): number {
  const m = rt.ctxPendingConfirms
  if (!m) return 0
  let n = 0
  for (const [k, v] of m) {
    if (now - v.at > CTX_PENDING_TTL_MS) {
      m.delete(k)
      n++
    }
  }
  return n
}
