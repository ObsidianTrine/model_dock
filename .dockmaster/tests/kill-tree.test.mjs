// kill-tree.mjs 单测：进程组终止的升级路径（2026-12-19 审查补齐——SIGKILL 升级循环此前零测试，
// 且「组长先退、孙进程忽略 SIGTERM」时会留下孤儿）。仅 Unix 有进程组语义。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { killTree, isAlive } from '../scripts/orchestrator/kill-tree.mjs';

const POSIX = process.platform !== 'win32';
const skip = POSIX ? false : '进程组语义仅 Unix';

/** 起一个独立进程组里的进程，忽略 SIGTERM，就绪后往 readyFile 写一行。 */
function spawnStubborn(code, { stdio = 'ignore' } = {}) {
  const readyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'killtree-')), 'ready');
  const fullCode = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], 'ready'); ${code}`;
  return { child: spawn(process.execPath, ['-e', fullCode, readyFile], { detached: true, stdio }), readyFile };
}

async function waitReady(readyFile, what) {
  for (let i = 0; i < 60; i++) {
    if (fs.existsSync(readyFile)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`等待超时：${what} 未就绪`);
}

async function waitDead(pid, what) {
  for (let i = 0; i < 50; i++) {
    if (!isAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`等待超时：${what}（pid ${pid}）仍存活`);
}

test('killTree：组长忽略 SIGTERM 时到期升级 SIGKILL', { skip }, async () => {
  const { child, readyFile } = spawnStubborn('setInterval(() => {}, 1000);');
  try {
    await waitReady(readyFile, '组长');
    killTree(child.pid);
    await waitDead(child.pid, '组长'); // 2s 宽限 + 升级
  } finally {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }
});

test('killTree：组长已退出、组里还有忽略 SIGTERM 的孙进程——到期对整组补 SIGKILL，不留孤儿（回归）', { skip }, async () => {
  const readyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'killtree-')), 'ready');
  // 组长拉起孙进程（同组）、打印其 pid 后立刻退出：进程组里只剩孙进程
  const grandchildCode = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], 'ready'); setInterval(() => {}, 1000);`;
  const leaderCode = `const { spawn } = require('node:child_process'); const g = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildCode)}, ${JSON.stringify(readyFile)}], { stdio: 'ignore' }); g.unref(); process.stdout.write(String(g.pid)); process.exit(0);`;
  const leader = spawn(process.execPath, ['-e', leaderCode], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const leaderPid = leader.pid;
  let grandchildPid = 0;
  leader.stdout.on('data', (d) => { grandchildPid = Number(String(d)) || 0; });
  await new Promise((r) => leader.on('exit', r)); // 组长被回收后 isAlive(leaderPid) 即为 false
  try {
    await waitReady(readyFile, '孙进程');
    assert.ok(grandchildPid > 0 && isAlive(grandchildPid), '孙进程在跑');
    assert.equal(isAlive(leaderPid), false, '组长已退出——此前这种情况下不会升级 SIGKILL，孙进程成为孤儿');
    killTree(leaderPid);
    await waitDead(grandchildPid, '孙进程');
  } finally {
    try { process.kill(-leaderPid, 'SIGKILL'); } catch {}
    if (grandchildPid > 0) { try { process.kill(grandchildPid, 'SIGKILL'); } catch {} }
  }
});
