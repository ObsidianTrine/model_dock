// integration-stats.test.mjs — 整合面度量（2026-12-12 并发优化）：collectStatsSummary 的
// 逐卡 merge_conflicts / merge_reworks 与 summary.total_merge_* / summary.integration。
// 构造临时 logs/<id>/events.jsonl（collectStatsSummary 只读 events + queue 目录）。
// stats --json 是 fleet-console 等消费方的契约：新增字段只增不改——既有字段逐一断言不动。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { collectStatsSummary } from '../scripts/orchestrator/stats.mjs';

function tempRepo(tasks) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'intstats-'));
  const root = path.join(repo, '.dockmaster', 'state', 'queue');
  for (const s of ['pending', 'running', 'reviewing', 'awaiting-human', 'blocked', 'merged', 'failed']) {
    fs.mkdirSync(path.join(root, s), { recursive: true });
  }
  const logsRoot = path.join(repo, '.dockmaster', 'state', 'logs');
  let ts = Date.now() - 3_600_000;
  for (const t of tasks) {
    fs.mkdirSync(path.join(logsRoot, t.id), { recursive: true });
    fs.writeFileSync(path.join(root, t.state ?? 'merged', `${t.id}.md`), `---\nid: ${t.id}\n---\n`);
    const events = [{ type: 'task_accepted' }, ...t.events];
    fs.writeFileSync(
      path.join(logsRoot, t.id, 'events.jsonl'),
      events.map((e, i) => JSON.stringify({ ts: new Date((ts += 1000)).toISOString(), seq: i, ...e })).join('\n') + '\n',
    );
  }
  return repo;
}

test('collectStatsSummary：合并冲突 / 回炉逐卡计数，整合验证按形态聚合并出均值', () => {
  const repo = tempRepo([
    {
      id: 'clean',
      events: [
        { type: 'base_sync', behind_commits: 1, rebased: true, conflict: false, duration_ms: 40 },
        { type: 'integration_verify', mode: 'fastpath', attempts: 1, lock_wait_ms: 100, verify_ms: 0, quiet_wait_ms: 0 },
        { type: 'merged' },
      ],
    },
    {
      id: 'reworked',
      events: [
        { type: 'merge_conflict', stage: 'gate', files: ['a.ts'] },
        { type: 'merge_rework', stage: 'gate', kind: 'conflict', attempt: 1, max: 2, files: ['a.ts'] },
        { type: 'integration_verify', mode: 'full', attempts: 1, lock_wait_ms: 4100, verify_ms: 61_000, quiet_wait_ms: 900 },
        { type: 'merged' },
      ],
    },
    {
      id: 'trained',
      events: [
        { type: 'merge_ready', level: 'L0' },
        { type: 'integration_verify', mode: 'batch', batch: 'mq-1', batch_size: 1, position: 1, lock_wait_ms: 300, verify_ms: 59_000, quiet_wait_ms: 100 },
        { type: 'merge_train', outcome: 'merged' },
        { type: 'merged' },
      ],
    },
  ]);
  const { rows, summary } = collectStatsSummary(repo, { days: 7 });
  try {
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    assert.deepEqual([byId.clean.merge_conflicts, byId.clean.merge_reworks], [0, 0]);
    assert.deepEqual([byId.reworked.merge_conflicts, byId.reworked.merge_reworks], [1, 1]);
    assert.deepEqual([byId.trained.merge_conflicts, byId.trained.merge_reworks], [0, 0]);
    for (const key of ['id', 'state', 'created_by', 'type', 'gate', 'outcome', 'wall_min', 'turns', 'debug_iter', 'review_iter', 'retries', 'watchdog_suspect', 'follow_ups', 'tokens_peak', 'xte_alarms', 'incident', 'review_model', 'worker_model', 'review_verdicts', 'review_hit', 'review_blockers_max']) {
      assert.ok(key in byId.clean, `既有行字段 ${key} 不动`);
    }
    assert.equal(summary.total_merge_conflicts, 1);
    assert.equal(summary.total_merge_reworks, 1);
    assert.deepEqual(summary.integration, {
      verifications: 3,
      by_mode: { fastpath: 1, full: 1, batch: 1, skipped: 0, none: 0 },
      avg_lock_wait_ms: 1500, // (100 + 4100 + 300) / 3
      avg_verify_ms: 40_000, // (0 + 61000 + 59000) / 3
      avg_quiet_wait_ms: 333, // (0 + 900 + 100) / 3
    });
    for (const key of ['window_days', 'tasks_started', 'queue', 'settled', 'merged', 'merge_rate', 'avg_merged_wall_min', 'total_turns', 'total_debug_iter', 'total_review_iter', 'total_retries', 'total_watchdog_suspect', 'total_follow_ups', 'total_tokens_peak', 'near_miss', 'review_divergence']) {
      assert.ok(key in summary, `既有汇总字段 ${key} 不动`);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('collectStatsSummary：零整合样本形态稳定（计数 0、均值 null，不抛错）', () => {
  const repo = tempRepo([{ id: 'only-worker', events: [{ type: 'worker_done' }] }]);
  const { summary } = collectStatsSummary(repo, { days: 7 });
  try {
    assert.equal(summary.total_merge_conflicts, 0);
    assert.equal(summary.total_merge_reworks, 0);
    assert.deepEqual(summary.integration, {
      verifications: 0,
      by_mode: { fastpath: 0, full: 0, batch: 0, skipped: 0, none: 0 },
      avg_lock_wait_ms: null,
      avg_verify_ms: null,
      avg_quiet_wait_ms: null,
    });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
