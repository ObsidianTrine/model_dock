// store.mjs — 指标事实层存储：NDJSON 主存储 + 水位线 + 报告/实验/审计文件。
//
// 真相层级：events.jsonl（原始）→ facts.ndjson（派生、可重建）→ rollups/reports（物化）。
// facts 不是真相源；删除 .dockmaster/state/metrics/ 后重跑 ingest 即可重建。

import fs from 'node:fs';
import path from 'node:path';
import { sha256, stableStringify } from './schema.mjs';

export function metricsRoot(repoRoot) {
  return path.join(repoRoot, '.dockmaster', 'state', 'metrics');
}

export function factsPath(repoRoot) {
  return path.join(metricsRoot(repoRoot), 'facts.ndjson');
}

export function watermarksPath(repoRoot) {
  return path.join(metricsRoot(repoRoot), 'watermarks.json');
}

export function rollupsDir(repoRoot) {
  return path.join(metricsRoot(repoRoot), 'rollups');
}

export function reportsDir(repoRoot) {
  return path.join(metricsRoot(repoRoot), 'reports');
}

export function experimentsDir(repoRoot) {
  return path.join(metricsRoot(repoRoot), 'experiments');
}

export function auditsDir(repoRoot) {
  return path.join(metricsRoot(repoRoot), 'audits');
}

export function ensureMetricsDirs(repoRoot) {
  for (const d of [metricsRoot(repoRoot), rollupsDir(repoRoot), reportsDir(repoRoot), experimentsDir(repoRoot), auditsDir(repoRoot)]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

/** Windows 上 rename 覆盖已有文件可能 EPERM：先删再换，失败回退直接写。 */
export function writeFileAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    try {
      fs.renameSync(tmp, file);
    } catch {
      fs.writeFileSync(file, content, 'utf8');
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }
}

export function writeJsonAtomic(file, value) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJson(file, fallback = null) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** 读 NDJSON；损坏行计数并跳过，绝不因一行坏数据整份报表失败。 */
export function readNdjson(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { items: [], badLines: 0, totalLines: 0 };
  }
  const items = [];
  let badLines = 0;
  let totalLines = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    totalLines += 1;
    try {
      items.push(JSON.parse(line));
    } catch {
      badLines += 1;
    }
  }
  return { items, badLines, totalLines };
}

export function appendNdjson(file, items) {
  if (!items.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${items.map((x) => JSON.stringify(x)).join('\n')}\n`, 'utf8');
}

/** 读事实：按 fact_id 去重（重复 ingest/rebuild 后仍幂等）。 */
export function readFacts(repoRoot) {
  const { items, badLines, totalLines } = readNdjson(factsPath(repoRoot));
  const byId = new Map();
  let duplicates = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object' || !item.fact_id) {
      badLines += 1;
      continue;
    }
    if (byId.has(item.fact_id)) {
      duplicates += 1;
      continue;
    }
    byId.set(item.fact_id, item);
  }
  return { facts: [...byId.values()], badLines, totalLines, duplicates };
}

export function readRawFacts(repoRoot) {
  return readNdjson(factsPath(repoRoot));
}

export function readWatermarks(repoRoot) {
  const wm = readJson(watermarksPath(repoRoot), null);
  if (!wm || typeof wm !== 'object') return { version: 1, tasks: {} };
  if (!wm.tasks || typeof wm.tasks !== 'object') wm.tasks = {};
  return wm;
}

export function writeWatermarks(repoRoot, wm) {
  writeJsonAtomic(watermarksPath(repoRoot), { version: 1, generated_at: new Date().toISOString(), ...wm });
}

/** 事实集合摘要：报表 digest 的一部分，用来判断报表是否已过期。 */
export function factsDigest(facts) {
  const ids = facts.map((f) => f.fact_id).sort();
  return `sha256:${sha256(ids.join('\n'))}`;
}

export function reportDigest(payload) {
  return sha256(stableStringify(payload));
}

export function reportPath(repoRoot, id) {
  return path.join(reportsDir(repoRoot), `${id}.json`);
}

export function reportMarkdownPath(repoRoot, id) {
  return path.join(reportsDir(repoRoot), `${id}.md`);
}

export function latestReportPath(repoRoot) {
  return path.join(reportsDir(repoRoot), 'latest.json');
}

export function writeLatestReport(repoRoot, id) {
  writeJsonAtomic(latestReportPath(repoRoot), { id, written_at: new Date().toISOString() });
}

export function readLatestReportId(repoRoot) {
  const x = readJson(latestReportPath(repoRoot), null);
  return x?.id ?? null;
}

export function listReports(repoRoot) {
  try {
    return fs.readdirSync(reportsDir(repoRoot)).filter((n) => /^[a-f0-9]{64}\.json$/.test(n)).sort();
  } catch {
    return [];
  }
}
