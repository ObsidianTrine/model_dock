// templates.test.mjs — 模板落盘与 AGENTS.md 代码格式节单测。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureTemplateFile, buildAgentsMd } from '../scripts/lib/scaffold.mjs';

function tmpRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'templates-'));
  fs.mkdirSync(path.join(dir, '.dockmaster', 'templates', 'clang-format'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.dockmaster', 'templates', 'clang-format', 'clang-format'), 'ColumnLimit: 90\n');
  return dir;
}

test('ensureTemplateFile：缺失时落盘，二次运行保持不动', () => {
  const repo = tmpRepo();
  const entry = { template: 'clang-format/clang-format', to: '.clang-format' };
  const first = ensureTemplateFile(repo, entry);
  assert.equal(first.status, 'created');
  assert.equal(fs.readFileSync(path.join(repo, '.clang-format'), 'utf8'), 'ColumnLimit: 90\n');
  assert.equal(ensureTemplateFile(repo, entry).status, 'kept');
});

test('ensureTemplateFile：项目已有副本不被覆盖', () => {
  const repo = tmpRepo();
  fs.writeFileSync(path.join(repo, '.clang-format'), 'custom\n');
  const r = ensureTemplateFile(repo, { template: 'clang-format/clang-format', to: '.clang-format' });
  assert.equal(r.status, 'kept');
  assert.equal(fs.readFileSync(path.join(repo, '.clang-format'), 'utf8'), 'custom\n');
});

test('ensureTemplateFile：dry-run 不写盘', () => {
  const repo = tmpRepo();
  const r = ensureTemplateFile(repo, { template: 'clang-format/clang-format', to: '.clang-format' }, { dryRun: true });
  assert.equal(r.status, 'created');
  assert.equal(fs.existsSync(path.join(repo, '.clang-format')), false);
});

test('ensureTemplateFile：源缺失与目标非法', () => {
  const repo = tmpRepo();
  assert.equal(ensureTemplateFile(repo, { template: 'nope/x', to: '.x' }).status, 'missing');
  assert.equal(ensureTemplateFile(repo, { template: 'clang-format/clang-format', to: '../escape' }).status, 'invalid');
  assert.equal(ensureTemplateFile(repo, { template: 'clang-format/clang-format', to: 'D:/abs/.clang-format' }).status, 'invalid');
});

test('buildAgentsMd：声明 format 时包含代码格式节', () => {
  const md = buildAgentsMd({
    projectName: 'acme',
    format: [{ template: 'clang-format/clang-format', to: '.clang-format' }],
  });
  assert.ok(md.includes('## 代码格式'));
  assert.ok(md.includes('.clang-format'));
});
