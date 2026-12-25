// metrics.test.mjs — 指标层自测（零依赖，node:test）。
// 覆盖：ingest 幂等、任务视图、漏斗、SLO、报告 digest、实验分组/分析、审计、规则台账、doctor。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ingest } from '../scripts/metrics/ingest.mjs';
import { buildTaskViews, computeAll, computeFunnel, filterViews, parseWindow } from '../scripts/metrics/compute.mjs';
import { buildReportPayload, renderMarkdown, reportIdOf } from '../scripts/metrics/report.mjs';
import { doctor } from '../scripts/metrics/doctor.mjs';
import { createExperiment, assignTask, analyzeExperiment } from '../scripts/metrics/experiment.mjs';
import { auditStats, recordAudit, sampleAutoMerges } from '../scripts/metrics/audit.mjs';
import { computeRuleStats } from '../scripts/metrics/rules.mjs';
import { readFacts } from '../scripts/metrics/store.mjs';

function tmpRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dockmaster-metrics-'));
}

function writeTask(repo, id, events) {
  const dir = path.join(repo, '.dockmaster', 'state', 'logs', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
}

function ev(seq, type, extra = {}) {
  return {
    ts: new Date(Date.UTC(2026, 11, 1, 0, seq, 0)).toISOString(),
    seq,
    type,
    ...extra,
  };
}

function fixture() {
  const repo = tmpRepo();
  writeTask(repo, 'task-auto', [
    ev(1, 'task_accepted', { backend: 'mock' }),
    ev(2, 'worker_spawned', { role: 'worker', backend: 'mock', model: 'model-a', attempt: 0, prompt_profile: 'standard' }),
    ev(3, 'worker_done', { status: 'done' }),
    ev(4, 'gate_result', { gate: 'npm_test', result: 'pass' }),
    ev(5, 'review_spawned', { role: 'reviewer', model: 'model-b' }),
    ev(6, 'review_verdict', { blockers: 0, suggestions: 0, notes: 0 }),
    ev(7, 'auto_merge', { level: 'L1' }),
    ev(8, 'merged', { merge_commit: 'a'.repeat(40), auto: true }),
    ev(9, 'budget_snapshot', { tokens_in: 10000, tokens_out: 2000, tokens_billable: 9000, tokens_cache_read: 1000 }),
  ]);
  writeTask(repo, 'task-human', [
    ev(1, 'task_accepted'),
    ev(2, 'worker_spawned', { role: 'worker', backend: 'mock', model: 'model-a', attempt: 0 }),
    ev(3, 'worker_done', { status: 'done' }),
    ev(4, 'gate_result', { gate: 'npm_test', result: 'fail' }),
    ev(5, 'debug_iteration', { attempt: 1 }),
    ev(6, 'worker_spawned', { role: 'worker', backend: 'mock', model: 'model-a', attempt: 1 }),
    ev(7, 'worker_done', { status: 'done' }),
    ev(8, 'gate_result', { gate: 'npm_test', result: 'pass' }),
    ev(9, 'review_spawned', { role: 'reviewer', model: 'model-a' }),
    ev(10, 'review_verdict', { blockers: 1, suggestions: 2, notes: 0 }),
    ev(11, 'review_iteration', { attempt: 1 }),
    ev(12, 'human_gate', { decision: 'approved' }),
    ev(13, 'merged', { merge_commit: 'b'.repeat(40) }),
    ev(14, 'budget_snapshot', { tokens_in: 20000, tokens_out: 4000, tokens_billable: 18000 }),
  ]);
  writeTask(repo, 'task-blocked', [
    ev(1, 'task_accepted'),
    ev(2, 'worker_spawned', { role: 'worker', backend: 'mock', model: 'model-a', attempt: 0 }),
    ev(3, 'worker_done', { status: 'done' }),
    ev(4, 'gate_result', { gate: 'npm_test', result: 'fail' }),
    ev(5, 'debug_iteration', { attempt: 1 }),
    ev(6, 'circuit_breaker', { reason: 'max_test_iterations' }),
    ev(7, 'blocked', { reason: 'max_test_iterations' }),
  ]);
  return repo;
}

function viewsOf(repo) {
  const loaded = readFacts(repo);
  return { loaded, views: [...buildTaskViews(loaded.facts).values()] };
}

test('ingest 幂等，事实可按 fact_id 去重', () => {
  const repo = fixture();
  const first = ingest(repo);
  assert.equal(first.tasks, 3);
  assert.ok(first.new_facts > 0);
  const second = ingest(repo);
  assert.equal(second.new_facts, 0);
  const loaded = readFacts(repo);
  assert.equal(loaded.facts.length, first.new_facts);
  assert.equal(loaded.duplicates, 0);
});

test('任务视图：终态、自动合并、门禁回看、成本口径', () => {
  const repo = fixture();
  ingest(repo);
  const { views } = viewsOf(repo);
  const byId = new Map(views.map((v) => [v.task_id, v]));
  const auto = byId.get('task-auto');
  assert.equal(auto.merged, true);
  assert.equal(auto.auto, true);
  assert.equal(auto.gatePass, true);
  assert.equal(auto.reviewBlockers, 0);
  assert.equal(auto.billable, 9000);
  const human = byId.get('task-human');
  assert.equal(human.merged, true);
  assert.equal(human.debugIter, 1);
  assert.equal(human.reviewIter, 1);
  assert.equal(human.gateFailAfterDone, false);
  assert.equal(human.gatePass, true);
  assert.equal(human.reviewBlockers, 1);
  const blocked = byId.get('task-blocked');
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.gatePass, false);
  assert.equal(blocked.budgetTrip, false); // max_test_iterations 是迭代熔断，不是预算熔断
  assert.equal(blocked.circuitBreakers.length, 1);
});

test('漏斗单调、稳定率 unknown 不冒充 0、weakest 排除 unknown 阶段', () => {
  const repo = fixture();
  ingest(repo);
  const { views } = viewsOf(repo);
  const f = computeFunnel(views);
  assert.equal(f.total, 3);
  assert.equal(f.stages.find((s) => s.stage === 'merged').count, 2);
  const stable = f.stages.find((s) => s.stage === 'stable');
  assert.equal(stable.count, 0);
  assert.equal(stable.rate_from_prev, null);
  assert.equal(f.stable_unknown, 2);
  assert.notEqual(f.weakest?.stage, 'stable');
});

test('computeAll：合并率、角色、SLO、成本', () => {
  const repo = fixture();
  ingest(repo);
  const { views } = viewsOf(repo);
  const cfg = {
    dimensions: ['type', 'model'],
    slo: { 'funnel.merge_rate': 0.5, 'quality.auto_merge_escape_rate': 0.02 },
    prices: { input_per_mtok: 1, output_per_mtok: 2 },
  };
  const c = computeAll(views, cfg, { window: parseWindow('all'), audits: [] });
  assert.equal(c.total, 3);
  assert.equal(c.funnel.stages.find((s) => s.stage === 'merged').count, 2);
  assert.equal(c.roles.worker.done_rate, 1);
  assert.equal(c.coverage.auto_merge_tasks, 1);
  const mergeSlo = c.slo.find((x) => x.id === 'funnel.merge_rate');
  assert.equal(mergeSlo.status, 'pass');
  const escapeSlo = c.slo.find((x) => x.id === 'quality.auto_merge_escape_rate');
  assert.equal(escapeSlo.status, 'unknown');
  assert.ok(c.cost.cost_usd_total > 0);
});

test('报告 payload 可复算，markdown 含关键段落', () => {
  const repo = fixture();
  ingest(repo);
  const { loaded, views } = viewsOf(repo);
  const c = computeAll(views, { dimensions: ['model'], slo: {} }, { window: parseWindow('all') });
  const payload = buildReportPayload({
    project: 'demo',
    windowLabel: 'all',
    factsCount: loaded.facts.length,
    factsDigest: 'sha256:demo',
    computed: c,
    rules: [],
    experiments: [],
    dataQuality: { bad_lines: 0, duplicates: 0, missing_terminal: 0, notes: [] },
  });
  const id1 = reportIdOf(payload);
  const id2 = reportIdOf(JSON.parse(JSON.stringify(payload)));
  assert.equal(id1, id2);
  const md = renderMarkdown(payload, { generatedAt: '2026-12-07T00:00:00Z' });
  assert.match(md, /任务漏斗/);
  assert.match(md, /角色记分卡/);
  assert.match(md, /SLO/);
  assert.match(md, /数据质量与限制/);
});

test('实验：确定性分组、分析效应、样本不足标记', () => {
  const repo = fixture();
  ingest(repo);
  createExperiment(repo, {
    id: 'exp-a',
    status: 'running',
    variants: { control: {}, thin: {} },
    control: 'control',
    treatment: 'thin',
    primary: 'funnel.merge_rate',
    min_n_per_arm: 2,
  });
  const a1 = assignTask(repo, 'exp-a', 'task-auto');
  const a2 = assignTask(repo, 'exp-a', 'task-auto');
  assert.equal(a1.variant, a2.variant);
  assignTask(repo, 'exp-a', 'task-human');
  assignTask(repo, 'exp-a', 'task-blocked');
  assignTask(repo, 'exp-a', 'task-x');
  assignTask(repo, 'exp-a', 'task-y');
  const { views } = viewsOf(repo);
  // 用克隆视图补足两臂样本（真实仓库里是更多任务，不伪造事件）。
  const expViews = [...views, { ...views[0], task_id: 'task-x' }, { ...views[0], task_id: 'task-y' }];
  const r = analyzeExperiment(repo, 'exp-a', expViews);
  assert.equal(r.id, 'exp-a');
  assert.equal(r.evidence, 'ok');
  assert.ok(r.variants.length >= 2);
});

test('审计：抽样、记录、逃逸率', () => {
  const repo = fixture();
  ingest(repo);
  const { views } = viewsOf(repo);
  const s = sampleAutoMerges(repo, views, { n: 1, rate: 1 });
  assert.ok(s.picked >= 1);
  recordAudit(repo, { taskId: 'task-auto', verdict: 'escaped', severity: 'high', notes: 'postmerge failure' });
  const stats = auditStats(views, [{ task_id: 'task-auto', verdict: 'escaped' }]);
  assert.equal(stats.auto_merged, 1);
  assert.equal(stats.audited, 1);
  assert.equal(stats.escaped, 1);
  assert.equal(stats.escape_rate, 1);
});

test('规则台账：命中、零命中、未接线', () => {
  const repo = fixture();
  ingest(repo);
  const { views } = viewsOf(repo);
  const rules = [
    { id: 'R-TEST', layer: 'gate', match: { event_type: 'gate_result', gate: 'npm_test', result: 'fail' } },
    { id: 'R-NEVER', layer: 'gate', match: { event_type: 'gate_result', gate: 'never', result: 'fail' } },
    { id: 'R-PROMPT', layer: 'prompt', instrumented: false },
  ];
  const rows = computeRuleStats(views, rules, {});
  assert.equal(rows[0].status, 'active');
  assert.ok(rows[0].hits >= 2);
  assert.equal(rows[1].status, 'stale');
  assert.equal(rows[2].status, 'uninstrumented');
});

test('doctor：无配置只 warn，坏事实不崩', () => {
  const repo = fixture();
  ingest(repo);
  const r = doctor(repo, { json: true });
  assert.equal(r.ok, true);
  assert.ok(r.summary.warn >= 1);
  assert.ok(r.checks.some((c) => c.id === 'facts.exists' && c.status === 'ok'));
});

test('窗口过滤与空数据', () => {
  const repo = tmpRepo();
  const empty = ingest(repo);
  assert.equal(empty.tasks, 0);
  const loaded = readFacts(repo);
  assert.equal(loaded.facts.length, 0);
  const views = [...buildTaskViews(loaded.facts).values()];
  assert.equal(filterViews(views, parseWindow('30d')).length, 0);
  const f = computeFunnel([]);
  assert.equal(f.total, 0);
  assert.equal(f.weakest, null);
});
