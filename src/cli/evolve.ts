// evolve.ts — modeldock evolve 命令组（model-meta-evolution 任务 5）：实测/目录差异提案的人审面。
// list / show <id> / approve <id> / reject <id> / prune 五个子命令；固化/拒绝语义全部收敛在
// src/evolve/review.ts（与控制台端点同一函数，design §2.1「两端只是视图」，跨进程经
// withFileLock 与 daemon 串行），本文件只做壳层：读配置给总闸引导、渲染五态（空态 / 列表 /
// 详情 / stale 标注 / 错误）、调动作函数并给可操作回显。

import { c, printTable, t } from '../util/index.js'
import {
  approveEvolveProposal,
  listEvolutionProposals,
  pruneEvolveProposals,
  PROPOSAL_STALE_MS,
  readEvolutionProposalFile,
  rejectEvolveProposal,
  type EvolutionProposal,
} from '../evolve/review.js'
import { loadCfg } from './shared.js'

/** 提案不存在/已处理的统一错误（带 hint，顶层出口打「✗ + 提示:」两行式） */
function notFoundError(id: string): Error {
  const e = new Error(t('提案 {id} 不存在或已处理', 'Proposal {id} does not exist or was already handled', { id })) as Error & {
    hint?: string
    cause?: string
  }
  e.hint = t('运行 modeldock evolve list 查看当前待审提案的 id', 'Run "modeldock evolve list" to see pending proposal ids')
  e.cause = 'not_found'
  return e
}

function fieldLabel(f: EvolutionProposal['field']): string {
  switch (f) {
    case 'context_window':
      return t('上下文窗口', 'Context window')
    case 'max_output':
      return t('最大输出', 'Max output')
    case 'preset':
      return t('预设修正', 'Preset fix')
    default:
      return t('能力', 'Capabilities')
  }
}

/** diff 值文本：能力数组顿号连接（空数组 = 实测「明确无」）；preset 类 = 预设 id（详情态另展全文） */
function valueText(field: EvolutionProposal['field'], v: EvolutionProposal['new_value'] | EvolutionProposal['old_value']): string {
  if (v === null || v === undefined) return t('（未声明）', '(unset)')
  if (field === 'capabilities' && Array.isArray(v)) return v.length ? v.join('、') : t('（无标签）', '(no tags)')
  if (field === 'preset' && typeof v === 'object' && !Array.isArray(v)) return String((v as { id?: unknown }).id ?? '?')
  return String(v)
}

function levelText(p: EvolutionProposal): string {
  return p.severity === 'warn' ? t('冲突', 'conflict') : t('信息', 'info')
}

function days(n: number): string {
  return t('{n} 天', '{n}d', { n })
}

/** evolve 模式读数（evolve-confirm-mode 三态）：off/confirm/auto——confirm（缺省）与 auto 都展示
 *  提案队列（confirm 模式待确认花费单在控制台面板看，CLI 进程与网关内存不互通、看不到挂起单） */
async function evolveEnabled(): Promise<boolean> {
  const cfg = await loadCfg()
  return cfg.evolve?.enabled !== false
}

/** modeldock evolve list：列出待审提案（空态 / 列表成功态 / 总闸未开引导；--json 机器可读）。 */
export async function cmdEvolveList(opts: { json?: boolean } = {}): Promise<void> {
  const enabled = await evolveEnabled()
  const proposals = listEvolutionProposals()
  if (opts.json) {
    console.log(JSON.stringify({ enabled, proposals }, null, 2))
    return
  }
  if (!enabled) {
    console.log(
      c.gray(
        t(
          '元数据进化已关闭：在 config.toml [evolve] 段删掉 enabled = false（或设 true）后恢复——缺省为确认模式，读类活动自动跑。',
          'Metadata evolution is off: remove enabled = false from the [evolve] section of config.toml (or set true) to restore — the default confirm mode runs read-only activity automatically.'
        )
      )
    )
  }
  if (proposals.length === 0) {
    console.log(t('无待审提案。', 'No pending proposals.'))
    return
  }
  const now = Date.now()
  printTable(
    proposals.map((p) => ({
      id: p.id,
      level: levelText(p),
      target: `${p.provider}/${p.model}`,
      field: fieldLabel(p.field),
      change: `${valueText(p.field, p.old_value)} → ${valueText(p.field, p.new_value)}`,
      source: p.source,
      age: days(Math.floor((now - p.at) / 86_400_000)),
    })),
    ['id', 'level', 'target', 'field', 'change', 'source', 'age']
  )
  console.log(c.gray(t('详情: modeldock evolve show <id>　批准: modeldock evolve approve <id>　拒绝: modeldock evolve reject <id>', 'Details: modeldock evolve show <id>　Approve: modeldock evolve approve <id>　Reject: modeldock evolve reject <id>')))
}

/** modeldock evolve show <id>：单条提案详情（详情成功态 / stale 标注态 / 不存在错误态）。 */
export async function cmdEvolveShow(id: string, opts: { json?: boolean } = {}): Promise<void> {
  const p = readEvolutionProposalFile(id)
  if (!p) throw notFoundError(id)
  if (opts.json) {
    console.log(JSON.stringify(p, null, 2))
    return
  }
  const age = Date.now() - p.at
  console.log(t('提案 {id}', 'Proposal {id}', { id: p.id }))
  const staleLine =
    age >= PROPOSAL_STALE_MS
      ? c.yellow(t('⚠ 已搁置 {n} 天——超过 90 天未决会被 prune 清理，请尽快裁决', '⚠ Pending for {n} days — proposals left over 90 days are swept by prune; decide soon', { n: Math.floor(age / 86_400_000) }))
      : t('待审', 'pending')
  console.log(t('状态: {s}', 'Status: {s}', { s: staleLine }))
  console.log(t('级别: {s}（{d}）', 'Level: {s} ({d})', { s: levelText(p), d: p.severity === 'warn' ? t('实测与现值不一致', 'probe result disagrees with current value') : t('目录对账差异', 'catalog reconciliation diff') }))
  console.log(t('目标: {provider} / {model}', 'Target: {provider} / {model}', { provider: p.provider, model: p.model }))
  console.log(t('字段: {f}', 'Field: {f}', { f: fieldLabel(p.field) }))
  console.log(t('变化: {a} → {b}', 'Change: {a} → {b}', { a: valueText(p.field, p.old_value), b: valueText(p.field, p.new_value) }))
  if (p.field === 'preset' && typeof p.new_value === 'object' && !Array.isArray(p.new_value)) {
    console.log(t('预设内容:', 'Preset entry:'))
    console.log(c.gray(JSON.stringify(p.new_value, null, 2)))
  }
  console.log(t('来源: {s}　提案时间: {ts}', 'Source: {s}　Proposed at: {ts}', { s: p.source, ts: new Date(p.at).toLocaleString() }))
  console.log(
    c.gray(
      p.field === 'preset'
        ? t('批准后写入 presets.json（同名覆盖/新 id 追加；写前自动快照）。运行中的网关重启后生效。', 'Approving writes presets.json (same-id overwrite / new-id append; snapshot taken first). A running gateway picks it up after restart.')
        : t('批准后固化进本地沉淀层 model-meta.json（实测过期后按此兜底）；批准/拒绝后提案离队。', 'Approving settles the value into the local metadata store model-meta.json (used as fallback after probe results expire); approve/reject removes the proposal from the queue.')
    )
  )
}

/** modeldock evolve approve <id>：固化（元数据类写 L4 沉淀层 / 预设类过校验写 presets.json）。 */
export async function cmdEvolveApprove(id: string): Promise<void> {
  let p: EvolutionProposal
  try {
    p = (await approveEvolveProposal(id)).proposal
  } catch (e) {
    if ((e as { cause?: unknown }).cause === 'not_found') throw notFoundError(id)
    throw e
  }
  if (p.field === 'preset') {
    console.log(t('✓ 预设修正已写入 presets.json：{id}（同名覆盖/新 id 追加，写前已自动快照）', '✓ Preset fix written to presets.json: {id} (same-id overwrite / new-id append; snapshot taken first)', { id: String((p.new_value as { id?: unknown }).id ?? p.provider) }))
    console.log(c.gray(t('运行中的网关重启后读取新预设（在控制台批准则即时生效）。', 'A running gateway reads the new preset after restart (approving from the console takes effect immediately).')))
  } else if (p.field === 'max_output') {
    // max_output 不在沉淀 schema：approve 实际走拒绝记忆离队（review.ts 同款语义），回显说清落点
    console.log(t('✓ 已记入审阅记忆：{provider}/{model} 的最大输出差异不入沉淀层，提案已离队', '✓ Recorded for review memory: the max-output diff for {provider}/{model} is not settled; proposal removed', { provider: p.provider, model: p.model }))
  } else {
    console.log(
      t('✓ 已固化：{provider}/{model} {field} = {v}（写入 model-meta.json，实测过期后按此兜底）', '✓ Settled: {provider}/{model} {field} = {v} (written to model-meta.json; used as fallback after probe results expire)', {
        provider: p.provider,
        model: p.model,
        field: fieldLabel(p.field),
        v: valueText(p.field, p.new_value),
      })
    )
  }
}

/** modeldock evolve reject <id>：入拒绝记忆（同 (字段,旧值,新值) 永不再提）并使提案离队。 */
export async function cmdEvolveReject(id: string): Promise<void> {
  let p: EvolutionProposal
  try {
    p = (await rejectEvolveProposal(id)).proposal
  } catch (e) {
    if ((e as { cause?: unknown }).cause === 'not_found') throw notFoundError(id)
    throw e
  }
  console.log(
    t('✓ 已拒绝：{provider}/{model} 的「{field}：{a} → {b}」以后不再提案', '✓ Rejected: "{field}: {a} → {b}" for {provider}/{model} will not be proposed again', {
      provider: p.provider,
      model: p.model,
      field: fieldLabel(p.field),
      a: valueText(p.field, p.old_value),
      b: valueText(p.field, p.new_value),
    })
  )
}

/** modeldock evolve prune：清理超龄（>90 天）未决提案。 */
export async function cmdEvolvePrune(): Promise<void> {
  const n = await pruneEvolveProposals()
  if (n > 0) console.log(t('✓ 已清理 {n} 条超龄提案（>90 天未决）。', '✓ Removed {n} stale proposals (pending over 90 days).', { n }))
  else console.log(t('无超龄提案，无需清理。', 'No stale proposals to prune.'))
}
