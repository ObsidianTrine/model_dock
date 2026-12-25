// ingest.mjs — events.jsonl → facts.ndjson。
//
// 幂等策略：按 fact_id（内容哈希）去重。增量 ingest 也扫描全量事件，只追加新事实——
// 任务量在万级以内时这比维护复杂水位线更可靠（迟到事件、手工补事件都不会漏）。
// --rebuild 则清空事实层重算，用于 schema 升级或口径修正。

import fs from 'node:fs';
import path from 'node:path';

import { findCard, parseCard, queueRoot } from '../orchestrator/queue.mjs';
import { normalizeEvent, taskFactId } from './schema.mjs';
import {
  appendNdjson,
  ensureMetricsDirs,
  factsPath,
  readFacts,
  readWatermarks,
  writeFileAtomic,
  writeWatermarks,
} from './store.mjs';

function readProjectName(repoRoot) {
  try {
    let text = fs.readFileSync(path.join(repoRoot, '.dockmaster', 'workflow.json'), 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const cfg = JSON.parse(text);
    if (typeof cfg.projectName === 'string' && cfg.projectName.trim()) return cfg.projectName.trim();
  } catch {
    /* 缺配置时回落目录名：指标层不因项目配置缺失而不可用 */
  }
  return path.basename(path.resolve(repoRoot));
}

function readEventsFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { events: [], badLines: 0 };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const events = [];
  let badLines = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object' && typeof obj.type === 'string') events.push(obj);
      else badLines += 1;
    } catch {
      badLines += 1;
    }
  }
  return { events, badLines };
}

export function listTaskLogs(repoRoot) {
  const logsRoot = path.join(repoRoot, '.dockmaster', 'state', 'logs');
  let names = [];
  try {
    names = fs.readdirSync(logsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  const out = [];
  for (const taskId of names.sort()) {
    const file = path.join(logsRoot, taskId, 'events.jsonl');
    if (fs.existsSync(file)) out.push({ taskId, file });
  }
  return out;
}

function readCardMeta(repoRoot, taskId) {
  try {
    const root = queueRoot(repoRoot);
    const found = findCard(root, taskId);
    if (!found) return null;
    const text = fs.readFileSync(found.path, 'utf8');
    const { meta } = parseCard(text, found.path);
    return {
      state: found.state,
      path: path.relative(repoRoot, found.path),
      type: meta.type ?? 'unknown',
      gate: meta.gate ?? 'unknown',
      tier: meta.tier ?? null,
      priority: meta.priority ?? 'normal',
      created_by: meta.created_by ?? 'unknown',
      files_hint: Array.isArray(meta.files_hint) ? meta.files_hint : [],
      budget: meta.budget ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * 执行 ingest。
 * @param {string} repoRoot
 * @param {{rebuild?: boolean}} opts
 */
export function ingest(repoRoot, opts = {}) {
  ensureMetricsDirs(repoRoot);
  const project = readProjectName(repoRoot);
  const logs = listTaskLogs(repoRoot);
  const existing = opts.rebuild ? { facts: [] } : readFacts(repoRoot);
  const seen = new Set(existing.facts.map((f) => f.fact_id));
  const batch = [];
  const wm = readWatermarks(repoRoot);
  let eventsRead = 0;
  let badLines = 0;

  for (const { taskId, file } of logs) {
    const { events, badLines: bad } = readEventsFile(file);
    badLines += bad;
    eventsRead += events.length;
    const firstTs = events[0]?.ts ?? new Date().toISOString();
    const card = readCardMeta(repoRoot, taskId);
    // 任务事实只由“卡面内容”决定，不把 state/path 算进种子：卡在 7 个状态目录间移动
    // 不应产生新事实（否则每次 move 都多一条 task fact，污染 fact 计数与去重）。
    const taskSeed = card
      ? JSON.stringify({
        type: card.type,
        gate: card.gate,
        tier: card.tier,
        priority: card.priority,
        created_by: card.created_by,
        files_hint: card.files_hint,
        budget: card.budget,
      })
      : `${taskId}:${firstTs}`;
    const taskFact = {
      schema: 'dockmaster.fact/v1',
      fact_id: taskFactId(taskId, taskSeed),
      kind: 'task',
      task_id: taskId,
      seq: 0,
      ts: firstTs,
      type: 'task_meta',
      stage: 'intake',
      actor: 'orchestrator',
      outcome: 'unknown',
      duration_ms: null,
      attrs: {
        project,
        task_id: taskId,
        type: card?.type ?? 'unknown',
        gate: card?.gate ?? 'unknown',
        tier: card?.tier ?? null,
        priority: card?.priority ?? 'normal',
        created_by: card?.created_by ?? 'unknown',
        files_hint_count: card?.files_hint?.length ?? 0,
        budget: card?.budget ?? null,
      },
    };
    if (!seen.has(taskFact.fact_id)) {
      seen.add(taskFact.fact_id);
      batch.push(taskFact);
    }

    let maxSeq = 0;
    for (const raw of events) {
      const fact = normalizeEvent(taskId, raw);
      if (fact.seq != null && fact.seq > maxSeq) maxSeq = fact.seq;
      if (seen.has(fact.fact_id)) continue;
      seen.add(fact.fact_id);
      batch.push(fact);
    }
    wm.tasks[taskId] = {
      last_seq: maxSeq,
      events: events.length,
      updated_at: new Date().toISOString(),
    };
  }

  if (opts.rebuild) {
    writeFileAtomic(factsPath(repoRoot), batch.map((f) => JSON.stringify(f)).join('\n') + (batch.length ? '\n' : ''));
  } else {
    appendNdjson(factsPath(repoRoot), batch);
  }
  writeWatermarks(repoRoot, wm);

  return {
    project,
    tasks: logs.length,
    events_read: eventsRead,
    new_facts: batch.length,
    bad_lines: badLines,
    rebuild: opts.rebuild === true,
  };
}
