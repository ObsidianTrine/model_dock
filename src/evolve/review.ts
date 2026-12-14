// review.ts — 元数据提案审阅端：固化（approve）/ 拒绝（reject）/ 列表 / 清理（prune）共享读写层。
// spec model-meta-evolution：design §2.1「CLI 与控制台面板同一套提案队列/同一固化函数，两端只是
// 视图」——本模块就是那个「同一函数」：Web 端点（src/gateway/routes/evolve.ts）与 CLI
// （src/cli/evolve.ts，任务 5）都只做各自壳层，审阅语义全部收敛在此，杜绝双入口各自为政。
// 提案 JSON / 状态账本（state.json）/ 沉淀层（model-meta.json）的文件格式与 src/evolve/diff.ts
// （任务 4 差异检测器）逐字段对齐：diff 产提案落 proposals/，本模块消费同一目录并把裁决结果
// 写回 state.json（拒绝记忆，闸 ③ 的读面）与 L4 model-meta.json（沉淀，闸 ③「已沉淀即静默」）。
// 写纪律（R1.5 既有纪律）：withFileLock 串行（CLI 与 daemon 跨进程互斥）+ atomicWrite；事件留痕
// events.jsonl（design §2.5）；损坏文件一律容错降级零故障（R1.4 同款口径）。

import fs from 'node:fs'
import path from 'node:path'
import { appendLine, atomicWrite, ensureDir, withFileLock } from '../util/fsx.js'
import { evolutionDir, evolutionEventsPath, evolutionProposalsDir, evolutionStatePath, modeldockDir, modelMetaPath, presetsJsonPath, presetsLockPath } from '../util/paths.js'
import { saneCapabilities, saneContextWindow } from '../providers/known.js'
import { reloadPresets, validateUserPresetEntries } from '../presets/data.js'
import { snapshot } from '../backup/snapshot.js'
import { t } from '../util/i18n.js'

// ---------------------------------------------------------------- 提案 schema（与 diff.ts 同形）

export type EvolveProposalField = 'context_window' | 'max_output' | 'capabilities' | 'preset'
export type EvolveProposalAction = 'settle' | 'preset'
export type EvolveProposalSeverity = 'info' | 'warn'

export interface EvolutionProposal {
  /** 确定性 id：sha256(provider+model+field+旧值摘要+新值摘要) 前 16 位（diff.ts proposalId 同式） */
  id: string
  field: EvolveProposalField
  provider: string
  model: string
  /** 旧值 = 内置表/现有预设现值；无 = null（缺失补全类）；preset 类 = 现有预设条目对象或 null */
  old_value: number | string[] | Record<string, unknown> | null
  /** 新值：元数据字段 = 数值/能力标记数组；preset 类 = 完整预设条目对象（approve 过校验后写 presets.json） */
  new_value: number | string[] | Record<string, unknown>
  /** 新值来源：'models.dev'（目录对账）/ 'probe'（探针实测） */
  source: string
  /** 提案创建时刻（epoch ms） */
  at: number
  severity: EvolveProposalSeverity
  /** settle = approve 后固化进 L4 沉淀层；preset = 预设字段修正类（diff 侧暂未产出，见 approveEvolveProposal） */
  action: EvolveProposalAction
}

/** 提案 JSON 容错解析：形状对得上才算数（字段逐个窄读校验，非法即丢）——proposals/ 目录
 *  可能混入半截写/手改文件，审阅端读面必须零故障。 */
function parseProposal(raw: unknown): EvolutionProposal | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' && /^[0-9a-f]{1,64}$/.test(r.id) ? r.id : undefined
  const field =
    r.field === 'context_window' || r.field === 'max_output' || r.field === 'capabilities' || r.field === 'preset'
      ? r.field
      : undefined
  const provider = typeof r.provider === 'string' && r.provider ? r.provider : undefined
  const model = typeof r.model === 'string' && r.model ? r.model : undefined
  const source = typeof r.source === 'string' && r.source ? r.source : undefined
  const at = typeof r.at === 'number' && Number.isFinite(r.at) ? r.at : undefined
  const severity = r.severity === 'warn' ? 'warn' : r.severity === 'info' ? 'info' : undefined
  const action = r.action === 'settle' || r.action === 'preset' ? r.action : undefined
  const isVal = (v: unknown): boolean => typeof v === 'number' || Array.isArray(v)
  const isObj = (v: unknown): boolean => !!v && typeof v === 'object' && !Array.isArray(v)
  if (!id || !field || !provider || !model || !source || at === undefined || !severity || !action) return undefined
  // preset 类（预设修正）：new_value = 完整预设条目对象，进审阅面只做形状检查，
  // 值域合法性（缺 id 等）留给 approve 侧 validateUserPresetEntries 给可操作报错
  let newValue: number | string[] | Record<string, unknown>
  if (field === 'preset') {
    if (action !== 'preset' || !isObj(r.new_value)) return undefined
    newValue = r.new_value as Record<string, unknown>
  } else {
    if (action === 'preset') return undefined
    if (!isVal(r.new_value)) return undefined
    if (r.old_value !== null && !isVal(r.old_value)) return undefined
    // new_value 值域清洗（同沉淀字段口径）：数值过 saneContextWindow / 能力过 saneCapabilities，
    // 历史遗留脏值不进审阅面
    if (typeof r.new_value === 'number') {
      const v = field === 'capabilities' ? undefined : saneContextWindow(r.new_value)
      if (v === undefined) return undefined
      newValue = v
    } else {
      if (field !== 'capabilities') return undefined
      const v = saneCapabilities(r.new_value)
      if (v === undefined) return undefined
      newValue = v
    }
  }
  return { id, field, provider, model, old_value: r.old_value as EvolutionProposal['old_value'], new_value: newValue, source, at, severity, action }
}

/** 读单个提案文件；缺失/损坏/形状非法 = undefined（零故障，调用方给可操作报错） */
export function readEvolutionProposalFile(id: string): EvolutionProposal | undefined {
  if (!/^[0-9a-f]{1,64}$/.test(id)) return undefined
  let text: string
  try {
    text = fs.readFileSync(path.join(evolutionProposalsDir(), `${id}.json`), 'utf8')
  } catch {
    return undefined
  }
  try {
    return parseProposal(JSON.parse(text))
  } catch {
    return undefined
  }
}

/** 未决提案清单：proposals/ 目录逐文件容错读，坏文件跳过不致命；排序 = warn 优先、新在前
 *  （审阅面「坏消息与新鲜度优先」，与日志表 newest-first 心智一致）。 */
export function listEvolutionProposals(): EvolutionProposal[] {
  let names: string[]
  try {
    names = fs.readdirSync(evolutionProposalsDir())
  } catch {
    return []
  }
  const out: EvolutionProposal[] = []
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    try {
      const p = parseProposal(JSON.parse(fs.readFileSync(path.join(evolutionProposalsDir(), n), 'utf8')))
      if (p) out.push(p)
    } catch {
      /* 坏文件跳过，不致命 */
    }
  }
  out.sort((a, b) => (a.severity === b.severity ? b.at - a.at : a.severity === 'warn' ? -1 : 1))
  return out
}

// ---------------------------------------------------------------- 事件留痕（events.jsonl，design §2.5）

interface EvolveEvent {
  ts: string
  op: 'approve' | 'reject' | 'prune'
  id: string
  provider: string
  model: string
  field: string
  value?: unknown
}

async function appendEvolveEvent(e: Omit<EvolveEvent, 'ts'>): Promise<void> {
  try {
    await ensureDir(evolutionDir())
    appendLine(evolutionEventsPath(), JSON.stringify({ ts: new Date().toISOString(), ...e }))
  } catch {
    /* 留痕失败不影响主流程 */
  }
}

// ---------------------------------------------------------------- 状态账本（拒绝记忆，与 diff.ts 同格式）

interface RejectedTriple {
  provider: string
  model: string
  field: string
  old: unknown
  new: unknown
  at: number
}

interface EvolutionState {
  version: 1
  /** 字段级冷却账本：键 = provider␀model␀field，值 = 上次提案时刻（diff.ts 读写同一文件） */
  fields: Record<string, number>
  rejected: RejectedTriple[]
}

/** 拒绝记忆容量上限（与 diff.ts REJECTED_MEM_CAP 同值：FIFO 淘汰最旧，防无限膨胀） */
const REJECTED_MEM_CAP = 500

/** 容错读状态账本：缺失/损坏 = 空账本零故障降级（与 diff.ts readEvolutionState 同口径） */
function readEvolutionState(): EvolutionState {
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
        if (typeof v === 'number' && Number.isFinite(v)) fields[k] = v
      }
    }
    const rejected: RejectedTriple[] = []
    if (Array.isArray(j?.rejected)) {
      for (const r of j.rejected) {
        const rec = r as Record<string, unknown>
        if (typeof rec?.provider !== 'string' || typeof rec?.model !== 'string' || typeof rec?.field !== 'string') continue
        if (typeof rec?.at !== 'number' || !Number.isFinite(rec.at)) continue
        rejected.push({ provider: rec.provider, model: rec.model, field: rec.field, old: rec.old, new: rec.new, at: rec.at })
      }
    }
    return { version: 1, fields, rejected }
  } catch {
    return { version: 1, fields: {}, rejected: [] }
  }
}

async function recordRejectionLocked(st: EvolutionState, triple: RejectedTriple): Promise<void> {
  st.rejected.push(triple)
  if (st.rejected.length > REJECTED_MEM_CAP) st.rejected = st.rejected.slice(-REJECTED_MEM_CAP)
  await atomicWrite(evolutionStatePath(), JSON.stringify(st, null, 2) + '\n')
}

// ---------------------------------------------------------------- 沉淀层写面（L4 model-meta.json，design §2.2）

/** approve（settle 类）固化：把提案新值写进 L4 model-meta.json 的 (provider, model, field) 槽位。
 *  schema v1：entries[provider][model][field] = { v, source, at }；withFileLock + atomicWrite；
 *  写前无快照义务（独立新文件，条目级删除即回滚 = 把该槽位删掉再存，回滚面在文件本身）。 */
async function settleLocked(provider: string, model: string, field: 'context_window' | 'capabilities', value: number | string[], source: string, at: number): Promise<void> {
  const fp = modelMetaPath()
  let doc: { version: number; entries: Record<string, Record<string, Record<string, unknown>>>; updated_at?: number }
  try {
    const j = JSON.parse(fs.readFileSync(fp, 'utf8')) as typeof doc
    doc = j && j.version === 1 && j.entries && typeof j.entries === 'object' && !Array.isArray(j.entries)
      ? j
      : { version: 1, entries: {} }
  } catch {
    doc = { version: 1, entries: {} }
  }
  const entry = ((doc.entries[provider] ??= {})[model] ??= {})
  entry[field] = { v: value, source, at }
  entry.updated_at = at
  doc.updated_at = at
  await atomicWrite(fp, JSON.stringify(doc, null, 2) + '\n')
}

// ---------------------------------------------------------------- 审阅动作（「同一固化/拒绝函数」本体）

/** approve（preset 类）固化：预设条目过 validateUserPresetEntries 校验后并入 presets.json
 *  （同名 id 覆盖、新 id 追加；R4.2「人工批准 = 用户意志执行」——本函数只在人审 approve 后被调，
 *  机器写路径永不直写 presets.json）。现有文件保真读入（顶层非法/读取失败抛可操作报错，不覆盖
 *  用户手写文件）；写前快照到 backups/config/（sync import 同款，失败不阻断）；成功后
 *  reloadPresets() 令本进程（daemon 端点路径）即时生效，CLI 进程退出即散、重启网关兜底。 */
async function settlePresetLocked(rawEntry: Record<string, unknown>): Promise<void> {
  const fp = presetsJsonPath()
  // 读改写全程持 presets 统一锁（presetsLockPath，与同步整包/追加导入同锁互斥）：
  // 本函数此前只持 evolve 锁，与同步导入并发时读-写窗口互相顶掉、预设无声丢失（review 2026-12-14 P2）。
  // evolve 锁在外层、presets 锁在内层（全仓唯一嵌套方向），无反向序无死锁面
  await withFileLock(presetsLockPath(), undefined, async () => {
    let cur: unknown[] | undefined
    try {
      const doc: unknown = JSON.parse(fs.readFileSync(fp, 'utf8'))
      if (Array.isArray(doc)) cur = doc
      else if (doc !== null && typeof doc === 'object' && Array.isArray((doc as Record<string, unknown>).presets)) {
        cur = (doc as Record<string, unknown>).presets as unknown[]
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') cur = []
    }
    if (cur === undefined) {
      throw new Error(
        t(
          '自定义预设 {file} 格式错误：顶层应为数组，或 { "presets": [...] }（先修复或删除该文件再批准）',
          'Invalid custom presets file {file}: top level must be an array, or { "presets": [...] } (fix or remove it before approving)',
          { file: fp }
        ),
        { cause: 'presets_invalid' }
      )
    }
    // 提案条目先单条校验（缺 id 等给可操作报错）；失败 = 什么都没发生，提案文件保留待补
    try {
      validateUserPresetEntries([rawEntry], fp)
    } catch (e) {
      throw new Error(t('提案预设条目未通过校验：{err}', 'The proposal preset entry failed validation: {err}', { err: (e as Error).message }), {
        cause: 'invalid_preset',
      })
    }
    const merged = [...cur.filter((x) => (x as { id?: unknown })?.id !== (rawEntry as { id?: unknown }).id), rawEntry]
    // 并入后整体再校验：保证写出的 presets.json 不会成为下次启动的阻断源
    try {
      validateUserPresetEntries(merged, fp)
    } catch (e) {
      throw new Error(
        t('并入后整体校验失败（多为 presets.json 现有条目问题）：{err}', 'Validation failed after merging (usually an existing entry in the presets file): {err}', { err: (e as Error).message }),
        { cause: 'invalid_preset' }
      )
    }
    await ensureDir(modeldockDir())
    if (fs.existsSync(fp)) await snapshot('config', 'pre-evolve-preset', [fp]).catch(() => {})
    await atomicWrite(fp, JSON.stringify(merged, null, 2) + '\n')
  })
  try {
    reloadPresets()
  } catch {
    /* 本进程重载失败不阻断（重启网关兜底） */
  }
}

export interface EvolveDecisionResult {
  proposal: EvolutionProposal
}

/** approve：固化并删除提案文件（动作完成 = 提案离队）。与 daemon 的 diff tick、
 *  CLI 审阅同锁串行（evolutionStatePath().lock，与 diff.ts 写盘段同锁）。 */
export async function approveEvolveProposal(id: string, now = Date.now()): Promise<EvolveDecisionResult> {
  const p = readEvolutionProposalFile(id)
  if (!p) {
    throw new Error(
      t('提案 {id} 不存在或已处理', 'Proposal {id} does not exist or was already handled', { id }),
      { cause: 'not_found' }
    )
  }
  await withFileLock(evolutionStatePath() + '.lock', undefined, async () => {
    await ensureDir(evolutionProposalsDir())
    // 锁内重查存在性（review 2026-11-30 P3·疑似 TOCTOU）：锁外读提案与拿锁之间，diff tick
    // 可能已重建/删除同 id 文件——不重查会把已沉淀差异的提案写回队列（幽灵提案）。
    // 内容仍用锁外读的 p（id 确定性 = 同 id 同内容，无需重读）
    if (!fs.existsSync(path.join(evolutionProposalsDir(), `${p.id}.json`))) {
      throw new Error(
        t('提案 {id} 不存在或已处理', 'Proposal {id} does not exist or was already handled', { id }),
        { cause: 'not_found' }
      )
    }
    if (p.field === 'preset') {
      // 预设修正类（parseProposal 已保证 action=preset）：过校验后写 presets.json（R4.2）
      await settlePresetLocked(p.new_value as Record<string, unknown>)
    } else if (p.field === 'context_window' || p.field === 'capabilities') {
      await settleLocked(p.provider, p.model, p.field, p.new_value as number | string[], p.source, now)
    } else {
      // max_output 不在沉淀 schema（design §2.2 只有 context_window/capabilities）：
      // config 显式值永不提案、内置表随版本，目录差异只入审阅面不落 L4——拒绝即离队
      const st = readEvolutionState()
      await recordRejectionLocked(st, { provider: p.provider, model: p.model, field: p.field, old: p.old_value, new: p.new_value, at: now })
    }
    await fs.promises.rm(path.join(evolutionProposalsDir(), `${p.id}.json`), { force: true })
  })
  void appendEvolveEvent({ op: 'approve', id: p.id, provider: p.provider, model: p.model, field: p.field, value: p.new_value })
  return { proposal: p }
}

/** reject：入拒绝记忆（diff 闸 ③：(字段,旧值,新值) 永不再提）并删除提案文件。 */
export async function rejectEvolveProposal(id: string, now = Date.now()): Promise<EvolveDecisionResult> {
  const p = readEvolutionProposalFile(id)
  if (!p) {
    throw new Error(
      t('提案 {id} 不存在或已处理', 'Proposal {id} does not exist or was already handled', { id }),
      { cause: 'not_found' }
    )
  }
  await withFileLock(evolutionStatePath() + '.lock', undefined, async () => {
    const st = readEvolutionState()
    await recordRejectionLocked(st, { provider: p.provider, model: p.model, field: p.field, old: p.old_value, new: p.new_value, at: now })
    await fs.promises.rm(path.join(evolutionProposalsDir(), `${p.id}.json`), { force: true })
  })
  void appendEvolveEvent({ op: 'reject', id: p.id, provider: p.provider, model: p.model, field: p.field, value: p.new_value })
  return { proposal: p }
}

// ---------------------------------------------------------------- 清理（prune：过期/陈旧提案离队）

/** 提案保留期：超龄未决提案视为过期自动清理（design §2.5「severity 分级 + prune」防提案洪水；
 *  90 天与沉淀字段 ttl 同档——比沉淀还老的目录差异早已失去时效性） */
export const PROPOSAL_RETENTION_MS = 90 * 86_400_000

/** stale 标注阈值（审阅面提示用，R4.1「stale 标注态」）：搁置超 60 天（保留期的 2/3）的提案在
 *  list/show 中标注「已搁置 N 天」，提示可用 prune 清理或尽快裁决——60 天内不标，避免日常噪声 */
export const PROPOSAL_STALE_MS = 60 * 86_400_000

/** prune：删除超龄（>90 天）未决提案；返回清理数。与 approve/reject 同锁串行。 */
export async function pruneEvolveProposals(now = Date.now()): Promise<number> {
  const stale = listEvolutionProposals().filter((p) => now - p.at >= PROPOSAL_RETENTION_MS)
  if (!stale.length) return 0
  await withFileLock(evolutionStatePath() + '.lock', undefined, async () => {
    await ensureDir(evolutionProposalsDir())
    for (const p of stale) {
      await fs.promises.rm(path.join(evolutionProposalsDir(), `${p.id}.json`), { force: true })
      void appendEvolveEvent({ op: 'prune', id: p.id, provider: p.provider, model: p.model, field: p.field })
    }
  })
  return stale.length
}
