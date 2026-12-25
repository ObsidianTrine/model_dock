// memory-extract.mjs — 偏好提取（T-8 阶段三）：扫事件账的人工批示 → 记忆候选。
// 数据源：state/logs/<task-id>/events.jsonl 增量（光标 extract-state.json 记每任务已扫 seq）。
// 提取规则（v1 刻意窄，低噪声优先——调研报告 §8.4）：
//   human_gate{decision:'rejected', reason} → feedback 候选（gate.mjs:336 形态）
//   human_gate{decision:'retry', note}      → feedback 候选（gate.mjs:359 形态）
//   blocked{cause|hint 非空} 且 reason 不属机械跳过清单 → project 候选
// approved / awaiting_human 不提取（前者无 reason 字段，后者原因多为流程态）。
// 去重：锚点已在任一条目 source 或任一候选 anchors 里 → 跳过。上限 maxCandidates（缺省 5），
// 被上限截掉的事件同样推进光标（视为已消费，防积压重复扫描——设计 §4.3 口径）。
// dry=true：零写入（不落候选、不推进光标）。
// 并发：调用方持有调度器锁（cmdNightly 开头 acquireSchedulerLock）或人工 CLI 单实例，
// 本模块不加锁。候选 frontmatter 用扁平键（entry-name/entry-description 内联）——
// memory-store 的极简解析器只认 "key: value"（设计 §4.3 嵌套形态的实施简化）。
//
// 零第三方依赖；纯 Node 标准库。

import fs from 'node:fs';
import path from 'node:path';
import { statePath, logsDir, projectPath } from './paths.mjs';
import { readEvents, toIsoLocal } from './events.mjs';
import { readLockJson, writeLockAtomic } from './lockio.mjs';
import { candidatesDir } from './memory-store.mjs';

export const EXTRACT_MAX_CANDIDATES = 5;

/** 机械原因跳过清单：预算熔断/配置漂移类 blocked 是流程态，不是可沉淀的偏好。 */
export const MECHANICAL_BLOCK_REASONS = new Set([
  'max_test_iterations',
  'max_review_iterations',
  'max_merge_retries',
  'config_drift',
  'gate_preflight_failed',
]);

const cursorFileOf = (repoRoot) => statePath(repoRoot, 'memory', 'extract-state.json');

function readCursor(repoRoot) {
  const j = readLockJson(cursorFileOf(repoRoot));
  return j && typeof j === 'object' && j.scanned && typeof j.scanned === 'object'
    ? { scanned: { ...j.scanned } }
    : { scanned: {} };
}

function readFrontmatter(file) {
  try {
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(file, 'utf8'));
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

/** 收集已消费锚点：入库条目的 source 字段（空格分隔多锚点）+ 在途候选的 anchors 内联数组。 */
function existingAnchors(repoRoot) {
  const anchors = new Set();
  const entriesDir = projectPath(repoRoot, 'memory', 'entries');
  let entryFiles = [];
  try {
    entryFiles = fs.readdirSync(entriesDir).filter((f) => f.endsWith('.md'));
  } catch {
    /* entries/ 不存在：初装合法态 */
  }
  for (const f of entryFiles) {
    const src = /^source:\s*(.+)$/m.exec(readFrontmatter(path.join(entriesDir, f)))?.[1] ?? '';
    for (const a of src.split(/\s+/).filter(Boolean)) anchors.add(a);
  }
  let candFiles = [];
  try {
    candFiles = fs.readdirSync(candidatesDir(repoRoot)).filter((f) => f.endsWith('.md'));
  } catch {
    /* candidates/ 不存在 */
  }
  for (const f of candFiles) {
    const am = /^anchors:\s*\[(.*)\]\s*$/m.exec(readFrontmatter(path.join(candidatesDir(repoRoot), f)));
    if (am) {
      for (const a of am[1].split(',').map((s) => s.trim()).filter(Boolean)) anchors.add(a);
    }
  }
  return anchors;
}

/** 批示原文 → slug（只留小写字母/数字/短横线，截 24；退化为 memo 由调用方加序号）。
 *  ASCII-only：必须与 memory-store 的 MEMORY_SLUG_RE 对齐——曾保留中文段导致提取产的
 *  候选被 promote 的 slug 校验整批拒绝（中文批示永远无法入库，2026-12-17 实测发现）。 */
function slugifyEvidence(text) {
  const slug = String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/g, '');
  return slug || 'memo';
}

/**
 * 增量提取记忆候选。
 * @returns {{produced:number, totalPending:number, dry:boolean, scannedTasks:number}}
 */
export function runMemoryExtraction(repoRoot, { dry = false, maxCandidates = EXTRACT_MAX_CANDIDATES } = {}) {
  const { scanned } = readCursor(repoRoot);
  const seen = existingAnchors(repoRoot);
  const picked = []; // {anchor, type, evidence, slug}
  const logsRoot = logsDir(repoRoot);
  let taskDirs = [];
  try {
    taskDirs = fs.readdirSync(logsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch {
    taskDirs = []; // 无 logs/：初装合法态
  }

  for (const taskId of taskDirs) {
    const from = scanned[taskId] ?? 0;
    const evts = readEvents(path.join(logsRoot, taskId));
    for (const e of evts) {
      if (typeof e.seq !== 'number' || e.seq <= from) continue;
      const anchor = `task/${taskId}#${e.seq}`;
      let type = null;
      let evidence = '';
      if (e.type === 'human_gate' && e.decision === 'rejected' && e.reason) {
        type = 'feedback';
        evidence = e.reason;
      } else if (e.type === 'human_gate' && e.decision === 'retry' && e.note) {
        type = 'feedback';
        evidence = e.note;
      } else if (e.type === 'blocked' && !MECHANICAL_BLOCK_REASONS.has(String(e.reason ?? '')) && (e.cause || e.hint)) {
        type = 'project';
        evidence = e.cause || e.hint;
      }
      if (!type) continue;
      if (seen.has(anchor)) continue;
      seen.add(anchor);
      if (picked.length < maxCandidates) {
        const clean = String(evidence).replace(/\s*\n\s*/g, ' ').trim().slice(0, 120);
        picked.push({ anchor, type, evidence: clean, slug: slugifyEvidence(clean) });
      }
    }
    // 光标无条件推进到该任务最新 seq（含超上限被截掉的事件：视为已消费）
    const lastSeq = evts.length ? evts[evts.length - 1].seq : from;
    if (typeof lastSeq === 'number' && lastSeq > from) scanned[taskId] = lastSeq;
  }

  let written = 0;
  if (!dry && picked.length) {
    const dir = candidatesDir(repoRoot);
    fs.mkdirSync(dir, { recursive: true });
    const now = toIsoLocal();
    const stamp = `${now.slice(0, 10).replace(/-/g, '')}-${now.slice(11, 19).replace(/:/g, '')}`;
    for (const c of picked) {
      let n = 0;
      let id;
      do {
        id = `memc-${stamp}-${c.slug}${n ? `-${n}` : ''}`;
        n += 1;
      } while (fs.existsSync(path.join(dir, `${id}.md`)) && n < 100);
      const doc = [
        '---',
        `id: ${id}`,
        `type: ${c.type}`,
        `anchors: [${c.anchor}]`,
        `evidence: ${c.evidence}`,
        `entry-name: ${c.slug}`,
        `entry-description: ${c.evidence.slice(0, 60)}`,
        '---',
        '',
        '[Current]',
        `${c.evidence}（批示原文照录，措辞未润色——批准后可在 entries/ 直接润改）`,
        '',
      ].join('\n');
      if (writeLockAtomic(path.join(dir, `${id}.md`), doc)) written += 1;
    }
  }
  if (!dry) {
    const doc = `${JSON.stringify({ scanned, updatedAt: toIsoLocal() }, null, 2)}\n`;
    fs.mkdirSync(path.dirname(cursorFileOf(repoRoot)), { recursive: true });
    writeLockAtomic(cursorFileOf(repoRoot), doc);
  }

  let totalPending = 0;
  try {
    totalPending = fs.readdirSync(candidatesDir(repoRoot)).filter((f) => f.endsWith('.md')).length;
  } catch {
    totalPending = 0;
  }
  return { produced: dry ? picked.length : written, totalPending, dry, scannedTasks: Object.keys(scanned).length };
}
