// experiment.mjs — 受控实验：定义、确定性分组、结果分析。
//
// v1 不直接改 orchestrator 的派发路径：实验分组以 `experiment_assigned` 事件或
// `.dockmaster/state/metrics/experiments/<id>.assignments.json` 为准。这样指标层可以先上线，
// 派发侧接线（读分组→设 prompt_profile/model）作为下一步小改。

import fs from 'node:fs';
import path from 'node:path';

import { EXPERIMENT_SCHEMA, sha256 } from './schema.mjs';
import { diffRate, formatMinutes, formatPct, median, quantile, wilson } from './stats.mjs';
import { experimentsDir, ensureMetricsDirs, readJson, writeJsonAtomic } from './store.mjs';

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export function experimentPath(repoRoot, id) {
  return path.join(experimentsDir(repoRoot), `${id}.json`);
}

export function assignmentPath(repoRoot, id) {
  return path.join(experimentsDir(repoRoot), `${id}.assignments.json`);
}

export function listExperiments(repoRoot) {
  try {
    return fs.readdirSync(experimentsDir(repoRoot))
      .filter((n) => n.endsWith('.json') && !n.endsWith('.assignments.json'))
      .map((n) => readJson(path.join(experimentsDir(repoRoot), n), null))
      .filter(Boolean)
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  } catch {
    return [];
  }
}

export function validateExperiment(spec) {
  if (!spec || typeof spec !== 'object') return '实验定义不是对象';
  if (!ID_RE.test(String(spec.id ?? ''))) return 'id 必须是 lower-kebab-case';
  const variants = spec.variants;
  if (!variants || typeof variants !== 'object' || Array.isArray(variants)) return 'variants 必须是对象';
  const keys = Object.keys(variants);
  if (keys.length < 2) return '至少需要两个 variant';
  if (!spec.primary || typeof spec.primary !== 'string') return 'primary 必须是字符串';
  if (spec.guardrails != null && !Array.isArray(spec.guardrails)) return 'guardrails 必须是数组';
  if (spec.min_n_per_arm != null && (!Number.isInteger(spec.min_n_per_arm) || spec.min_n_per_arm < 2)) return 'min_n_per_arm 必须是 >=2 的整数';
  return null;
}

export function createExperiment(repoRoot, spec) {
  const err = validateExperiment(spec);
  if (err) throw new Error(err);
  ensureMetricsDirs(repoRoot);
  const record = {
    schema: EXPERIMENT_SCHEMA,
    status: spec.status ?? 'draft',
    created_at: new Date().toISOString(),
    ...spec,
  };
  writeJsonAtomic(experimentPath(repoRoot, spec.id), record);
  return record;
}

export function readExperiment(repoRoot, id) {
  const spec = readJson(experimentPath(repoRoot, id), null);
  if (!spec) throw new Error(`实验不存在：${id}`);
  return spec;
}

/** 确定性分组：同一 task + experiment 永远同一 variant。 */
export function assignVariant(spec, taskId) {
  const keys = Object.keys(spec.variants ?? {});
  if (!keys.length) throw new Error(`实验 ${spec.id} 没有 variant`);
  const weighted = keys.map((k) => ({ key: k, weight: Number(spec.variants[k]?.weight ?? 1) }));
  const total = weighted.reduce((n, x) => n + (Number.isFinite(x.weight) && x.weight > 0 ? x.weight : 0), 0);
  if (!(total > 0)) throw new Error(`实验 ${spec.id} 的 variant 权重全为 0`);
  const bucket = parseInt(sha256(`${spec.id}\u0000${taskId}`).slice(0, 12), 16) % 1_000_000;
  const point = (bucket / 1_000_000) * total;
  let acc = 0;
  for (const x of weighted) {
    acc += Number.isFinite(x.weight) && x.weight > 0 ? x.weight : 0;
    if (point < acc) return x.key;
  }
  return weighted[weighted.length - 1].key;
}

export function assignTask(repoRoot, id, taskId) {
  const spec = readExperiment(repoRoot, id);
  const variant = assignVariant(spec, taskId);
  const file = assignmentPath(repoRoot, id);
  const map = readJson(file, {}) ?? {};
  map[taskId] = variant;
  writeJsonAtomic(file, map);
  return { experiment: id, task_id: taskId, variant };
}

export function readAssignments(repoRoot, id) {
  return readJson(assignmentPath(repoRoot, id), {}) ?? {};
}

function variantMetrics(views, variant) {
  const n = views.length;
  const merged = views.filter((v) => v.merged).length;
  const costs = views.map((v) => v.billable).filter((x) => Number.isFinite(x));
  const leads = views.map((v) => v.leadMinutes).filter((x) => Number.isFinite(x));
  return {
    variant,
    n,
    merged,
    merge_rate: n ? merged / n : null,
    merge_ci: wilson(merged, n),
    billable_p50: median(costs),
    billable_mean: costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : null,
    lead_p90_min: quantile(leads, 0.9),
    auto_merge: views.filter((v) => v.auto && v.merged).length,
  };
}

function primaryValue(spec, views) {
  const n = views.length;
  const merged = views.filter((v) => v.merged).length;
  const costs = views.filter((v) => v.merged).map((v) => v.billable).filter((x) => Number.isFinite(x));
  const leads = views.map((v) => v.leadMinutes).filter((x) => Number.isFinite(x));
  switch (spec.primary) {
    case 'funnel.merge_rate':
      return { value: n ? merged / n : null, n };
    case 'cost.billable_per_merged':
      return { value: costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : null, n: costs.length };
    case 'efficiency.lead_time_p90_minutes':
      return { value: quantile(leads, 0.9), n: leads.length };
    case 'governance.auto_merge_share':
      return { value: n ? views.filter((v) => v.auto && v.merged).length / n : null, n };
    default:
      return { value: null, n };
  }
}

/** 分析一个实验；views 为 filterViews 后的任务视图。 */
export function analyzeExperiment(repoRoot, id, views) {
  const spec = readExperiment(repoRoot, id);
  const assignments = readAssignments(repoRoot, id);
  // 事件侧分组优先（orchestrator 接线后），文件分组兜底（v1 CLI assign）。
  for (const v of views) {
    if (v.experiments?.has?.(id) && v.variant) assignments[v.task_id] = v.variant;
  }
  const byVariant = new Map();
  for (const key of Object.keys(spec.variants ?? {})) byVariant.set(key, []);
  for (const v of views) {
    const variant = assignments[v.task_id];
    if (variant && byVariant.has(variant)) byVariant.get(variant).push(v);
  }
  const rows = [...byVariant.entries()].map(([variant, list]) => variantMetrics(list, variant));
  const keys = Object.keys(spec.variants ?? {});
  const controlKey = spec.control ?? keys[0];
  const treatmentKey = spec.treatment ?? keys.find((k) => k !== controlKey);
  const control = rows.find((r) => r.variant === controlKey);
  const treatment = rows.find((r) => r.variant === treatmentKey);
  const minN = spec.min_n_per_arm ?? 20;
  let effect = null;
  let ci = null;
  let p = null;
  if (control && treatment && control.n && treatment.n && spec.primary === 'funnel.merge_rate') {
    const d = diffRate(treatment.merged, treatment.n, control.merged, control.n);
    effect = d.diff;
    ci = d;
  } else if (control && treatment && spec.primary !== 'funnel.merge_rate') {
    const a = primaryValue(spec, byVariant.get(treatmentKey) ?? []);
    const b = primaryValue(spec, byVariant.get(controlKey) ?? []);
    effect = a.value != null && b.value != null ? a.value - b.value : null;
  }
  const enough = (control?.n ?? 0) >= minN && (treatment?.n ?? 0) >= minN;
  const safeEffect = Number.isFinite(effect) ? effect : null;
  return {
    id,
    status: spec.status ?? 'draft',
    primary: spec.primary,
    control: controlKey,
    treatment: treatmentKey,
    variants: rows,
    effect: safeEffect,
    ci: ci && Number.isFinite(ci.lo) && Number.isFinite(ci.hi) ? `[${(ci.lo * 100).toFixed(1)}%, ${(ci.hi * 100).toFixed(1)}%]` : null,
    n: `${control?.n ?? 0}/${treatment?.n ?? 0}`,
    evidence: enough ? 'ok' : 'insufficient',
    note: enough ? null : `每臂至少 ${minN} 个任务才可判读；当前 ${control?.n ?? 0}/${treatment?.n ?? 0}`,
    guardrails: spec.guardrails ?? [],
  };
}

export function experimentSummaryRow(result) {
  const f = (x) => (x == null ? '—' : formatPct(x));
  return {
    ...result,
    control: `${result.control} (${f(result.variants.find((v) => v.variant === result.control)?.merge_rate)})`,
    treatment: `${result.treatment} (${f(result.variants.find((v) => v.variant === result.treatment)?.merge_rate)})`,
    effect: Number.isFinite(result.effect) ? `${(result.effect * 100).toFixed(1)}pp` : '—',
    lead: formatMinutes(result.variants.find((v) => v.variant === result.treatment)?.lead_p90_min),
  };
}
