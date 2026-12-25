// audit.mjs — 自动合并抽样与人工审计记录。
//
// 目的：自动合并不是“相信审查”，而是“用抽样估计漏检率”。没有抽样，auto_merge_escape_rate
// 永远是 unknown；有抽样，才能用 Wilson 区间决定是否继续放权。

import fs from 'node:fs';
import path from 'node:path';

import { sha256 } from './schema.mjs';
import { wilson } from './stats.mjs';
import { auditsDir, ensureMetricsDirs, readJson, writeJsonAtomic } from './store.mjs';

export function recordsPath(repoRoot) {
  return path.join(auditsDir(repoRoot), 'records.ndjson');
}

export function readAuditRecords(repoRoot) {
  let text = '';
  try {
    text = fs.readFileSync(recordsPath(repoRoot), 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const x = JSON.parse(line);
      if (x && x.task_id) out.push(x);
    } catch {
      /* 坏记录跳过，doctor 另报 */
    }
  }
  return out;
}

export function recordAudit(repoRoot, { taskId, verdict, severity = null, notes = null, auditor = 'human' }) {
  if (!taskId) throw new Error('audit record 需要 taskId');
  if (!['ok', 'escaped', 'unclear'].includes(verdict)) throw new Error('verdict 必须是 ok|escaped|unclear');
  ensureMetricsDirs(repoRoot);
  const record = {
    ts: new Date().toISOString(),
    task_id: taskId,
    verdict,
    severity,
    notes,
    auditor,
  };
  fs.appendFileSync(recordsPath(repoRoot), `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

/**
 * 抽取自动合并样本。默认 10% 且至少 1 张；已审计过的不重复抽。
 * 抽样确定性：按 sha256(task_id + 日期) 排序，保证同一天重跑结果一致。
 */
export function sampleAutoMerges(repoRoot, views, opts = {}) {
  const n = Number.isInteger(opts.n) && opts.n > 0 ? opts.n : 10;
  const rate = Number.isFinite(opts.rate) && opts.rate > 0 ? opts.rate : 0.1;
  const records = readAuditRecords(repoRoot);
  const audited = new Set(records.map((r) => r.task_id));
  const candidates = views
    .filter((v) => v.auto && v.merged && !audited.has(v.task_id))
    .sort((a, b) => sha256(`audit\u0000${a.task_id}\u0000${opts.date ?? ''}`).localeCompare(sha256(`audit\u0000${b.task_id}\u0000${opts.date ?? ''}`)));
  const take = Math.max(n, Math.ceil(views.filter((v) => v.auto && v.merged).length * rate));
  const picked = candidates.slice(0, take);
  const date = opts.date ?? new Date().toISOString().slice(0, 10);
  const file = path.join(auditsDir(repoRoot), `${date}-sample.json`);
  const sample = {
    id: `audit-${date}`,
    created_at: new Date().toISOString(),
    rule: `auto-merge ${Math.round(rate * 100)}%, min ${n}`,
    tasks: picked.map((v) => ({ task_id: v.task_id, merge_commit: v.mergeCommit, auto: true })),
  };
  ensureMetricsDirs(repoRoot);
  writeJsonAtomic(file, sample);
  return { file, sample, candidates: candidates.length, picked: picked.length };
}

export function auditStats(views, records = []) {
  const auto = views.filter((v) => v.auto && v.merged);
  const byTask = new Map(records.map((r) => [r.task_id, r]));
  const audited = auto.filter((v) => byTask.has(v.task_id));
  const escaped = audited.filter((v) => byTask.get(v.task_id)?.verdict === 'escaped');
  const unclear = audited.filter((v) => byTask.get(v.task_id)?.verdict === 'unclear');
  const ci = wilson(escaped.length, audited.length);
  return {
    auto_merged: auto.length,
    audited: audited.length,
    escaped: escaped.length,
    unclear: unclear.length,
    escape_rate: ci.value,
    escape_ci: ci,
    coverage: auto.length ? audited.length / auto.length : null,
    records: records.length,
  };
}
