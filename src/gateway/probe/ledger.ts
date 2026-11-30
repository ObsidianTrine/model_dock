// ledger.ts — 探针独立账本（provider-probe-suite 任务 1）。
// 探针的花费绝不进真实流量请求日志/usageToday（引擎不调 logRequest，双向隔离），改记独立
// JSONL（logsDir/probe-ledger.jsonl，tag=probe）：八字段条目（probe_id/provider/key 指纹/model/
// 实际 tokens/预估 tokens/耗时/时间戳），每次上游调用一条。预算闸 = 自然月（本地时间）累计
// 实际 tokens 达 [probe].budget_tokens（缺省 2M，2026-11-28 起；控制台探针自耗弹层可改）即硬停——读数只有本文件一个来源，与请求
// 日志零耦合，探针花费永远不会污染燃油账，反之亦然。
// 写盘走 state/logs.appendLog（util/fsx 常驻流池）；读侧先关流再读（缓冲未刷盘会漏最后几条，
// 预算闸读数错漏会直接放行超额探针）。

import fs from 'node:fs'
import path from 'node:path'
import { logsDir } from '../../util/paths.js'
import { localDateStr } from '../../util/time.js'
import { appendLog } from '../state/logs.js'
import { closeAppendStream } from '../../util/fsx.js'
import { CTX_PROBE_ID, PROBE_BUDGET_TOKENS_DEFAULT } from './registry.js'
import type { GatewayRuntime } from '../state/types.js'

export const PROBE_LEDGER_FILE = 'probe-ledger.jsonl'

export interface ProbeLedgerEntry {
  /** tag=probe：探针账本条目标记（与请求日志 LogEntry 的判别字段同思路） */
  tag: 'probe'
  probe_id: string
  provider: string
  /** sha256(key) 前 8 位十六进制（绝不含 key 明文） */
  key_fp: string
  model: string
  /** 实际 tokens（本次上游调用 usage 合计；上游未回 usage 时按 0 记——调用发生本身入账） */
  tokens: number
  /** 预估 tokens（该请求的成本档上限，registry unitTokens） */
  estimated_tokens: number
  ms: number
  ts: string
}

export function recordProbeLedgerEntry(entry: ProbeLedgerEntry): void {
  appendLog(PROBE_LEDGER_FILE, JSON.stringify(entry) + '\n')
}

function isLedgerEntry(e: unknown): e is ProbeLedgerEntry {
  const x = e as ProbeLedgerEntry
  return (
    !!x &&
    x.tag === 'probe' &&
    typeof x.probe_id === 'string' &&
    typeof x.provider === 'string' &&
    typeof x.key_fp === 'string' &&
    typeof x.model === 'string' &&
    typeof x.tokens === 'number' &&
    typeof x.estimated_tokens === 'number' &&
    typeof x.ms === 'number' &&
    typeof x.ts === 'string'
  )
}

/** 读缓存（review 2026-11-30 P2 优化）：一轮 runProbeSuite 会读 2-3 次账本（计划期 +
 *  hProbeRun 前后预算读数），JSONL 全量 parse 随账本线性变慢——按 (mtimeMs,size) 失效，
 *  未变化直接回内存副本（消费方只读不改；写侧 appendLog 刷盘后 stat 变化自然失效）。 */
let ledgerMemo: { key: string; entries: ProbeLedgerEntry[] } | undefined

export async function readProbeLedger(): Promise<ProbeLedgerEntry[]> {
  const full = path.join(logsDir(), PROBE_LEDGER_FILE)
  await closeAppendStream(full)
  let st: fs.Stats
  try {
    st = fs.statSync(full)
  } catch {
    ledgerMemo = undefined
    return []
  }
  const key = `${st.mtimeMs}:${st.size}`
  if (ledgerMemo && ledgerMemo.key === key) return ledgerMemo.entries
  let text: string
  try {
    text = fs.readFileSync(full, 'utf8')
  } catch {
    ledgerMemo = undefined
    return []
  }
  const out: ProbeLedgerEntry[] = []
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    try {
      const e: unknown = JSON.parse(t)
      if (isLedgerEntry(e)) out.push(e)
    } catch {
      /* 坏行跳过：账本是观测面，单行损坏不致命 */
    }
  }
  ledgerMemo = { key, entries: out }
  return out
}

/** 自然月键（本地时间，对齐日志按天落盘口径）：YYYY-MM */
export function probeMonthKey(d: Date = new Date()): string {
  return localDateStr(d).slice(0, 7)
}

/** 月度累计实际 tokens（缺省当月） */
export function probeMonthSpend(entries: ProbeLedgerEntry[], monthKey = probeMonthKey()): number {
  let sum = 0
  for (const e of entries) {
    if (probeMonthKey(new Date(e.ts)) === monthKey) sum += e.tokens
  }
  return sum
}

export interface ProbeMonthBreakdown {
  month: string
  /** 实际 tokens 合计 */
  total: number
  /** 预估 tokens 合计（与实际的差值供对账视图暴露预估偏差，design「成本失控」缓解节） */
  estimated_total: number
  /** 上游调用条目数 */
  requests: number
  /** 按 probe_id 分解的实际 tokens */
  by_probe: Record<string, number>
  /** 按 probe_id 分解的调用次数（账本页分解表列；任务 6 additive，既有字段不动） */
  by_probe_requests: Record<string, number>
}

/** 月度聚合（观测面）：total/by_probe 含全部探针条目（ctx 的真实花费照常入观测——分解表、
 *  趋势曲线都要看到它）。注意与预算口径区分：[probe].budget 的 spent/exhausted 读数只算
 *  非 ctx 条目（见 probeBudgetState），「月度总花费 > 月预算剩余」不矛盾。 */
export function probeMonthBreakdown(entries: ProbeLedgerEntry[], monthKey = probeMonthKey()): ProbeMonthBreakdown {
  const byProbe: Record<string, number> = {}
  const byProbeRequests: Record<string, number> = {}
  let total = 0
  let estimated = 0
  let n = 0
  for (const e of entries) {
    if (probeMonthKey(new Date(e.ts)) !== monthKey) continue
    total += e.tokens
    estimated += e.estimated_tokens
    n++
    byProbe[e.probe_id] = (byProbe[e.probe_id] ?? 0) + e.tokens
    byProbeRequests[e.probe_id] = (byProbeRequests[e.probe_id] ?? 0) + 1
  }
  return { month: monthKey, total, estimated_total: estimated, requests: n, by_probe: byProbe, by_probe_requests: byProbeRequests }
}

/** 趋势月度花费曲线点（provider-probe-suite 任务 14）：单月实际 tokens 合计 + 按探针分解
 *  （口径与 probeMonthBreakdown 完全一致，月键为本地自然月 YYYY-MM）。 */
export interface ProbeTrendMonthPoint {
  month: string
  tokens: number
  by_probe: Record<string, number>
}

/** 近 months 个自然月（含当月、按时间升序）的花费序列：无调用月也出零点（曲线横轴连续）。
 *  months 非法缺省 6、合法值夹紧 1–24（防御式读取，与 probeBudgetTokens 同思路）。 */
export function probeSpendSeries(entries: ProbeLedgerEntry[], months: number, now = new Date()): ProbeTrendMonthPoint[] {
  const n = Number.isFinite(months) ? Math.min(24, Math.max(1, Math.floor(months))) : 6
  const out: ProbeTrendMonthPoint[] = []
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1)
    const bd = probeMonthBreakdown(entries, probeMonthKey(d))
    out.push({ month: bd.month, tokens: bd.total, by_probe: bd.by_probe })
  }
  return out
}

/** [probe].budget_tokens 读取：未配置/非法值（非正数）落缺省（store 校验只拦形状，取值语义在此兜底）。 */
export function probeBudgetTokens(rt: GatewayRuntime): number {
  const n = rt.config.probe?.budget_tokens
  return n != null && Number.isFinite(n) && n > 0 ? n : PROBE_BUDGET_TOKENS_DEFAULT
}

export interface ProbeBudgetState {
  month: string
  budget: number
  spent: number
  remaining: number
  exhausted: boolean
}

/** 月度预算读数（账本全量扫描；探针触发是人工低频动作，不缓存）。spent/exhausted 剔除
 *  probe_id=ctx 条目——ctx 走 [evolve].budget_tokens 独立额度（互不挤占），读数面与引擎
 *  核算（engine.ts 同款过滤）必须同口径，否则 ctx 大垫包会把本读数烧穿、误报「探针硬停」
 *  并连带禁用诊断动作。ctx 自身读数走 ctxgate.ts ctxMonthUsage。 */
export async function probeBudgetState(rt: GatewayRuntime, now = new Date()): Promise<ProbeBudgetState> {
  const budget = probeBudgetTokens(rt)
  const month = probeMonthKey(now)
  const spent = probeMonthSpend(
    (await readProbeLedger()).filter((e) => e.probe_id !== CTX_PROBE_ID),
    month
  )
  return { month, budget, spent, remaining: Math.max(0, budget - spent), exhausted: spent >= budget }
}
