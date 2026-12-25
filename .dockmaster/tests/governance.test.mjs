// governance 单测：干预台账（追加/读回/原因码）、草稿与规格快照、治理指标与信任格建议。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  INTERVENTION_KINDS,
  REASON_CODES,
  normalizeReason,
  recordIntervention,
  readInterventions,
  saveDraftSnapshot,
  diffDraftSnapshot,
  removeDraftSnapshot,
  snapshotSpecFiles,
  diffSpecSnapshot,
} from '../scripts/orchestrator/governance.mjs';
import { computeGovernance, GOVERNANCE_DEFAULTS } from '../scripts/metrics/governance.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gov-'));

test('normalizeReason：受控词表命中 / 未知归 other / 空返回 null', () => {
  assert.equal(normalizeReason('risk'), 'risk');
  assert.equal(normalizeReason(' RISK '), 'risk');
  assert.equal(normalizeReason('解释太长'), 'other');
  assert.equal(normalizeReason(''), null);
  assert.ok(INTERVENTION_KINDS.includes('gate_override'));
  assert.ok(REASON_CODES.includes('weak_acceptance'));
});

test('recordIntervention：追加 + 读回 + 未知 kind 拒绝', () => {
  const repo = tmp();
  const rec = recordIntervention(repo, {
    kind: 'intent_correction',
    task_id: 't1',
    reason: 'missing_context',
    changed: true,
    detail: '人改了两行',
  });
  assert.equal(rec.reason, 'missing_context');
  const { present, entries } = readInterventions(repo);
  assert.equal(present, true);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].task_id, 't1');
  assert.equal(entries[0].changed, true);
  assert.throws(() => recordIntervention(repo, { kind: 'nope' }), /未知干预类型/);
});

test('草稿快照：未改不变、改后 changed、删除后无基线', () => {
  const repo = tmp();
  saveDraftSnapshot(repo, 'd1', 'v1');
  assert.deepEqual(diffDraftSnapshot(repo, 'd1', 'v1'), { known: true, changed: false });
  assert.deepEqual(diffDraftSnapshot(repo, 'd1', 'v2'), { known: true, changed: true });
  removeDraftSnapshot(repo, 'd1');
  assert.deepEqual(diffDraftSnapshot(repo, 'd1', 'v1'), { known: false, changed: null });
});

test('规格快照：三件套变更检测', () => {
  const dir = tmp();
  for (const f of ['requirements.md', 'design.md', 'tasks.md']) fs.writeFileSync(path.join(dir, f), `${f} v1`);
  snapshotSpecFiles(dir);
  assert.deepEqual(diffSpecSnapshot(dir), { known: true, changed_files: [] });
  fs.writeFileSync(path.join(dir, 'design.md'), 'design v2');
  assert.deepEqual(diffSpecSnapshot(dir), { known: true, changed_files: ['design.md'] });
});

function view(taskId, type, { merged = true, auto = true } = {}) {
  return { task_id: taskId, type, merged, auto };
}

test('computeGovernance：人工触达率 / 否决率 / 信任格建议', () => {
  const views = [];
  const interventions = [];
  const audits = [];
  for (let i = 0; i < 25; i += 1) views.push(view(`docs-${i}`, 'docs'));
  for (let i = 0; i < 20; i += 1) {
    interventions.push({ kind: 'gate_override', task_id: `docs-${i}`, decision: i === 19 ? 'retry' : 'approve' });
  }
  for (let i = 20; i < 23; i += 1) interventions.push({ kind: 'follow_up', task_id: `docs-${i}` });
  for (let i = 0; i < 10; i += 1) audits.push({ task_id: `docs-${i}`, verdict: 'ok' });

  for (let i = 0; i < 25; i += 1) views.push(view(`bugfix-${i}`, 'bugfix'));
  for (let i = 0; i < 10; i += 1) audits.push({ task_id: `bugfix-${i}`, verdict: i === 0 ? 'escaped' : 'ok' });
  for (let i = 0; i < 5; i += 1) views.push(view(`feature-${i}`, 'feature'));

  const g = computeGovernance(views, {
    interventions: { present: true, entries: interventions },
    audits,
  });
  assert.equal(g.tasks, 55);
  assert.equal(g.interventions_total, 23);
  assert.equal(g.tasks_touched, 23);
  assert.equal(g.human_touch_rate, 23 / 55);
  assert.equal(g.gate_decisions, 20);
  assert.equal(g.overrides, 1);
  assert.equal(g.override_rate, 1 / 20);
  const docs = g.trust_cells.find((c) => c.cell === 'docs');
  assert.equal(docs.recommendation, 'expand');
  const bugfix = g.trust_cells.find((c) => c.cell === 'bugfix');
  assert.equal(bugfix.recommendation, 'shrink');
  const feature = g.trust_cells.find((c) => c.cell === 'feature');
  assert.equal(feature.recommendation, 'insufficient');
  assert.equal(g.thresholds.minSamples, GOVERNANCE_DEFAULTS.minSamples);

  const missing = computeGovernance(views, { interventions: { present: false, entries: [] }, audits: [] });
  assert.equal(missing.human_touch_rate, null);
  assert.equal(missing.override_rate, null);
});
