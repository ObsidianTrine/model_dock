// layout.mjs 单测：项目布局解析与路径分类原语（descriptor v2 的地基）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveLayout, pathUnderRoots, hasCodeExt, DEFAULT_LAYOUT } from '../scripts/orchestrator/layout.mjs';

test('缺省回落 node-ts 画像', () => {
  assert.deepEqual(resolveLayout(undefined), DEFAULT_LAYOUT);
  assert.deepEqual(resolveLayout(null), DEFAULT_LAYOUT);
  assert.deepEqual(resolveLayout('not-an-object'), DEFAULT_LAYOUT);
});

test('Python 形态覆盖：tests/ + .py + #', () => {
  const l = resolveLayout({ testRoots: ['tests/'], codeExts: ['.py'], commentSyntax: ['#'] });
  assert.deepEqual(l.codeRoots, ['src/']);
  assert.deepEqual(l.testRoots, ['tests/']);
  assert.deepEqual(l.codeExts, ['.py']);
  assert.deepEqual(l.commentSyntax, ['#']);
});

test('非法条目丢弃，扩展名自动补点', () => {
  const l = resolveLayout({ codeRoots: ['src/', 42, '', 'lib/'], codeExts: ['cpp', '.hpp'] });
  assert.deepEqual(l.codeRoots, ['src/', 'lib/']);
  assert.deepEqual(l.codeExts, ['.cpp', '.hpp']);
});

test('pathUnderRoots：目录前缀语义、跨平台分隔符', () => {
  assert.equal(pathUnderRoots('src/a/b.py', ['src/']), true);
  assert.equal(pathUnderRoots('src', ['src/']), true);
  assert.equal(pathUnderRoots('srcx/a.py', ['src/']), false);
  assert.equal(pathUnderRoots('tests/t.py', ['tests/']), true);
  assert.equal(pathUnderRoots('a/b.py', []), false);
  assert.equal(pathUnderRoots('lib\\a\\b.py', ['lib/']), true);
});

test('hasCodeExt 大小写不敏感', () => {
  assert.equal(hasCodeExt('x/y/main.CC', ['.cc']), true);
  assert.equal(hasCodeExt('x/y/main.py', ['.py']), true);
  assert.equal(hasCodeExt('x/y/main.py', ['.cpp']), false);
});
