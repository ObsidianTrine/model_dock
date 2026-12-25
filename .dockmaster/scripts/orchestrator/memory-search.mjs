// memory-search.mjs — 情节检索（T-8 阶段四）：跨任务全文检索入口（无索引全扫）。
// 扫描域（--scope，缺省 all）：events = state/logs/*/events.jsonl（原始行，含半行容错由
// 逐行子串天然承担）；cards = queue 七目录任务卡；research = state/research/**/*.md（调研
// brief 与 topic 清单）。匹配 = 整行大小写不敏感子串（中文天然命中；英文无词干还原——
// 能力边界显式声明）。排序 = 命中计次降序 → 文件 mtime 新者先。limit 截断并回报 total。
// 不含 worktree NOTES.md：finish 成功即清理（feature-branch.mjs 收尾步），纳入扫描域会
// 制造「时有时无」的假象。
// 无索引无缓存：每次全扫（本地 MB 级、秒级完成；不设性能验收数值，只验功能正确——设计 §4.4）。
// 零第三方依赖；纯 Node 标准库。

import fs from 'node:fs';
import path from 'node:path';
import { logsDir, queueDir, statePath } from './paths.mjs';

const QUEUE_STATES = ['pending', 'running', 'reviewing', 'awaiting-human', 'merged', 'failed', 'blocked'];
const LINE_DISPLAY_MAX = 200;

/** 递归收集目录下全部 .md 文件（research 域用；目录缺失返回空）。 */
function collectMdFiles(root) {
  const out = [];
  let stack;
  try {
    stack = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of stack) {
    const p = path.join(root, d.name);
    if (d.isDirectory()) out.push(...collectMdFiles(p));
    else if (d.name.endsWith('.md')) out.push(p);
  }
  return out;
}

/** 单文件逐行匹配：返回该文件的命中行（text 截断展示、weight=行内命中计次）。 */
function matchFile(file, displayFile, q, task) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const hits = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i].toLowerCase();
    let weight = 0;
    let pos = lower.indexOf(q);
    while (pos !== -1) {
      weight += 1;
      pos = lower.indexOf(q, pos + q.length);
    }
    if (weight > 0) {
      hits.push({ file: displayFile, lineNo: i + 1, text: lines[i].trim().slice(0, LINE_DISPLAY_MAX), weight, task: task ?? null, mtime: 0 });
    }
  }
  return hits;
}

/**
 * 跨任务检索。
 * @param {string} repoRoot 仓库根
 * @param {string} query 查询词（非空；大小写不敏感子串）
 * @param {{limit?:number, scope?:string}} opts scope ∈ all|events|cards|research（未知值按 all）
 * @returns {{hits:Array, total:number}}
 */
export function searchMemory(repoRoot, query, { limit = 20, scope = 'all' } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return { hits: [], total: 0 };
  const s = ['all', 'events', 'cards', 'research'].includes(scope) ? scope : 'all';
  const want = { events: s === 'all' || s === 'events', cards: s === 'all' || s === 'cards', research: s === 'all' || s === 'research' };

  let hits = [];
  if (want.events) {
    const root = logsDir(repoRoot);
    let taskDirs = [];
    try {
      taskDirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    } catch {
      taskDirs = [];
    }
    for (const task of taskDirs) {
      const file = path.join(root, task, 'events.jsonl');
      hits.push(...matchFile(file, path.join('.dockmaster', 'state', 'logs', task, 'events.jsonl'), q, task));
    }
  }
  if (want.cards) {
    const qroot = queueDir(repoRoot);
    for (const state of QUEUE_STATES) {
      const dir = path.join(qroot, state);
      let files = [];
      try {
        files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
      } catch {
        continue;
      }
      for (const f of files) {
        hits.push(...matchFile(path.join(dir, f), path.join('.dockmaster', 'state', 'queue', state, f), q, null));
      }
    }
  }
  if (want.research) {
    const root = statePath(repoRoot, 'research');
    for (const file of collectMdFiles(root)) {
      hits.push(...matchFile(file, path.join('.dockmaster', 'state', 'research', path.relative(root, file)), q, null));
    }
  }

  // mtime 新者先（排序键二）：逐文件 stat（去重缓存）
  const mtimeCache = new Map();
  for (const h of hits) {
    if (!mtimeCache.has(h.file)) {
      try {
        mtimeCache.set(h.file, fs.statSync(path.join(repoRoot, h.file)).mtimeMs);
      } catch {
        mtimeCache.set(h.file, 0);
      }
    }
    h.mtime = mtimeCache.get(h.file);
  }
  hits.sort((a, b) => b.weight - a.weight || b.mtime - a.mtime || (a.file < b.file ? -1 : 1));
  const capped = hits.slice(0, Math.max(1, limit));
  return { hits: capped, total: hits.length };
}
