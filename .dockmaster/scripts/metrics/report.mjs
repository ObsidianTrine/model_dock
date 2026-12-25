// report.mjs — 把计算结果渲染成可读报告（Markdown + JSON payload）。
//
// 报告分两层：
//   payload  = 可复算的指标与元数据（不含 generated_at）→ report_id 的输入
//   markdown = 人读视图（含生成时间、说明、限制）

import { sha256, stableStringify } from './schema.mjs';
import { formatMinutes, formatPct, formatPctCI, formatTokens } from './stats.mjs';

function table(headers, rows) {
  const head = `| ${headers.join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map((r) => `| ${r.map((x) => String(x ?? '—').replace(/\|/g, '\\|')).join(' | ')} |`).join('\n');
  return [head, sep, body].filter(Boolean).join('\n');
}

function signed(n, digits = 1) {
  if (!Number.isFinite(n)) return '—';
  return `${n >= 0 ? '+' : ''}${(n * 100).toFixed(digits)}%`;
}

export function buildReportPayload({ project, windowLabel, factsCount, factsDigest, computed, rules = null, experiments = null, dataQuality = null }) {
  return {
    schema: 'dockmaster.metrics.report/v1',
    project,
    window: windowLabel,
    facts_count: factsCount,
    facts_digest: factsDigest,
    metrics: computed,
    rules,
    experiments,
    data_quality: dataQuality,
  };
}

export function reportIdOf(payload) {
  return sha256(stableStringify(payload));
}

export function renderMarkdown(payload, opts = {}) {
  const m = payload.metrics;
  const f = m.funnel;
  const generatedAt = opts.generatedAt ?? new Date().toISOString();
  const lines = [];
  lines.push(`# 船队绩效报告（${payload.project}）`);
  lines.push('');
  lines.push(`> 窗口：${payload.window} · 任务：${m.total} · 事实：${payload.facts_count} · 生成：${generatedAt}`);
  lines.push(`> 事实摘要：\`${payload.facts_digest}\``);
  lines.push('');

  // ---- 0. 结论摘要
  const sloFail = (m.slo ?? []).filter((x) => x.status === 'fail');
  const sloUnknown = (m.slo ?? []).filter((x) => x.status === 'unknown');
  lines.push('## 0. 结论摘要');
  lines.push('');
  lines.push(`- 合并率：**${formatPct(f.stages.find((s) => s.stage === 'merged')?.rate_from_submitted)}**（${f.stages.find((s) => s.stage === 'merged')?.count ?? 0}/${m.total}）`);
  lines.push(`- 最弱环节：**${f.weakest ? `${f.weakest.stage}（${formatPct(f.weakest.rate_from_prev)}）` : '样本不足'}**`);
  lines.push(`- 自动合并：${m.coverage.auto_merge_tasks} 张（占合并 ${formatPct(m.coverage.auto_merge_share)}）；人工审计样本 ${m.coverage.audit_samples} 张`);
  const gov = m.governance;
  if (gov) {
    lines.push(`- 人类干预：${gov.present ? `${gov.interventions_total} 次，触达 ${gov.tasks_touched} 张卡（human_touch_rate ${formatPct(gov.human_touch_rate)}）` : '台账缺失（unknown）'}；闸门否决/返工率 ${formatPct(gov.override_rate)}`);
    const expandCells = (gov.trust_cells ?? []).filter((c) => c.recommendation === 'expand').map((c) => c.cell);
    if (expandCells.length) lines.push(`- 可扩权候选：${expandCells.join('、')}（样本与逃逸/否决率达标）`);
  }
  lines.push(`- SLO：${(m.slo ?? []).length} 项，通过 ${(m.slo ?? []).filter((x) => x.status === 'pass').length}，失败 ${sloFail.length}，未知 ${sloUnknown.length}`);
  if (sloFail.length) lines.push(`- 失败项：${sloFail.map((x) => `\`${x.id}\``).join('、')}`);
  lines.push('');

  // ---- 1. 漏斗
  lines.push('## 1. 任务漏斗');
  lines.push('');
  lines.push(table(
    ['阶段', '数量', '相对上段', '相对提交', '95% CI', '未知'],
    f.stages.map((s) => [
      s.stage,
      s.count,
      s.rate_from_prev == null ? '—' : formatPct(s.rate_from_prev),
      formatPct(s.rate_from_submitted),
      formatPctCI(s.ci),
      s.unknown || '—',
    ]),
  ));
  lines.push('');
  if (f.stable_unknown) {
    lines.push(`> 稳定性有 ${f.stable_unknown} 张卡缺少 postmerge 证据，按 unknown 处理，不把“没记录”当成“稳定”。`);
    lines.push('');
  }

  // ---- 2. 角色记分卡
  const r = m.roles;
  lines.push('## 2. 角色记分卡');
  lines.push('');
  lines.push(table(
    ['角色', '关键指标', '值'],
    [
      ['Worker', '完成率', formatPct(r.worker.done_rate)],
      ['Worker', '返工轮/卡', r.worker.rework_ratio == null ? '—' : r.worker.rework_ratio.toFixed(2)],
      ['Worker', '权限墙任务', `${r.worker.permission_wall}（${formatPct(r.worker.permission_wall_rate)}）`],
      ['Reviewer', '审查覆盖（合并卡）', formatPct(r.reviewer.coverage)],
      ['Reviewer', '阻塞率', formatPct(r.reviewer.block_rate)],
      ['Reviewer', '审查延迟 p50', formatMinutes(r.reviewer.latency_p50_min)],
      ['Planner', '卡存活率（合并）', formatPct(r.planner.merge_rate)],
      ['Orchestrator', '派发率', formatPct(r.orchestrator.dispatch_rate)],
      ['Orchestrator', '排队 p90', formatMinutes(r.orchestrator.queue_wait_p90_min)],
      ['Human', '放行率', formatPct(r.human.approval_rate)],
      ['Human', '闸门停留 p50', formatMinutes(r.human.dwell_p50_min)],
    ],
  ));
  lines.push('');

  // ---- 3. 分维度
  const dims = Object.keys(m.scorecards ?? {});
  if (dims.length) {
    lines.push('## 3. 分维度记分卡');
    lines.push('');
    for (const dim of dims) {
      const rows = m.scorecards[dim] ?? [];
      if (!rows.length) continue;
      lines.push(`### ${dim}`);
      lines.push('');
      lines.push(table(
        [dim, 'n', '合并', '合并率', '自动合并', '返工/卡', '成本 p50', 'lead p50', 'lead p90'],
        rows.slice(0, 12).map((x) => [
          x.key,
          x.n,
          x.merged,
          formatPct(x.merge_rate),
          x.auto_merge,
          x.rework_ratio == null ? '—' : x.rework_ratio.toFixed(2),
          formatTokens(x.cost_p50),
          formatMinutes(x.lead_p50_min),
          formatMinutes(x.lead_p90_min),
        ]),
      ));
      lines.push('');
    }
  }

  // ---- 4. 治理与人类干预
  const g = m.governance;
  if (g) {
    lines.push('## 4. 治理与人类干预');
    lines.push('');
    lines.push(`- 干预台账：${g.present ? `${g.interventions_total} 次（窗口内）` : '未启用/缺失（human_touch_rate 记 unknown）'}`);
    lines.push(`- 触达任务：${g.tasks_touched}/${g.tasks}（${formatPct(g.human_touch_rate)}）；闸门批示 ${g.gate_decisions}，否决/返工 ${g.overrides}（${formatPct(g.override_rate)}）`);
    const kinds = Object.entries(g.by_kind ?? {});
    if (kinds.length) lines.push(`- 按类型：${kinds.map(([k, v]) => `${k}×${v}`).join('、')}`);
    const reasons = Object.entries(g.by_reason ?? {});
    if (reasons.length) lines.push(`- 按原因：${reasons.map(([k, v]) => `${k}×${v}`).join('、')}`);
    lines.push('');
    if (g.trust_cells?.length) {
      lines.push(table(
        ['信任格', 'n', '合并', '自动合并', '审计样本', '逃逸率', '否决/返工率', '建议', '依据'],
        g.trust_cells.map((c) => [
          c.cell,
          c.n,
          c.merged,
          c.auto_merged,
          c.audited,
          formatPct(c.escape_rate),
          formatPct(c.override_rate),
          c.recommendation,
          (c.notes ?? []).join('；'),
        ]),
      ));
    } else {
      lines.push('> 暂无信任格数据：先积累任务与自动合并审计样本。');
    }
    lines.push('');
  }

  // ---- 5. 成本
  const c = m.cost;
  lines.push('## 5. 成本');
  lines.push('');
  lines.push(table(
    ['指标', '值', '说明'],
    [
      ['可计费 token 合计', formatTokens(c.billable_total), `${c.n_with_usage} 张卡有 usage`],
      ['可计费 token / 合并卡', formatTokens(c.billable_per_merged), `${c.n_merged} 张合并卡`],
      ['可计费 token / 完成卡', formatTokens(c.billable_per_done), '完成 = worker_done 或终态'],
      ['缓存读占比', formatPct(c.cache_hit_ratio), 'cache_read / tokens_in'],
      ['USD 合计', c.cost_usd_total == null ? '—' : `$${c.cost_usd_total.toFixed(2)}`, c.cost_usd_source],
    ],
  ));
  lines.push('');

  // ---- 6. 可靠性
  const rel = m.reliability;
  lines.push('## 6. 可靠性（领先指标）');
  lines.push('');
  lines.push(table(
    ['指标', '值'],
    [
      ['重试率', formatPct(rel.retry_rate)],
      ['返工轮/卡', rel.rework_ratio == null ? '—' : rel.rework_ratio.toFixed(2)],
      ['XTE 偏航告警', rel.xte_alarms],
      ['看门狗疑似卡死', rel.watchdog_suspect],
      ['同错循环任务', `${rel.same_error_loop_tasks}（${formatPct(rel.same_error_loop_rate)}）`],
      ['预算熔断任务', `${rel.budget_trip_tasks}（${formatPct(rel.budget_trip_rate)}）`],
      ['终态覆盖率', formatPct(rel.terminal_rate)],
    ],
  ));
  lines.push('');

  // ---- 7. 审查
  lines.push('## 7. 审查面');
  lines.push('');
  lines.push(table(
    ['项', '同源审查', '异构审查', '模型未知'],
    [
      ['任务数', m.reviewer.same_model.tasks, m.reviewer.cross_model.tasks, m.reviewer.model_unknown ?? 0],
      ['有阻塞', m.reviewer.same_model.blocked, m.reviewer.cross_model.blocked, '—'],
      ['阻塞命中率', formatPct(m.reviewer.same_model.hit_rate), formatPct(m.reviewer.cross_model.hit_rate), '—'],
    ],
  ));
  lines.push('');
  if (m.reviewer.by_model.length) {
    lines.push(table(['审查模型', '任务', '有阻塞', '命中率'], m.reviewer.by_model.map((x) => [x.model, x.tasks, x.blocked, formatPct(x.hit_rate)])));
    lines.push('');
  }
  lines.push(`> ${m.reviewer.note}`);
  lines.push('');

  // ---- 8. SLO
  lines.push('## 8. SLO');
  lines.push('');
  lines.push(table(
    ['SLO', '目标', '实际', '方向', 'n', '状态', '说明'],
    (m.slo ?? []).map((x) => [
      x.id,
      x.unit === 'ratio' ? formatPct(x.target) : x.unit === 'minutes' ? `${x.target}m` : x.target,
      x.unit === 'ratio' ? formatPct(x.actual) : x.unit === 'minutes' ? formatMinutes(x.actual) : formatTokens(x.actual),
      x.direction === 'higher' ? '越高越好' : '越低越好',
      x.n,
      x.status,
      x.reason ?? '',
    ]),
  ));
  lines.push('');

  // ---- 9. 制度台账
  if (payload.rules?.length) {
    lines.push('## 9. 制度台账（Rule Registry）');
    lines.push('');
    lines.push(table(
      ['规则', '层', '90 天命中', '涉及任务', '状态', '说明'],
      payload.rules.map((x) => [x.id, x.layer, x.hits, x.tasks, x.status, x.note ?? '']),
    ));
    lines.push('');
  }

  // ---- 10. 实验
  if (payload.experiments?.length) {
    lines.push('## 10. 实验');
    lines.push('');
    lines.push(table(
      ['实验', '状态', '主指标', '对照', '处理', '效应', '95% CI', 'n'],
      payload.experiments.map((x) => [
        x.id,
        x.status,
        x.primary,
        x.control ?? '—',
        x.treatment ?? '—',
        x.effect == null ? '—' : x.effect,
        x.ci ?? '—',
        x.n ?? '—',
      ]),
    ));
    lines.push('');
  }

  // ---- 11. 数据质量与限制
  lines.push('## 11. 数据质量与限制');
  lines.push('');
  if (payload.data_quality) {
    const dq = payload.data_quality;
    lines.push(`- 事实：${payload.facts_count} 条；坏行 ${dq.bad_lines ?? 0}；重复 ${dq.duplicates ?? 0}；无终态 ${dq.missing_terminal ?? 0}`);
    if (dq.notes?.length) for (const n of dq.notes) lines.push(`- ${n}`);
  } else {
    lines.push('- 未提供数据质量摘要。');
  }
  lines.push('- 稳定性（postmerge）默认 unknown：只有 `postmerge_incident` / `reverted` 事件或人工审计标签才计入。');
  lines.push('- reviewer precision/recall 需要标注集；未标注时不给数字，不用“0 阻塞”冒充“审得对”。');
  lines.push('- 成本优先用 `budget_snapshot.tokens_billable`；USD 只有在 `project/metrics.json` 配了单价时才计算。');
  lines.push('- 所有比例均带 n；小样本请结合 CI 解读，不要把 3 张卡当趋势。');
  lines.push('');

  return lines.join('\n');
}

export { table, signed };
