// lock.mjs — 引擎安装锁（版本 + 每文件 sha256），供 doctor 检漂移、upgrade 对账。
// lock 文件是生成物，建议随仓库提交：团队成员 clone 后 doctor 能立刻发现引擎文件漂移。

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LOCK_FILE = '.dockmaster/engine.lock.json';

/** 引擎指纹：文本文件按 LF 归一再哈希——同一内容在 LF/CRLF 检出下锁值一致，
 *  避免 Windows core.autocrlf=true 的仓库因检出换行而报假漂移。引擎面全部是文本文件。 */
function sha256Text(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  return createHash('sha256').update(text).digest('hex');
}

/** 递归收集文件（跳过隐藏目录与 node_modules）。 */
function walk(abs, out) {
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    return;
  }
  if (st.isFile()) {
    out.push(abs);
    return;
  }
  if (!st.isDirectory()) return;
  let entries;
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    walk(path.join(abs, e.name), out);
  }
}

/** 清单里 engine 面的全部文件（code + templates + tests + docs + manifest 自身）。 */
export function collectEngineFiles(repoRoot, manifest) {
  const rels = [];
  for (const key of ['code', 'templates', 'tests', 'docs']) {
    for (const rel of Array.isArray(manifest.engine?.[key]) ? manifest.engine[key] : []) rels.push(rel);
  }
  rels.push('.dockmaster/engine-manifest.json');

  const files = new Map(); // rel -> abs（去重）
  for (const rel of rels) {
    const abs = path.join(repoRoot, rel);
    const found = [];
    walk(abs, found);
    for (const f of found) {
      const r = path.relative(repoRoot, f).replace(/\\/g, '/');
      if (!files.has(r)) files.set(r, f);
    }
  }
  return [...files.values()].sort();
}

/** 计算锁内容。 */
export function computeEngineLock(repoRoot, manifest) {
  const files = collectEngineFiles(repoRoot, manifest);
  const map = {};
  for (const f of files) {
    map[path.relative(repoRoot, f).replace(/\\/g, '/')] = sha256Text(f);
  }
  return {
    engine: {
      name: manifest.name ?? 'dockmaster',
      version: manifest.version ?? '0.0.0',
      descriptorVersion: manifest.descriptorVersion ?? 1,
    },
    generatedAt: new Date().toISOString(),
    files: map,
  };
}

/** 读锁（缺失/损坏返回 null）。 */
export function readLock(repoRoot) {
  try {
    return JSON.parse(fs.readFileSync(path.join(repoRoot, LOCK_FILE), 'utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
}

/** 写锁（原子）。 */
export function writeLock(repoRoot, lock) {
  const file = path.join(repoRoot, LOCK_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(lock, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return file;
}

/**
 * 对比锁与当前引擎文件。
 * @returns {{ok: boolean, missing: string[], changed: string[], extra: string[], lock: object|null}}
 */
export function verifyLock(repoRoot, manifest) {
  const lock = readLock(repoRoot);
  if (!lock) return { ok: false, missing: [], changed: [], extra: [], lock: null };
  const current = computeEngineLock(repoRoot, manifest);
  const missing = [];
  const changed = [];
  for (const [rel, hash] of Object.entries(lock.files ?? {})) {
    if (!(rel in current.files)) missing.push(rel);
    else if (current.files[rel] !== hash) changed.push(rel);
  }
  const extra = Object.keys(current.files).filter((rel) => !(rel in (lock.files ?? {})));
  return { ok: !missing.length && !changed.length && !extra.length, missing, changed, extra, lock };
}
