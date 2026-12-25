#!/usr/bin/env node
// ship-selfcheck.mjs — 任务卡机器自检清单执行器（零第三方依赖）。
//
// 用法：
//   node .dockmaster/scripts/ship-selfcheck.mjs <checklist.json> [--root <repoRoot>] [--json]
//
// 清单形态（`{ "checks": [...] }` 或裸数组）：
//   { "type": "grepZero",      "pattern": "oldName", "paths": ["src/"] }
//   { "type": "countAtLeast",  "pattern": "foo", "min": 3, "paths": ["src/"] }
//   { "type": "countEqual",    "pattern": "bar", "count": 2, "paths": ["src/"] }
//   { "type": "tagBalance",    "open": "<div", "close": "</div>", "paths": ["page.html"] }
//   { "type": "jsSyntax",      "paths": ["src/"] }
//   { "type": "cssBraces",     "paths": ["styles.css"] }
//   { "type": "fileSizeMaxKB", "maxKB": 100, "paths": ["src/"] }
//   { "type": "noExternalRefs","paths": ["page.html"], "allow": ["https://example.com"] }
//
// 语义：
//   - paths 支持文件、目录、`*` / `**` glob；目录递归；跳过 node_modules/.git/state/worktrees。
//   - grepZero / count* 的 pattern 是正则字符串；可选 flags（缺省 "g" 用于计数，"i" 可加）。
//   - jsSyntax 用 `node --check` 逐文件检查；cssBraces 只做花括号配对。
//   - 任一检查失败 exit 1；清单非法 exit 2；全绿 exit 0，输出 PASS 原文供贴报告。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set(['node_modules', '.git', 'state', 'worktrees']);

function globToRegExp(glob) {
  const p = String(glob ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  let re = '^';
  for (let i = 0; i < p.length; i += 1) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        i += 1;
        if (p[i + 1] === '/') {
          i += 1;
          re += '(?:.*/)?';
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`${re}$`);
}

function walkFiles(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        walk(path.join(dir, e.name));
      } else {
        out.push(path.join(dir, e.name));
      }
    }
  };
  walk(root);
  return out;
}

function resolveTargets(root, paths, allFiles) {
  const list = Array.isArray(paths) ? paths.map(String) : [];
  if (!list.length) return allFiles;
  const selected = new Set();
  for (const raw of list) {
    const p = raw.replace(/\\/g, '/');
    const abs = path.resolve(root, p);
    let st = null;
    try {
      st = fs.statSync(abs);
    } catch {
      /* glob 或不存在 */
    }
    if (st?.isFile()) {
      selected.add(abs);
      continue;
    }
    if (st?.isDirectory()) {
      for (const f of allFiles) if (f === abs || f.startsWith(`${abs}${path.sep}`)) selected.add(f);
      continue;
    }
    const re = globToRegExp(p);
    for (const f of allFiles) {
      const rel = path.relative(root, f).replace(/\\/g, '/');
      if (re.test(rel)) selected.add(f);
    }
  }
  return [...selected].sort();
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function countMatches(text, pattern, flags = 'g') {
  const f = flags.includes('g') ? flags : `${flags}g`;
  const re = new RegExp(pattern, f);
  return [...text.matchAll(re)].length;
}

function countLiteral(text, literal) {
  const s = String(literal ?? '');
  if (!s) return 0;
  let n = 0;
  let i = 0;
  for (;;) {
    const j = text.indexOf(s, i);
    if (j === -1) return n;
    n += 1;
    i = j + s.length;
  }
}

function checkOne(check, { root, allFiles }) {
  const type = String(check?.type ?? '');
  const targets = resolveTargets(root, check?.paths, allFiles);
  const rel = (f) => path.relative(root, f).replace(/\\/g, '/');
  const fail = (detail) => ({ ok: false, detail, files: targets.map(rel) });
  const pass = (detail) => ({ ok: true, detail });
  const needsPaths = () => !Array.isArray(check?.paths) || !check.paths.length;

  if (!type) return fail('缺少 type');
  if (type === 'grepZero') {
    if (needsPaths()) return fail('grepZero 缺少 paths');
    const pattern = String(check.pattern ?? '');
    if (!pattern) return fail('grepZero 缺少 pattern');
    const flags = String(check.flags ?? '');
    const hits = [];
    for (const f of targets) {
      const m = readText(f).match(new RegExp(pattern, flags.includes('g') ? flags : `${flags}g`));
      if (m) hits.push(`${rel(f)}（${m.length} 处）`);
    }
    return hits.length ? fail(`命中禁词：${hits.join(' · ')}`) : pass('禁词归零');
  }
  if (type === 'countAtLeast' || type === 'countEqual') {
    if (needsPaths()) return fail(`${type} 缺少 paths`);
    const pattern = String(check.pattern ?? '');
    if (!pattern) return fail(`${type} 缺少 pattern`);
    const want = type === 'countAtLeast' ? Number(check.min ?? check.count ?? 1) : Number(check.count ?? check.exact ?? 0);
    if (!Number.isInteger(want) || want < 0) return fail(`${type} 的计数不合法`);
    const total = targets.reduce((n, f) => n + countMatches(readText(f), pattern, String(check.flags ?? '')), 0);
    if (type === 'countAtLeast') return total >= want ? pass(`计数 ${total} ≥ ${want}`) : fail(`计数 ${total} < ${want}`);
    return total === want ? pass(`计数 ${total} = ${want}`) : fail(`计数 ${total} ≠ ${want}`);
  }
  if (type === 'tagBalance') {
    if (needsPaths()) return fail('tagBalance 缺少 paths');
    const open = String(check.open ?? '');
    const close = String(check.close ?? '');
    if (!open || !close) return fail('tagBalance 缺少 open/close');
    let opens = 0;
    let closes = 0;
    for (const f of targets) {
      const t = readText(f);
      opens += countLiteral(t, open);
      closes += countLiteral(t, close);
    }
    return opens === closes ? pass(`配对 ${opens} = ${closes}`) : fail(`不配对：open ${opens} / close ${closes}`);
  }
  if (type === 'jsSyntax') {
    const bad = [];
    for (const f of targets) {
      if (!/\.(?:mjs|cjs|js)$/i.test(f)) continue;
      const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
      if (r.status !== 0) bad.push(`${rel(f)}：${(r.stderr || '').trim().split(/\r?\n/).slice(0, 2).join(' / ')}`);
    }
    return bad.length ? fail(`语法错误：${bad.join(' · ')}`) : pass('JS 语法通过');
  }
  if (type === 'cssBraces') {
    let opens = 0;
    let closes = 0;
    for (const f of targets) {
      const t = readText(f);
      opens += countLiteral(t, '{');
      closes += countLiteral(t, '}');
    }
    return opens === closes ? pass(`花括号 ${opens} = ${closes}`) : fail(`花括号不配对：{ ${opens} / } ${closes}`);
  }
  if (type === 'fileSizeMaxKB') {
    const maxKB = Number(check.maxKB ?? check.max ?? 0);
    if (!(maxKB > 0)) return fail('fileSizeMaxKB 缺少 maxKB');
    const big = targets
      .map((f) => ({ f, kb: fs.statSync(f).size / 1024 }))
      .filter((x) => x.kb > maxKB)
      .map((x) => `${rel(x.f)}（${x.kb.toFixed(1)}KB > ${maxKB}KB）`);
    return big.length ? fail(`文件超限：${big.join(' · ')}`) : pass(`全部 ≤ ${maxKB}KB`);
  }
  if (type === 'noExternalRefs') {
    const allow = Array.isArray(check.allow) ? check.allow.map(String) : [];
    const external = /(?:src|href)\s*=\s*["']((?:https?:)?\/\/[^"']+)["']/gi;
    const cssUrl = /url\(\s*["']?((?:https?:)?\/\/[^"')]+)["']?\s*\)/gi;
    const hits = [];
    for (const f of targets) {
      const t = readText(f);
      const urls = [...t.matchAll(external), ...t.matchAll(cssUrl)].map((m) => m[1]);
      for (const url of urls) {
        if (allow.some((a) => url.includes(a))) continue;
        hits.push(`${rel(f)}：${url}`);
      }
    }
    return hits.length ? fail(`存在外部引用：${hits.join(' · ')}`) : pass('无外部引用');
  }
  return fail(`未知 type：${type}`);
}

export function runChecklist(checklist, { root = process.cwd() } = {}) {
  const checks = Array.isArray(checklist) ? checklist : checklist?.checks;
  if (!Array.isArray(checks)) throw new Error('清单必须是数组或 { checks: [...] }');
  const repo = path.resolve(root);
  const allFiles = walkFiles(repo);
  return checks.map((check, i) => {
    const r = checkOne(check, { root: repo, allFiles });
    return { index: i + 1, type: String(check?.type ?? ''), ...r };
  });
}

function parseArgs(argv) {
  const args = { file: null, root: process.cwd(), json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--root') args.root = argv[++i] ?? args.root;
    else if (!a.startsWith('--') && !args.file) args.file = a;
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.file) {
    console.error('用法：node .dockmaster/scripts/ship-selfcheck.mjs <checklist.json> [--root <repoRoot>] [--json]');
    process.exit(2);
  }
  let checklist;
  try {
    checklist = JSON.parse(fs.readFileSync(args.file, 'utf8').replace(/^﻿/, ''));
  } catch (e) {
    console.error(`✗ 清单不可读/非 JSON：${e.message}`);
    process.exit(2);
  }
  let results;
  try {
    results = runChecklist(checklist, { root: args.root });
  } catch (e) {
    console.error(`✗ ${e.message}`);
    process.exit(2);
  }
  if (args.json) {
    console.log(JSON.stringify({ ok: results.every((r) => r.ok), results }, null, 2));
  } else {
    for (const r of results) console.log(`${r.ok ? '✓' : '✗'} [${r.index}] ${r.type}：${r.detail}`);
    console.log(`ship-selfcheck：${results.every((r) => r.ok) ? 'GREEN' : 'RED'}（${results.length} 项）`);
  }
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) main();
