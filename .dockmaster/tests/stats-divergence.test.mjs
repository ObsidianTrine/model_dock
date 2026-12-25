// review_divergence 聚合单测（2026-12-07）：同源/异构分桶、blockers 命中率、按审查模型分组。
// 构造临时 logs/<id>/events.jsonl（collectStatsSummary 只读 events + queue 目录）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { collectStatsSummary, reviewDivergenceStats } from '../scripts/orchestrator/stats.mjs';

/** 临时仓库：queue 七目录 + logs/<id>/events.jsonl（含审查/执行模型与 verdict）。 */
function tempRepo(tasks) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'div-'));
  const root = path.join(repo, '.dockmaster', 'state', 'queue');
  for (const s of ['pending', 'running', 'reviewing', 'awaiting-human', 'blocked', 'merged', 'failed']) {
    fs.mkdirSync(path.join(root, s), { recursive: true });
  }
  const logsRoot = path.join(repo, '.dockmaster', 'state', 'logs');
  for (const t of tasks) {
    fs.mkdirSync(path.join(logsRoot, t.id), { recursive: true });
    fs.writeFileSync(path.join(root, t.state ?? 'merged', `${t.id}.md`), `---\nid: ${t.id}\n---\n`);
    const lines = [
      JSON.stringify({ ts: new Date().toISOString(), seq: 0, type: 'task_accepted' }),
      JSON.stringify({ ts: new Date().toISOString(), seq: 1, type: 'worker_spawned', role: 'worker', model: t.worker ?? null }),
      JSON.stringify({ ts: new Date().toISOString(), seq: 2, type: 'review_spawned', model: t.review ?? null }),
      ...(t.verdicts ?? []).map((b, i) => JSON.stringify({ ts: new Date().toISOString(), seq: 10 + i, type: 'review_verdict', blockers: b, suggestions: 0 })),
    ];
    fs.writeFileSync(path.join(logsRoot, t.id, 'events.jsonl'), lines.join('\n') + '\n');
  }
  return repo;
}

test('reviewDivergenceStats：同源/异构分桶与命中率', () => {
  const rows = [
    { review_model: 'm1', worker_model: 'm1', review_verdicts: 2, review_hit: 1, review_blockers_max: 3 },
    { review_model: 'm1', worker_model: 'm1', review_verdicts: 1, review_hit: 0, review_blockers_max: 0 },
    { review_model: 'm2', worker_model: 'm1', review_verdicts: 1, review_hit: 1, review_blockers_max: 2 },
  ];
  const rd = reviewDivergenceStats(rows);
  assert.equal(rd.verdicts, 4);
  assert.equal(rd.same_model.tasks, 2);
  assert.equal(rd.same_model.blocker_hit_rate, 0.5);
  assert.equal(rd.same_model.avg_blockers, 1.5);
  assert.equal(rd.cross_model.tasks, 1);
  assert.equal(rd.cross_model.blocker_hit_rate, 1);
  assert.deepEqual(rd.by_review_model.map((x) => x.model), ['m1', 'm2']);
});

test('reviewDivergenceStats：零样本形态稳定（null/0，不抛错）', () => {
  const rd = reviewDivergenceStats([]);
  assert.equal(rd.verdicts, 0);
  assert.equal(rd.same_model.blocker_hit_rate, null);
  assert.deepEqual(rd.by_review_model, []);
});

test('collectStatsSummary：事件时间线 → 分歧聚合端到端', () => {
  const repo = tempRepo([
    { id: 'a', state: 'merged', worker: 'glm-a', review: 'glm-a', verdicts: [0] },
    { id: 'b', state: 'merged', worker: 'glm-a', review: 'glm-a', verdicts: [2, 1] },
    { id: 'c', state: 'merged', worker: 'glm-a', review: 'deepseek-b', verdicts: [1] },
    { id: 'd', state: 'merged', worker: 'glm-a', review: 'deepseek-b', verdicts: [0] },
    { id: 'e', state: 'merged', worker: 'glm-a', review: 'deepseek-b', verdicts: [0] },
  ]);
  const { summary } = collectStatsSummary(repo, { days: 7 });
  const rd = summary.review_divergence;
  assert.equal(rd.verdicts, 6);
  assert.equal(rd.same_model.tasks, 2);
  assert.equal(rd.same_model.blocker_hit_rate, 0.5);
  assert.equal(rd.cross_model.tasks, 3);
  assert.equal(rd.cross_model.blocker_hit_rate, Math.round((1 / 3) * 100) / 100);
  const ds = rd.by_review_model.find((x) => x.model === 'deepseek-b');
  assert.equal(ds.tasks, 3);
  fs.rmSync(repo, { recursive: true, force: true });
});
