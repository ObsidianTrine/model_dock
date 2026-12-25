// vts.mjs 单测（2026-12-07 交管实体化）：信令解析、duty 决策、值更簿重建、单实例锁。
// 全部纯函数 / 临时目录，不触网、不 spawn 真引擎（node:test 口径）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseSignal,
  dutyDecide,
  vtsPaths,
  acquireVtsLock,
  releaseVtsLock,
  rebuildWatchState,
  ensureVtsDirs,
} from '../scripts/orchestrator/vts.mjs';

// ---------------------------------------------------------------- 信令解析

test('parseSignal：合法信令（approve/retry/pause）', () => {
  const a = parseSignal('{"op":"approve","task":"fix-x","note":"确认"}');
  assert.equal(a.ok, true);
  assert.equal(a.op, 'approve');
  assert.equal(a.task, 'fix-x');
  const b = parseSignal('{"op":"pause"}');
  assert.equal(b.ok, true);
  assert.equal(b.task, undefined);
});

test('parseSignal：未知 op / 缺 task / 坏 task id / 坏 JSON 全拒', () => {
  assert.equal(parseSignal('{"op":"deploy"}').ok, false);
  assert.equal(parseSignal('{"op":"approve"}').ok, false);
  assert.equal(parseSignal('{"op":"approve","task":"Bad_ID!"}').ok, false);
  assert.equal(parseSignal('not json').ok, false);
  assert.equal(parseSignal('[]').ok, false);
});

// ---------------------------------------------------------------- duty 决策

const BASE_CFG = {
  autopilot: { enabled: true, autoSubmitTypes: ['docs'] },
  corePaths: ['core/makefile'],
  releasePaths: [],
};

const CARD = (over = {}) => ({ id: 't1', type: 'docs', gate: 'L1', files_hint: ['docs/**'], ...over });

test('dutyDecide：白名单 docs + gate L1 → submit', () => {
  const d = dutyDecide(CARD(), BASE_CFG);
  assert.equal(d.action, 'submit');
});

test('dutyDecide：gate L3 声明人工终审 → held（白名单不覆盖）', () => {
  const d = dutyDecide(CARD({ gate: 'L3' }), BASE_CFG);
  assert.equal(d.action, 'held');
  assert.ok(d.reason.includes('L3'));
});

test('dutyDecide：feature/deps/核心路径 → held（hardZone）', () => {
  assert.equal(dutyDecide(CARD({ type: 'feature' }), BASE_CFG).action, 'held');
  assert.equal(dutyDecide(CARD({ type: 'deps' }), BASE_CFG).action, 'held');
  assert.equal(dutyDecide(CARD({ files_hint: ['core/makefile'] }), BASE_CFG).action, 'held');
});

test('dutyDecide：autopilot 未启用 → held（duty 退化为 observe 的语义根）', () => {
  const d = dutyDecide(CARD(), { ...BASE_CFG, autopilot: { enabled: false } });
  assert.equal(d.action, 'held');
});

// ---------------------------------------------------------------- 值更簿重建

/** 临时队列：七目录 + 指定状态的卡文件。 */
function tempQueue(states) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'vts-'));
  const root = path.join(repo, '.dockmaster', 'state', 'queue');
  for (const s of ['pending', 'running', 'reviewing', 'awaiting-human', 'blocked', 'merged', 'failed']) {
    fs.mkdirSync(path.join(root, s), { recursive: true });
  }
  for (const [state, id] of states) {
    fs.writeFileSync(path.join(root, state, `${id}.md`), '---\nid: x\n---\n');
  }
  return repo;
}

test('rebuildWatchState：running/reviewing → in_flight；awaiting-human → awaiting', () => {
  const repo = tempQueue([['running', 'a'], ['reviewing', 'b'], ['awaiting-human', 'c'], ['blocked', 'd'], ['merged', 'e']]);
  const st = rebuildWatchState(repo);
  assert.deepEqual(st.in_flight.map((x) => x.id).sort(), ['a', 'b']);
  assert.deepEqual(st.awaiting.map((x) => x.id), ['c']);
  fs.rmSync(repo, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 单实例锁

test('acquireVtsLock：双开拒绝 + 释放后可再取 + 陈锁接管', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'vts-lock-'));
  const paths = vtsPaths(repo);
  ensureVtsDirs(paths);
  const l1 = acquireVtsLock(paths);
  assert.equal(l1.held, true);
  const l2 = acquireVtsLock(paths);
  assert.equal(l2.held, false);
  releaseVtsLock(paths);
  const l3 = acquireVtsLock(paths);
  assert.equal(l3.held, true);
  // 陈锁：写入一个几乎必然不存在的存活探测 pid → 接管
  fs.writeFileSync(paths.pid, JSON.stringify({ pid: 2147483000 }));
  const l4 = acquireVtsLock(paths);
  assert.equal(l4.held, true);
  assert.equal(l4.tookOver, true);
  releaseVtsLock(paths);
  fs.rmSync(repo, { recursive: true, force: true });
});

// ---------------------------------------------------------------- vtsTick（信令执行，注入假执行路径）

test('vtsTick：pause 信令翻 session.paused 且不派发；坏信令进 rejected', async () => {
  const { vtsTick } = await import('../scripts/orchestrator/vts.mjs');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'vts-tick-'));
  const paths = vtsPaths(repo);
  ensureVtsDirs(paths);
  fs.mkdirSync(path.join(paths.inbox), { recursive: true });
  fs.writeFileSync(path.join(paths.inbox, 'cmd-1.json'), '{"op":"pause"}');
  fs.writeFileSync(path.join(paths.inbox, 'cmd-2.json'), '{"op":"nope"}');
  const session = { paused: false, in_flight: [], awaiting: [], storm: null };
  const out = await vtsTick({ repoRoot: repo, paths, cfg: {}, session, opts: { mode: 'duty' }, log: () => {} });
  assert.equal(out.signals, 2);
  assert.equal(session.paused, true);
  assert.equal(fs.readdirSync(paths.rejected).some((f) => f.startsWith('cmd-2')), true);
  fs.rmSync(repo, { recursive: true, force: true });
});

test('vtsTick：duty 档白名单托运单自动提交进 pending（gate 覆写 L1、origin auto）', async () => {
  const { vtsTick } = await import('../scripts/orchestrator/vts.mjs');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'vts-duty-'));
  // 建队列目录 + git init（rebuild 不需要 git，loadCard 校验 files_hint 必填）
  const root = path.join(repo, '.dockmaster', 'state', 'queue');
  for (const s of ['pending', 'running', 'reviewing', 'awaiting-human', 'blocked', 'merged', 'failed']) {
    fs.mkdirSync(path.join(root, s), { recursive: true });
  }
  const paths = vtsPaths(repo);
  ensureVtsDirs(paths);
  fs.writeFileSync(path.join(paths.inbox, 'ship-docs.md'), [
    '---',
    'id: ship-docs',
    'type: docs',
    'files_hint:',
    '  - docs/**',
    'gate: L1',
    'workflows:',
    '  - feature-branch',
    '---',
    '',
    '# 目标',
    '验证交管 duty 派工。',
    '',
    '# 验收标准',
    '- 事件链含 dispatch',
  ].join('\n'));
  const cfg = { autopilot: { enabled: true, autoSubmitTypes: ['docs'] }, corePaths: [], releasePaths: [] };
  const session = { paused: false, in_flight: [], awaiting: [], storm: null };
  const out = await vtsTick({ repoRoot: repo, paths, cfg, session, opts: { mode: 'duty' }, log: () => {} });
  assert.equal(out.cards, 1);
  const pendingCard = path.join(root, 'pending', 'ship-docs.md');
  assert.equal(fs.existsSync(pendingCard), true);
  const text = fs.readFileSync(pendingCard, 'utf8');
  assert.ok(text.includes('origin: auto'));
  assert.ok(/^gate: L1$/m.test(text));
  fs.rmSync(repo, { recursive: true, force: true });
});

test('vtsTick：白名单外托运单挂 held + digest attention；observe 档只记录', async () => {
  const { vtsTick } = await import('../scripts/orchestrator/vts.mjs');
  const card = ['---', 'id: ship-feat', 'type: feature', 'files_hint:', '  - src/**', 'workflows:', '  - feature-branch', 'gate: L1', '---', '', '# 目标', 'x', '', '# 验收标准', '- y'].join('\n');
  // duty：feature 在 hardZone → held
  const repo1 = fs.mkdtempSync(path.join(os.tmpdir(), 'vts-held-'));
  const root1 = path.join(repo1, '.dockmaster', 'state', 'queue');
  for (const s of ['pending', 'running', 'reviewing', 'awaiting-human', 'blocked', 'merged', 'failed']) fs.mkdirSync(path.join(root1, s), { recursive: true });
  const paths1 = vtsPaths(repo1);
  ensureVtsDirs(paths1);
  fs.writeFileSync(path.join(paths1.inbox, 'ship-feat.md'), card);
  const cfg1 = { autopilot: { enabled: true, autoSubmitTypes: ['docs'] }, corePaths: [], releasePaths: [] };
  await vtsTick({ repoRoot: repo1, paths: paths1, cfg: cfg1, session: { paused: false, in_flight: [], awaiting: [], storm: null }, opts: { mode: 'duty' }, log: () => {} });
  assert.equal(fs.readdirSync(paths1.held).includes('ship-feat.md'), true);
  // observe：processed + journal 有 proposal，不进 pending
  const repo2 = fs.mkdtempSync(path.join(os.tmpdir(), 'vts-obs-'));
  const root2 = path.join(repo2, '.dockmaster', 'state', 'queue');
  for (const s of ['pending', 'running', 'reviewing', 'awaiting-human', 'blocked', 'merged', 'failed']) fs.mkdirSync(path.join(root2, s), { recursive: true });
  const paths2 = vtsPaths(repo2);
  ensureVtsDirs(paths2);
  fs.writeFileSync(path.join(paths2.inbox, 'ship-feat.md'), card);
  await vtsTick({ repoRoot: repo2, paths: paths2, cfg: cfg1, session: { paused: false, in_flight: [], awaiting: [], storm: null }, opts: { mode: 'observe' }, log: () => {} });
  assert.equal(fs.existsSync(path.join(root2, 'pending', 'ship-feat.md')), false);
  assert.equal(fs.readdirSync(paths2.processed).includes('ship-feat.md'), true);
  const journal = fs.readFileSync(paths2.journal, 'utf8');
  assert.ok(journal.includes('"kind":"proposal"'));
  fs.rmSync(repo1, { recursive: true, force: true });
  fs.rmSync(repo2, { recursive: true, force: true });
});
