// vts-hook.mjs 单测（2026-12-07 P2 触发源）：事件记录组装、落盘、hook 标记块幂等安装/卸载。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  buildEventRecord,
  writeEventFile,
  installHook,
  uninstallHook,
  hookStatus,
} from '../scripts/orchestrator/vts-hook.mjs';

function tempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vtshook-'));
  spawnSync('git', ['-C', dir, 'init', '-q'], { encoding: 'utf8' });
  return dir;
}

test('buildEventRecord：type 必填、detail/meta 截断、ts 注入', () => {
  const rec = buildEventRecord({ type: 'ci_result', detail: 'x'.repeat(500), meta: { pipeline: 'nightly', ok: 'false' } });
  assert.equal(rec.type, 'ci_result');
  assert.equal(rec.detail.length, 300);
  assert.equal(rec.meta.pipeline, 'nightly');
  assert.ok(rec.ts);
  assert.throws(() => buildEventRecord({}), /type 必填/);
});

test('writeEventFile：event- 前缀 JSON 落 inbox', () => {
  const repo = tempGitRepo();
  const f = writeEventFile(repo, buildEventRecord({ type: 'git_commit', detail: 'fix: x' }));
  assert.ok(path.basename(f).startsWith('event-git_commit-'));
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.equal(j.type, 'git_commit');
  fs.rmSync(repo, { recursive: true, force: true });
});

test('hook install/uninstall：幂等 + 只动标记块', () => {
  const repo = tempGitRepo();
  const hookPath = path.join(repo, '.git', 'hooks', 'post-commit');
  fs.writeFileSync(hookPath, '#!/bin/sh\necho pre-existing\n');
  const r1 = installHook(repo);
  assert.equal(r1.changed, true);
  const text1 = fs.readFileSync(hookPath, 'utf8');
  assert.ok(text1.includes('echo pre-existing'), '既有 hook 内容保留');
  assert.ok(text1.includes('vts-hook.mjs'));
  const r2 = installHook(repo);
  assert.equal(r2.changed, false, '二次安装幂等');
  assert.equal(fs.readFileSync(hookPath, 'utf8').match(/vts-hook\.mjs/g)?.length, 1, '不重复插块');
  const r3 = uninstallHook(repo);
  assert.equal(r3.changed, true);
  const text3 = fs.readFileSync(hookPath, 'utf8');
  assert.ok(text3.includes('echo pre-existing'), '卸载后既有内容仍在');
  assert.ok(!text3.includes('vts-hook.mjs'));
  const r4 = uninstallHook(repo);
  assert.equal(r4.changed, false, '无块卸载幂等');
  fs.rmSync(repo, { recursive: true, force: true });
});

test('hookStatus：未安装/已安装', () => {
  const repo = tempGitRepo();
  assert.equal(hookStatus(repo).installed, false);
  installHook(repo);
  assert.equal(hookStatus(repo).installed, true);
  fs.rmSync(repo, { recursive: true, force: true });
});
