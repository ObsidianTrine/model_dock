// diff.ts — 模型元数据差异检测器 + 提案生成（spec model-meta-evolution 任务 4，design §2.5）。
// 每日对账（scheduler 24h 维护 tick 一行挂载，sweepStaleVerdicts 同款先例）：对用户配置面内的
// 每个 (provider, model) 做「内置表+预设 vs models.dev 目录 vs 探针实测/沉淀」字段级三方比对，
// 差异产出确定性 id 的提案 JSON 落 ~/.modeldock/evolution/proposals/<id>.json。
// 噪声三闸（R3.2）：① 同字段已有未决提案不重复提；② 距上次同字段提案 <14 天字段级冷却；
// ③ (provider, model, 字段, 旧值, 新值) 曾被拒绝 → 永不再提 + 该字段值已沉淀即静默。
// 审阅端（evolve CLI approve/reject/prune，任务 5）消费本模块导出的读写助手；approve 元数据类
// → L4 沉淀层 ~/.modeldock/model-meta.json。写盘一律 atomicWrite + withFileLock（R1.5 既有纪律）。

import fs from 'node:fs'
import path from 'node:path'
import { atomicWrite, ensureDir, sha256, withFileLock } from '../util/fsx.js'
import { evolutionProposalsDir, evolutionStatePath, modelMetaPath } from '../util/paths.js'
import { knownModelMeta, saneCapabilities, saneContextWindow, type KnownMeta } from '../providers/known.js'
import { catalogModelMeta, type CatalogEntry } from '../providers/catalog.js'
import { probeCapabilityView, probeContextWindowView, type ProbeCapabilityView } from '../gateway/probe/verdict.js'
import type { GatewayRuntime } from '../gateway/state/types.js'

// ---------------------------------------------------------------- 配置门

/** [evolve] 配置段门控读面：正式 EvolveConfig 类型随 config 段任务落地，此处按 design §2.3
 *  钉死的字段名窄读（enabled 总闸），避免与并行任务在 config/types.ts 上的同址冲突 */
interface EvolveGateConfig {
  enabled?: boolean | 'confirm'
}

/** R3.3：enabled === false（显式关）时检测器零读零写、无后台活动；confirm（缺省）与 true 均开 */
function evolveEnabled(cfg: object): boolean {
  return (cfg as { evolve?: EvolveGateConfig })?.evolve?.enabled !== false
}

// ---------------------------------------------------------------- 提案 schema（design §2.5 统一形态）

export type EvolveProposalField = 'context_window' | 'max_output' | 'capabilities'
export type EvolveProposalAction = 'settle' | 'preset'
export type EvolveProposalSeverity = 'info' | 'warn'

export interface EvolutionProposal {
  /** 确定性 id：sha256(provider+model+field+旧值摘要+新值摘要) 前 16 位十六进制 */
  id: string
  field: EvolveProposalField
  provider: string
  model: string
  /** 旧值 = 内置表（预设+EXTRA+推断规则）现值；无 = null（缺失补全类） */
  old_value: number | string[] | null
  new_value: number | string[]
  /** 新值来源：'models.dev'（目录）/ 'probe'（探针实测，7 天保鲜内） */
  source: string
  /** 提案创建时刻（epoch ms） */
  at: number
  /** probe 实测冲突 = warn；目录对账差异 = info */
  severity: EvolveProposalSeverity
  /** 审阅动作：settle = approve 后固化进 L4 沉淀层；preset 保留给预设字段修正类（后续任务） */
  action: EvolveProposalAction
}

// ---------------------------------------------------------------- 沉淀层读面（L4 model-meta.json，design §2.2 schema）

export interface SedimentFieldValue {
  v: number | string[]
  source: string
  at: number
}

export interface SedimentEntry {
  context_window?: SedimentFieldValue
  capabilities?: SedimentFieldValue
  updated_at?: number
}

export interface SedimentFile {
  version: number
  entries: Record<string, Record<string, SedimentEntry>>
  updated_at?: number
}

/** 沉淀字段自身 ttl（design §2.2 / R1.3：缺省 90 天，过期不参与解析、由差异检测纳入重验候选） */
export const SEDIMENT_TTL_MS = 90 * 86_400_000

/** 形状校验单字段值：v 类型对得上（数值过边界清洗 / 能力过标记清洗）才算数，非法即丢 */
function sedimentField(raw: unknown): SedimentFieldValue | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const at = typeof r.at === 'number' && Number.isFinite(r.at) ? r.at : undefined
  const source = typeof r.source === 'string' && r.source ? r.source : undefined
  if (at === undefined || source === undefined) return undefined
  const vCtx = saneContextWindow(r.v)
  if (vCtx !== undefined) return { v: vCtx, source, at }
  const vCaps = saneCapabilities(r.v)
  if (vCaps !== undefined) return { v: vCaps, source, at }
  return undefined
}

function sedimentEntry(raw: unknown): SedimentEntry | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const ctx = sedimentField(r.context_window)
  const caps = sedimentField(r.capabilities)
  if (!ctx && !caps) return undefined
  const out: SedimentEntry = { updated_at: typeof r.updated_at === 'number' ? r.updated_at : undefined }
  if (ctx) out.context_window = ctx
  if (caps) out.capabilities = caps
  return out
}

/** 容错读沉淀层：文件缺失/损坏/版本不识别 = 空沉淀零故障降级（R1.4）。只读不写。 */
export function readModelMeta(): SedimentFile {
  let text: string
  try {
    text = fs.readFileSync(modelMetaPath(), 'utf8')
  } catch {
    return { version: 1, entries: {} }
  }
  try {
    const j = JSON.parse(text) as Record<string, unknown>
    if (!j || typeof j !== 'object' || j.version !== 1) return { version: 1, entries: {} }
    const entries: Record<string, Record<string, SedimentEntry>> = {}
    const raw = j.entries
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [pid, models] of Object.entries(raw)) {
        if (!models || typeof models !== 'object' || Array.isArray(models)) continue
        for (const [mid, e] of Object.entries(models)) {
          const se = sedimentEntry(e)
          if (!se) continue
          ;(entries[pid] ??= {})[mid] = se
        }
      }
    }
    const updated = typeof j.updated_at === 'number' ? j.updated_at : undefined
    return { version: 1, entries, ...(updated !== undefined ? { updated_at: updated } : {}) }
  } catch {
    return { version: 1, entries: {} }
  }
}

/** 沉淀字段新鲜判定：有值且未过自身 ttl（90 天）才算「已沉淀」 */
export function freshSediment(f: SedimentFieldValue | undefined, now: number): SedimentFieldValue | undefined {
  if (!f || !Number.isFinite(f.at) || now - f.at >= SEDIMENT_TTL_MS) return undefined
  return f
}

// ---------------------------------------------------------------- 状态账本（冷却 + 拒绝记忆）

export interface RejectedTriple {
  provider: string
  model: string
  field: string
  old: unknown
  new: unknown
  at: number
}

export interface EvolutionState {
  version: 1
  /** 字段级冷却账本：键 = provider␀model␀field，值 = 上次提案时刻（epoch ms） */
  fields: Record<string, number>
  rejected: RejectedTriple[]
}

/** 字段级冷却窗（R3.2：距上次同字段提案 <14 天不重提） */
export const PROPOSAL_COOLDOWN_MS = 14 * 86_400_000

/** 拒绝记忆容量上限（防无限膨胀；FIFO 淘汰最旧） */
const REJECTED_MEM_CAP = 500

function fieldKey(provider: string, model: string, field: string): string {
  return [provider, model, field].join('\u0000')
}

function numOrNull(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/** 容错读状态账本：缺失/损坏 = 空账本零故障降级 */
export function readEvolutionState(): EvolutionState {
  let text: string
  try {
    text = fs.readFileSync(evolutionStatePath(), 'utf8')
  } catch {
    return { version: 1, fields: {}, rejected: [] }
  }
  try {
    const j = JSON.parse(text) as Record<string, unknown>
    const fields: Record<string, number> = {}
    if (j?.fields && typeof j.fields === 'object' && !Array.isArray(j.fields)) {
      for (const [k, v] of Object.entries(j.fields)) {
        const n = numOrNull(v)
        if (n !== undefined) fields[k] = n
      }
    }
    const rejected: RejectedTriple[] = []
    if (Array.isArray(j?.rejected)) {
      for (const r of j.rejected) {
        const rec = r as Record<string, unknown>
        if (typeof rec?.provider !== 'string' || typeof rec?.model !== 'string' || typeof rec?.field !== 'string') continue
        const at = numOrNull(rec?.at)
        if (at === undefined) continue
        rejected.push({ provider: rec.provider, model: rec.model, field: rec.field, old: rec.old, new: rec.new, at })
      }
    }
    return { version: 1, fields, rejected }
  } catch {
    return { version: 1, fields: {}, rejected: [] }
  }
}

function writeStateLocked(state: EvolutionState): Promise<void> {
  return atomicWrite(evolutionStatePath(), JSON.stringify(state, null, 2) + '\n')
}

/** 拒绝记忆入账（evolve CLI reject 调用；三元组 + provider/model 维度，见 NOTES 假设 5）。
 *  withFileLock 与 diff 的提案写盘段同锁串行，跨进程（CLI vs daemon）互斥。 */
export async function recordRejection(
  triple: { provider: string; model: string; field: string; old: unknown; new: unknown },
  now = Date.now()
): Promise<void> {
  await withFileLock(evolutionStatePath() + '.lock', undefined, async () => {
    const st = readEvolutionState()
    st.rejected.push({ provider: triple.provider, model: triple.model, field: triple.field, old: triple.old, new: triple.new, at: now })
    if (st.rejected.length > REJECTED_MEM_CAP) st.rejected = st.rejected.slice(-REJECTED_MEM_CAP)
    await writeStateLocked(st)
  })
}

// ---------------------------------------------------------------- 差异核心

/** 值摘要（确定性 id 与等值比较共用）：数组排序后 JSON 化，数值直取 */
function valueDigest(v: unknown): string {
  return JSON.stringify(Array.isArray(v) ? [...v].sort() : v ?? null)
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return valueDigest(a) === valueDigest(b)
}

function proposalId(provider: string, model: string, field: string, old: unknown, nw: unknown): string {
  return sha256([provider, model, field, valueDigest(old), valueDigest(nw)].join('\u0000')).slice(0, 16)
}

function builtinValue(builtin: KnownMeta | undefined, field: EvolveProposalField): number | string[] | undefined {
  return field === 'capabilities' ? builtin?.capabilities : builtin?.[field]
}

/** 候选新值（优先级：探针实测 > models.dev 目录；沉淀值不产候选——已沉淀即静默，见闸 ③）：
 *  数值字段目录有即候选；capabilities 只有探针层表态（含 []=实测明确无，短路内置表）才候选 */
function candidateForField(
  field: EvolveProposalField,
  cat: CatalogEntry | undefined,
  probe: ProbeCapabilityView | undefined,
  /** ctx 实测档位（probeContextWindowView 派生，ctx-window-diff-leg）：档位验证的通过上界 */
  probeCtx?: { context_window: number; at: number }
): { value: number | string[]; source: string; severity: EvolveProposalSeverity; action: EvolveProposalAction } | undefined {
  if (field === 'capabilities') {
    if (!probe) return undefined
    return { value: probe.capabilities, source: 'probe', severity: 'warn', action: 'settle' }
  }
  if (field === 'context_window' && probeCtx) {
    // ctx 实测腿：档位验证通过上界有实测背书（垫包真探过），与目录候选同级入对账——
    // 实测值与内置表不同即出提案（warn 冲突级：数字有分歧，需人工裁决）
    return { value: probeCtx.context_window, source: 'probe:ctx', severity: 'warn', action: 'settle' }
  }
  const v = field === 'context_window' ? cat?.context_window : cat?.max_output
  if (typeof v !== 'number') return undefined
  return { value: v, source: 'models.dev', severity: 'info', action: 'settle' }
}

/** 未决提案扫描：proposals/ 目录逐文件读 (provider, model, field)，构成闸 ① 的字段集合 */
function pendingFieldKeys(): Set<string> {
  const out = new Set<string>()
  let names: string[]
  try {
    names = fs.readdirSync(evolutionProposalsDir())
  } catch {
    return out
  }
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    try {
      const p = JSON.parse(fs.readFileSync(path.join(evolutionProposalsDir(), n), 'utf8')) as Record<string, unknown>
      if (typeof p.provider === 'string' && typeof p.model === 'string' && typeof p.field === 'string') {
        out.add(fieldKey(p.provider, p.model, p.field))
      }
    } catch {
      /* 坏文件跳过，不致命 */
    }
  }
  return out
}

function isRejected(state: EvolutionState, provider: string, model: string, field: string, old: unknown, nw: unknown): boolean {
  return state.rejected.some(
    (r) => r.provider === provider && r.model === model && r.field === field && valuesEqual(r.old, old) && valuesEqual(r.new, nw)
  )
}

export interface EvolveDiffResult {
  /** 本轮新落盘的提案（按 provider/model/field 遍历序） */
  created: EvolutionProposal[]
}

/**
 * 每日差异对账入口（scheduler 24h 维护 tick 挂载；CLI/测试亦可直调）。
 * `[evolve].enabled === false`（显式关）时直接返回（零读零写仅限显式关；缺省 confirm 确认模式与 true 均开）。对账范围 = 用户配置面
 * （config.providers[*].models 的 (provider, model) 全集）；config 显式值永不提案（用户意志最高）。
 * 写盘段（提案 JSON + 冷却账本）在 withFileLock 内，与 CLI 审阅端串行。
 */
export async function runEvolveDiff(rt: GatewayRuntime, now = Date.now()): Promise<EvolveDiffResult> {
  if (!evolveEnabled(rt.config)) return { created: [] }
  const cfg = rt.config
  const sediment = readModelMeta()
  const state = readEvolutionState()
  const pending = pendingFieldKeys()
  const created: EvolutionProposal[] = []
  for (const [pid, p] of Object.entries(cfg.providers ?? {})) {
    const models = p.models ?? {}
    for (const mid of Object.keys(models)) {
      const cfgMeta = models[mid]
      const builtin = knownModelMeta(mid)
      const cat = catalogModelMeta(mid, p.base_url)
      const probe = probeCapabilityView(rt, pid, mid, now)
      const probeCtx = probeContextWindowView(rt, pid, mid, now)
      const sedEntry = sediment.entries[pid]?.[mid]
      for (const field of ['context_window', 'max_output', 'capabilities'] as const) {
        if (cfgMeta && cfgMeta[field] !== undefined) continue // 用户显式值：永不提案（意志最高）
        // 闸③后半：已沉淀即静默（max_output 非 design §2.2 沉淀 schema 字段，无静默面）
        const sedField = field === 'context_window' ? sedEntry?.context_window : field === 'capabilities' ? sedEntry?.capabilities : undefined
        if (freshSediment(sedField, now)) continue
        const old = builtinValue(builtin, field) ?? null
        const cand = candidateForField(field, cat, probe, probeCtx ? { context_window: probeCtx.context_window, at: probeCtx.at } : undefined)
        if (!cand || valuesEqual(cand.value, old)) continue
        const key = fieldKey(pid, mid, field)
        if (pending.has(key)) continue // 闸①：同字段未决提案存在
        const last = state.fields[key]
        if (last !== undefined && now - last < PROPOSAL_COOLDOWN_MS) continue // 闸②：14 天字段级冷却
        if (isRejected(state, pid, mid, field, old, cand.value)) continue // 闸③前半：拒绝记忆
        created.push({
          id: proposalId(pid, mid, field, old, cand.value),
          field,
          provider: pid,
          model: mid,
          old_value: old,
          new_value: cand.value,
          source: cand.source,
          at: now,
          severity: cand.severity,
          action: cand.action,
        })
      }
    }
  }
  if (created.length === 0) return { created }
  await withFileLock(evolutionStatePath() + '.lock', undefined, async () => {
    await ensureDir(evolutionProposalsDir())
    const st = readEvolutionState()
    for (const pr of created) {
      await atomicWrite(path.join(evolutionProposalsDir(), `${pr.id}.json`), JSON.stringify(pr, null, 2) + '\n')
      st.fields[fieldKey(pr.provider, pr.model, pr.field)] = pr.at
    }
    await writeStateLocked(st)
  })
  return { created }
}
