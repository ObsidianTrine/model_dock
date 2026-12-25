// repo-layout.test.mjs — 目录结构不变量（layout v4）。
// CI/门禁不靠人记：根目录白名单、引擎/项目路径存在、project/ 全覆盖、状态面不入库。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const AGENTS = path.join(REPO, '.dockmaster');

const ROOT_FILES = new Set(['engine-manifest.json', 'engine.lock.json', 'portability-baseline.json', 'workflow.json', 'workflow.schema.json']);
const ROOT_DIRS = new Set([
  'scripts',
  'hooks',
  'hosts',
  'profiles',
  'templates',
  'tests',
  'docs',
  'reference',
  'conventions',
  'workflows',
  'skills',
  'project',
  'state',
  'worktrees',
]);

function walk(dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walk(abs, out);
    else out.push(abs);
  }
  return out;
}

test('I1 根目录白名单：契约文件 + 引擎/项目/状态三类目录，别无他物', () => {
  const unexpected = fs.readdirSync(AGENTS).filter((name) => {
    const st = fs.statSync(path.join(AGENTS, name));
    return st.isDirectory() ? !ROOT_DIRS.has(name) : !ROOT_FILES.has(name);
  });
  assert.deepEqual(unexpected, [], `根目录出现未登记条目：${unexpected.join(', ')}`);
});

test('I2 manifest 的引擎/项目路径全部存在（防止 rename 后清单失真）', () => {
  const man = JSON.parse(fs.readFileSync(path.join(AGENTS, 'engine-manifest.json'), 'utf8'));
  const missing = [];
  for (const key of ['code', 'templates', 'tests', 'docs']) {
    for (const rel of man.engine?.[key] ?? []) if (!fs.existsSync(path.join(REPO, rel))) missing.push(`engine.${key}: ${rel}`);
  }
  for (const key of ['config', 'code', 'docs', 'evals']) {
    for (const rel of man.project?.[key] ?? []) if (!fs.existsSync(path.join(REPO, rel))) missing.push(`project.${key}: ${rel}`);
  }
  assert.deepEqual(missing, [], `manifest 指向不存在的路径：\n${missing.join('\n')}`);
});

test('I3 project/ 下每个文件都被 manifest.project 覆盖', () => {
  const man = JSON.parse(fs.readFileSync(path.join(AGENTS, 'engine-manifest.json'), 'utf8'));
  const roots = ['config', 'code', 'docs', 'evals'].flatMap((k) => man.project?.[k] ?? []);
  const uncovered = walk(path.join(AGENTS, 'project'))
    .map((abs) => path.relative(REPO, abs).replace(/\\/g, '/'))
    .filter((rel) => !roots.some((r) => rel === r || rel.startsWith(r.endsWith('/') ? r : `${r}/`)));
  assert.deepEqual(uncovered, [], `project/ 下有文件未登记进 manifest：\n${uncovered.join('\n')}`);
});

test('I4 状态面不入库（git ls-files .dockmaster/state 为空）', (t) => {
  let out = '';
  try {
    out = execFileSync('git', ['ls-files', '.dockmaster/state'], { cwd: REPO, encoding: 'utf8' }).trim();
  } catch {
    t.skip('非 git 工作树');
    return;
  }
  assert.equal(out, '', `状态面文件被跟踪：\n${out}`);
});

test('I5 引擎面无旧状态面字面量（仅跨组件 marker 契约文件豁免）', () => {
  const EXEMPT = new Set([
    '.dockmaster/scripts/feature-branch.mjs', // 撞窗 marker：外部机器级 host-guard 写入的跨组件契约
  ]);
  const hits = [];
  for (const abs of [...walk(path.join(AGENTS, 'scripts')), ...walk(path.join(AGENTS, 'hooks'))]) {
    if (!abs.endsWith('.mjs')) continue;
    const rel = path.relative(REPO, abs).replace(/\\/g, '/');
    if (EXEMPT.has(rel)) continue;
    const text = fs.readFileSync(abs, 'utf8');
    if (text.includes('.dockmaster/orchestrator')) hits.push(rel);
  }
  assert.deepEqual(hits, [], `引擎代码出现旧状态面路径：${hits.join(', ')}`);
});
