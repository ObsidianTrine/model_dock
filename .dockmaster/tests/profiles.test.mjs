// profiles.mjs / detect.mjs 单测：画像命中、合并与命令冲突。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { matchProfile, detectProfiles, loadProfileDefs } from '../scripts/lib/detect.mjs';
import { mergeProfiles, suggestConfig } from '../scripts/lib/profiles.mjs';

function tmpRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profiles-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

test('matchProfile：any / all / anyGlobs / none', () => {
  const repo = tmpRepo({ 'pyproject.toml': '', 'CMakeLists.txt': '', 'app.pro': '' });
  assert.equal(matchProfile(repo, { detect: { any: ['pyproject.toml'] } }), true);
  assert.equal(matchProfile(repo, { detect: { all: ['pyproject.toml', 'missing.txt'] } }), false);
  assert.equal(matchProfile(repo, { detect: { anyGlobs: ['*.pro'] } }), true);
  assert.equal(matchProfile(repo, { detect: { any: ['pyproject.toml'], none: ['CMakeLists.txt'] } }), false);
  assert.equal(matchProfile(repo, { detect: {} }), false);
});

test('loadProfileDefs：项目画像按 id 覆盖引擎画像', () => {
  const repo = tmpRepo({
    '.dockmaster/profiles/x.json': JSON.stringify({ id: 'x', title: 'engine', detect: { any: ['a'] } }),
    '.dockmaster/project/profiles/x.json': JSON.stringify({ id: 'x', title: 'project', detect: { any: ['a'] } }),
  });
  const defs = loadProfileDefs(repo);
  assert.equal(defs.get('x').title, 'project');
});

test('detectProfiles：多画像同时命中', () => {
  const repo = tmpRepo({
    'package.json': '{}',
    'pyproject.toml': '',
  });
  const defs = new Map([
    ['node', { id: 'node', detect: { any: ['package.json'] } }],
    ['python', { id: 'python', detect: { any: ['pyproject.toml'] } }],
  ]);
  assert.deepEqual(detectProfiles(repo, defs).sort(), ['node', 'python']);
});

test('mergeProfiles：数组并集、命令冲突留空', () => {
  const defs = new Map([
    ['a', { id: 'a', layout: { codeRoots: ['src/'], codeExts: ['.py'], testRoots: [], docRoots: [], commentSyntax: ['#'] }, commands: { testCmd: 'pytest', setupCmd: 'pip install -e .' }, productPaths: ['src/'] }],
    ['b', { id: 'b', layout: { codeRoots: ['lib/'], codeExts: ['.cpp'], testRoots: ['tests/'], docRoots: [], commentSyntax: ['//'] }, commands: { testCmd: 'ctest' }, productPaths: ['lib/'] }],
  ]);
  const m = mergeProfiles(defs, ['a', 'b']);
  assert.deepEqual(m.layout.codeRoots, ['src/', 'lib/']);
  assert.deepEqual(m.layout.codeExts, ['.py', '.cpp']);
  assert.equal(m.commands.testCmd, null);
  assert.deepEqual(m.ambiguous.testCmd, ['pytest', 'ctest']);
  assert.equal(m.commands.setupCmd, 'pip install -e .');
  assert.deepEqual(m.productPaths, ['src/', 'lib/']);
});

test('suggestConfig：package.json scripts 覆盖画像缺省', () => {
  const defs = new Map([['node', { id: 'node', layout: { codeRoots: ['src/'], codeExts: ['.ts'], testRoots: [], docRoots: [], commentSyntax: ['//'] }, commands: { testCmd: 'npm test' } }]]);
  const merged = mergeProfiles(defs, ['node']);
  const out = suggestConfig(merged, { testScript: 'vitest run', buildScript: 'tsc' });
  assert.equal(out.testCmd, 'vitest run');
  assert.equal(out.buildCmd, 'tsc');
  assert.deepEqual(out.onboardingDocs, ['AGENTS.md']);
});

test('mergeProfiles：format 模板声明并集去重', () => {
  const defs = new Map([
    ['a', { id: 'a', detect: { any: ['a'] }, format: [{ template: 'clang-format/clang-format', to: '.clang-format' }] }],
    ['b', {
      id: 'b',
      detect: { any: ['b'] },
      format: [
        { template: 'clang-format/clang-format', to: '.clang-format' },
        { template: 'editorconfig/editorconfig', to: '.editorconfig' },
      ],
    }],
  ]);
  const m = mergeProfiles(defs, ['a', 'b']);
  assert.deepEqual(m.format, [
    { template: 'clang-format/clang-format', to: '.clang-format' },
    { template: 'editorconfig/editorconfig', to: '.editorconfig' },
  ]);
  assert.deepEqual(suggestConfig(m, {}).format, m.format);
});
