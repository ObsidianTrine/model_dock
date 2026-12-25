// scaffold.mjs 单测：.gitignore 托管段幂等、AGENTS.md 骨架。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureGitignore, gitignoreMissing, buildAgentsMd, GITIGNORE_BEGIN } from '../scripts/lib/scaffold.mjs';

test('ensureGitignore：首次补块、二次无改动、已存在行不重复', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'scaffold-'));
  fs.writeFileSync(path.join(repo, '.gitignore'), '.dockmaster/worktrees/\n');
  const lines = ['.dockmaster/worktrees/', '.dockmaster/logs/'];
  const first = ensureGitignore(repo, lines);
  assert.equal(first.changed, true);
  assert.deepEqual(first.added, ['.dockmaster/logs/']);
  const text = fs.readFileSync(path.join(repo, '.gitignore'), 'utf8');
  assert.ok(text.includes(GITIGNORE_BEGIN));
  assert.equal((text.match(/\.dockmaster\/worktrees\//g) ?? []).length, 1);
  const second = ensureGitignore(repo, lines);
  assert.equal(second.changed, false);
  assert.deepEqual(gitignoreMissing(repo, lines), []);
});

test('buildAgentsMd 包含命令与画像信息', () => {
  const md = buildAgentsMd({
    projectName: 'acme',
    setupCmd: 'npm ci',
    buildCmd: 'npm run build',
    testCmd: 'npm test',
    ports: ['9000'],
    profiles: ['node'],
    layout: { codeRoots: ['src/'], testRoots: ['test/'] },
  });
  assert.ok(md.includes('# acme'));
  assert.ok(md.includes('`npm test`'));
  assert.ok(md.includes('9000'));
  assert.ok(md.includes('node'));
  assert.ok(md.includes('init.mjs doctor'));
});
