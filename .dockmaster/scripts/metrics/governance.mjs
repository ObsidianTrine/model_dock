// governance.mjs — 治理指标：把人类干预台账变成可判读的扩权/回缩建议。
// 五个核心治理指标（与 reference/metrics.md 一致）：
//   human_touch_rate（人工触达任务/任务）、override_rate（否决+返工/闸门批示）、
//   rework_rate（既有 reliability.rework_ratio，不在这里重复算）、
//   escape_rate（既有审计逃逸率）、cost_per_merged（既有成本口径）。
// 信任格先按任务类型聚合（type × 风险由 gate/路径分级兜底；路径级格子待 files_hint 入事实层）。

export const GOVERNANCE_DEFAULTS = {
  minSamples: 20,           // 扩权/回缩判定的最少任务数
  minAuditSamples: 5,       // 扩权前最少审计样本数（没有审计就不准扩）
  maxOverrideRate: 0.10,    // 超过即建议回缩
  maxEscapeRate: 0.02,      // 超过即建议回缩
  expandOverrideRate: 0.05, // 低于才可扩权
  expandEscapeRate: 0.01,   // 低于才可扩权
};

function pct(n, d) {
  return d ? n / d : null;
}

export function filterInterventions(entries, since) {
  if (!since) return entries;
  return entries.filter((e) => {
    const ms = Date.parse(String(e.ts));
    return Number.isFinite(ms) && ms >= since;
  });
}

function countBy(entries, key) {
  const out = {};
  for (const e of entries) {
    const k = e[key];
    if (!k) continue;
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

/**
 * @param {Array} views 任务视图（compute.buildTaskViews 的值）
 * @param {{interventions?: {present:boolean, entries:Array}, audits?: Array, since?: number|null, config?: object}} opts
 */
export function computeGovernance(views, opts = {}) {
  const { present, entries } = opts.interventions ?? { present: false, entries: [] };
  const inWindow = filterInterventions(entries, opts.since ?? null);
  const audits = opts.audits ?? [];
  const g = { ...GOVERNANCE_DEFAULTS, ...(opts.config?.governance ?? {}) };
  const taskIds = new Set(views.map((v) => v.task_id));
  const touched = new Set();
  for (const e of inWindow) {
    if (e.task_id && taskIds.has(String(e.task_id))) touched.add(String(e.task_id));
  }
  const gates = inWindow.filter((e) => e.kind === 'gate_override');
  const overrides = gates.filter((e) => e.decision === 'reject' || e.decision === 'retry');
  const auditByTask = new Map(audits.map((a) => [String(a.task_id), a]));

  const byType = new Map();
  for (const v of views) {
    const key = v.type || 'unknown';
    if (!byType.has(key)) byType.set(key, []);
    byType.get(key).push(v);
  }
  const trustCells = [];
  for (const [cell, list] of byType) {
    const ids = new Set(list.map((v) => String(v.task_id)));
    const cellEntries = inWindow.filter((e) => e.task_id && ids.has(String(e.task_id)));
    const cellGates = cellEntries.filter((e) => e.kind === 'gate_override');
    const cellOverrides = cellGates.filter((e) => e.decision === 'reject' || e.decision === 'retry');
    const auditRows = [...ids].map((id) => auditByTask.get(id)).filter((a) => a && ['ok', 'escaped', 'unclear'].includes(a.verdict));
    const escaped = auditRows.filter((a) => a.verdict === 'escaped').length;
    const escapeRate = auditRows.length ? escaped / auditRows.length : null;
    const overrideRate = cellGates.length ? cellOverrides.length / cellGates.length : null;
    const merged = list.filter((v) => v.merged).length;
    const autoMerged = list.filter((v) => v.auto && v.merged).length;
    const notes = [];
    let recommendation = 'insufficient';
    if (list.length < g.minSamples) {
      notes.push(`n<${g.minSamples}`);
    } else if (escapeRate == null) {
      notes.push('无自动合并审计样本（逃逸率 unknown）');
    } else if (escapeRate > g.maxEscapeRate) {
      recommendation = 'shrink';
      notes.push(`逃逸率>${Math.round(g.maxEscapeRate * 100)}%`);
    } else if (overrideRate != null && overrideRate > g.maxOverrideRate) {
      recommendation = 'shrink';
      notes.push(`否决/返工率>${Math.round(g.maxOverrideRate * 100)}%`);
    } else if (auditRows.length < g.minAuditSamples) {
      recommendation = 'hold';
      notes.push(`审计样本<${g.minAuditSamples}`);
    } else if (escapeRate <= g.expandEscapeRate && (overrideRate == null || overrideRate <= g.expandOverrideRate)) {
      recommendation = 'expand';
      notes.push('样本与逃逸/否决率达标');
    } else {
      recommendation = 'hold';
      notes.push('指标未达扩权线');
    }
    trustCells.push({
      cell,
      n: list.length,
      merged,
      auto_merged: autoMerged,
      auto_merge_share: pct(autoMerged, merged),
      audited: auditRows.length,
      escape_rate: escapeRate,
      gate_decisions: cellGates.length,
      overrides: cellOverrides.length,
      override_rate: overrideRate,
      human_touch_rate: pct(new Set(cellEntries.filter((e) => e.task_id).map((e) => String(e.task_id))).size, list.length),
      recommendation,
      notes,
    });
  }
  trustCells.sort((a, b) => b.n - a.n || a.cell.localeCompare(b.cell));

  return {
    present,
    tasks: views.length,
    interventions_total: inWindow.length,
    by_kind: countBy(inWindow, 'kind'),
    by_reason: countBy(inWindow, 'reason'),
    tasks_touched: touched.size,
    human_touch_rate: present && views.length ? touched.size / views.length : null,
    gate_decisions: gates.length,
    overrides: overrides.length,
    override_rate: present && gates.length ? overrides.length / gates.length : null,
    trust_cells: trustCells,
    thresholds: g,
  };
}
