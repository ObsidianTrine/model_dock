// deps.mjs 单测：worktree 依赖准备。2026-12-19 审查收口——安装改异步，持有任务锁期间主线程
// 事件循环不被冻结（此前 spawnSync 让任务锁的心跳停更，装依赖超 60 秒即被别的进程判陈接管）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { installWorkspaceDeps } from '../scripts/orchestrator/deps.mjs';

function worktree(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deps-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

test('npm 项目缺 node_modules：异步等 npm ci 结束，入参与原实现一致', async () => {
  const wt = worktree({ 'package.json': '{}', 'package-lock.json': '{}\n' });
  let resolveRun;
  const calls = [];
  const pending = new Promise((r) => { resolveRun = r; });
  let finished = false;
  const p = installWorkspaceDeps(wt, 't-1', { spawnFn: (cmd, a, b) => { calls.push([cmd, a, b]); return pending; }, log: () => {} }).then(() => { finished = true; });
  // 安装没结束之前不得继续（调用方 await 它）
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(finished, false, 'npm ci 未结束前不应返回');
  resolveRun({ status: 0 });
  await p;
  assert.equal(finished, true);
  assert.deepEqual(calls, [['npm', ['ci', '--no-fund', '--no-audit'], { cwd: wt, stdio: 'inherit', shell: process.platform === 'win32' }]]);
});

test('非 npm 项目按 setupCmd 准备；失败即 bail；无 lockfile 又无 setupCmd 则跳过', async () => {
  const wt = worktree({ 'package.json': '{}' });
  const calls = [];
  const dies = [];
  const opts = (status) => ({ spawnFn: (cmd, o) => { calls.push([cmd, o]); return { status }; }, log: () => {}, die: (msg, code) => dies.push([msg, code]) });
  await installWorkspaceDeps(wt, 't-2', { ...opts(1), setupCmd: '  cmake -S . -B build  ' });
  assert.deepEqual(calls, [['cmake -S . -B build', { cwd: wt, stdio: 'inherit', shell: true }]], 'setupCmd 去首尾空白、经 shell 执行');
  assert.equal(dies.length, 1);
  assert.match(dies[0][0], /setupCmd exit 1/);

  calls.length = 0;
  await installWorkspaceDeps(wt, 't-3', { ...opts(0), setupCmd: 'echo ok' });
  assert.equal(dies.length, 1, '成功不 bail');
  await installWorkspaceDeps(wt, 't-4', { ...opts(0) });
  assert.equal(calls.length, 1, '无 lockfile 无 setupCmd：不跑任何命令');
});

test('依赖已就绪（node_modules 在场）直接跳过', async () => {
  const wt = worktree({ 'package.json': '{}', 'package-lock.json': '{}\n' });
  fs.mkdirSync(path.join(wt, 'node_modules'));
  let called = 0;
  await installWorkspaceDeps(wt, 't-5', { spawnFn: () => { called += 1; return { status: 0 }; }, setupCmd: 'echo x', log: () => {} });
  assert.equal(called, 0);
});

test('装依赖挂死不会永久持有任务锁：到点终止并 bail（异步化之后陈锁接管不再发生，超时是唯一的出口）', async () => {
  const wt = worktree({ 'package.json': '{}' });
  const dies = [];
  const started = Date.now();
  await installWorkspaceDeps(wt, 't-7', { setupCmd: 'node -e "setTimeout(() => {}, 60000)"', timeoutMs: 400, log: () => {}, die: (msg) => dies.push(msg) });
  assert.equal(dies.length, 1);
  assert.match(dies[0], /未结束，已终止/);
  assert.ok(Date.now() - started < 15_000, '挂死的命令应被及时终止');
});

test('安装期间主线程事件循环不被冻结：任务锁的心跳定时器照常跳动（回归）', { skip: process.platform === 'win32' && 'Windows 上 shell 语义不同，心跳属性由同一实现保证' }, async () => {
  const wt = worktree({ 'package.json': '{}' });
  let beats = 0;
  const heartbeat = setInterval(() => { beats += 1; }, 20); // task-lock.mjs 的心跳同款：主线程 setInterval
  try {
    await installWorkspaceDeps(wt, 't-6', { setupCmd: 'node -e "setTimeout(() => {}, 400)"', log: () => {} });
  } finally {
    clearInterval(heartbeat);
  }
  // 同步实现下这 400ms 里事件循环一次都转不了（beats ≤ 1）；异步实现下每 20ms 一拍
  assert.ok(beats >= 10, `安装期间心跳应持续跳动，实际 ${beats} 次`);
});
