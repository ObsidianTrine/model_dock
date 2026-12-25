// parallel-drain.test.mjs — 2026-12-12 并发优化的编排器级回归锚（mock 临时港，真实 git 拓扑）。
// 覆盖四条行为：
//   1. 门禁前预整合：开工后基准前进 → 先 rebase 再过门禁，门禁结论直接用于免验证落钩；
//   2. 冲突自愈：预整合冲突打回 worker（回炉段注入会话）——worker 解决得了就合入，解决不了
//      有界转 blocked（budget.max_merge_retries）；
//   3. 并发 drain + 合并列车：自动合并卡就绪即退、父进程在静默点一批整合（一批一次门禁），
//      drain 父进程崩溃遗留的就绪卡由下次 drain 接续；
//   4. 分区：在途认领卡拦住重叠候选、与队首相交的后车不许插队、实际改动面越界照样拦。
// 外加 worker 白名单放行 git rebase（交互形态仍禁）。全部产物随临时港删除。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

import { makePort, cleanupPort, submitCard, claimCard, commitFileOnBase, gitIn, runOrch, cardState, readEventsOf, portLines, portFlag } from './helpers/port.mjs';
import { buildClaudeArgs } from '../scripts/orchestrator/backends/claude-headless.mjs';
import { sweepChildEnv } from '../scripts/orchestrator/autoapprove.mjs';
import { SCHED_LOCK_ENV } from '../scripts/orchestrator/run-lock.mjs';
import { mergeTrainEnvName } from '../scripts/orchestrator/merge-train.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const types = (events) => events.map((e) => e.type);
const of = (events, type) => events.filter((e) => e.type === type);
const mockEnv = (delay, file = undefined) => ({ ORCH_MOCK_DELAY_MS: String(delay), ...(file ? { ORCH_MOCK_FILE: file } : {}) });
/** worker 会话数：worker_spawned 每会话记两条（编排器派发一条、后端进程再带 pid 报一条），按带 pid 的数。 */
const workerSessions = (events) => of(events, 'worker_spawned').filter((e) => e.role === 'worker' && e.pid).length;
/** 轮询到条件成立（上限 60s——重负载下 node 子进程起得慢）：跨进程的异步时序锚点用。 */
async function waitFor(pred, what) {
  for (let i = 0; i < 1200; i++) {
    if (pred()) return;
    await sleep(50);
  }
  assert.fail(`等待超时：${what}`);
}

/** 异步跑一个临时港里的 orchestrator（run 的 worker 会话有延时时用）：返回 { status, out } 的 Promise。 */
function spawnOrch(port, args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(port, '.dockmaster', 'scripts', 'orchestrator.mjs'), ...args], {
      cwd: port,
      env: { ...process.env, FINISH_LOCK_WAIT_SECONDS: '10', FINISH_COLLISION_POLL_MS: '100', ...extraEnv },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (status) => resolve({ status, out }));
  });
}

function moveCardFile(port, id, from, to) {
  const dir = path.join(port, '.dockmaster', 'state', 'queue');
  fs.mkdirSync(path.join(dir, to), { recursive: true });
  fs.renameSync(path.join(dir, from, `${id}.md`), path.join(dir, to, `${id}.md`));
}

function fleetEvents(port) {
  try {
    return fs.readFileSync(path.join(port, '.dockmaster', 'state', 'logs', 'fleet.jsonl'), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

/** 给已认领任务的最近一次提交再并入一个文件（冲突提交同时带一个不冲突的文件——取基准一侧后提交不至于变空）。 */
function amendWith(port, id, fileName, content) {
  const wt = path.join(port, '.dockmaster', 'worktrees', id);
  fs.mkdirSync(path.dirname(path.join(wt, fileName)), { recursive: true });
  fs.writeFileSync(path.join(wt, fileName), content);
  execFileSync('git', ['add', fileName], { cwd: wt });
  execFileSync('git', ['commit', '-q', '--amend', '--no-edit'], { cwd: wt });
}

// ---------------------------------------------------------------------------
// 1. 门禁前预整合
// ---------------------------------------------------------------------------

test('预整合：开工后基准前进 → 门禁前 rebase 到最新基准，门禁结论直接用于免验证落钩（整合阶段不再重跑）', async () => {
  const port = makePort();
  try {
    submitCard(port, { id: 'aa-rebase', hints: 'docs/notes-aa-rebase.md' });
    const running = spawnOrch(port, ['run', 'aa-rebase', '--backend', 'mock'], mockEnv(2500));
    // 等 worker 会话已开工（worktree 已按旧基准建好、mock 正在延时）：此时别的任务先合入一笔
    await waitFor(() => of(readEventsOf(port, 'aa-rebase'), 'worker_spawned').length > 0, 'worker 会话开工');
    commitFileOnBase(port, 'docs/upstream.md', 'upstream\n');
    const r = await running;
    assert.equal(r.status, 0, r.out);
    assert.equal(cardState(port, 'aa-rebase'), 'merged');
    const events = readEventsOf(port, 'aa-rebase');
    const sync = of(events, 'base_sync');
    assert.equal(sync.length, 1);
    assert.equal(sync[0].rebased, true, '门禁前已 rebase');
    assert.equal(sync[0].behind_commits, 1);
    assert.equal(sync[0].conflict, false);
    assert.equal(of(events, 'merge_conflict').length, 0);
    const verify = of(events, 'integration_verify');
    assert.equal(verify.length, 1);
    assert.equal(verify[0].mode, 'fastpath', '合入的树就是门禁验证过的那棵：免验证落钩');
    assert.equal(verify[0].behind_commits, 0);
    assert.equal(portLines(port, 'gate-runs.txt'), 1, '门禁一次；整合阶段不重跑');
    assert.equal(portLines(port, 'gate-lock-violations.txt'), 0);
    assert.equal(fs.readFileSync(path.join(port, 'docs', 'upstream.md'), 'utf8'), 'upstream\n', '基准上别人的提交没被动');
    assert.equal(types(events).includes('merge_ready'), false, '非并发 drain 路径不交接给列车，approve 仍是即时合并');
  } finally {
    cleanupPort(port);
  }
});

// ---------------------------------------------------------------------------
// 2. 冲突自愈
// ---------------------------------------------------------------------------

test('预整合冲突 → 打回 worker（回炉段注入会话）→ 解决后过门禁合入', async () => {
  const port = makePort({ files: { 'docs/shared.md': 'line\n' } });
  try {
    submitCard(port, { id: 'aa-clash', hints: 'docs/notes-aa-clash.md|docs/task-extra.md' });
    claimCard(port, 'aa-clash', 'docs/shared.md', 'task side\n');
    amendWith(port, 'aa-clash', 'docs/task-extra.md', 'task\n'); // 冲突提交同时带一个不冲突的文件
    commitFileOnBase(port, 'docs/shared.md', 'base side\n'); // 基准上有人改了同一行
    const r = runOrch(port, ['run', 'aa-clash', '--backend', 'mock'], mockEnv(1, 'docs/notes-aa-clash.md'));
    assert.equal(r.status, 0, r.out);
    assert.equal(cardState(port, 'aa-clash'), 'merged');
    const events = readEventsOf(port, 'aa-clash');
    const conflicts = of(events, 'merge_conflict');
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].stage, 'gate');
    assert.deepEqual(conflicts[0].files, ['docs/shared.md']);
    const reworks = of(events, 'merge_rework');
    assert.equal(reworks.length, 1, '一次回炉');
    assert.deepEqual([reworks[0].stage, reworks[0].kind, reworks[0].attempt, reworks[0].max], ['gate', 'conflict', 1, 2]);
    assert.equal(workerSessions(events), 2, '回炉段注入的是一个新的 worker 会话');
    assert.equal(of(events, 'merged').length, 1);
    assert.equal(fs.readFileSync(path.join(port, 'docs', 'shared.md'), 'utf8'), 'base side\n', '冲突按基准一侧解决后合入');
    assert.equal(fs.existsSync(path.join(port, 'docs', 'task-extra.md')), true, '任务自己的非冲突改动保留');
    assert.equal(fs.existsSync(path.join(port, 'docs', 'notes-aa-clash.md')), true);
    assert.equal(of(events, 'circuit_breaker').length, 0);
  } finally {
    cleanupPort(port);
  }
});

test('预整合冲突解决不了 → 回炉有界（max_merge_retries=2）→ 转 blocked', async () => {
  const port = makePort({ files: { 'docs/shared.md': 'line\n' } });
  try {
    submitCard(port, { id: 'aa-stuck', hints: 'docs/notes-aa-stuck.md' });
    claimCard(port, 'aa-stuck', 'docs/shared.md', 'task side\n');
    commitFileOnBase(port, 'docs/shared.md', null); // 基准一侧删了文件：modify/delete 冲突，mock 取不到「基准一侧的内容」
    const r = runOrch(port, ['run', 'aa-stuck', '--backend', 'mock'], mockEnv(1, 'docs/notes-aa-stuck.md'));
    assert.notEqual(r.status, 0);
    assert.equal(cardState(port, 'aa-stuck'), 'blocked');
    const events = readEventsOf(port, 'aa-stuck');
    assert.equal(of(events, 'merge_conflict').length, 3, '首次冲突 + 两次回炉后仍冲突');
    assert.deepEqual(of(events, 'merge_rework').map((e) => e.attempt), [1, 2]);
    const breaker = of(events, 'circuit_breaker');
    assert.equal(breaker.length, 1);
    assert.equal(breaker[0].reason, 'max_merge_retries');
    assert.equal(of(events, 'merged').length, 0);
    assert.equal(fs.existsSync(path.join(port, 'docs', 'shared.md')), false, '解决不了就什么都不合');
  } finally {
    cleanupPort(port);
  }
});

test('approve 撞 rebase 冲突：退出码 3、卡留在闸门、一次冲突只记一条 merge_conflict（files 为清单）', async () => {
  const port = makePort();
  try {
    const id = 'cc-gated';
    submitCard(port, { id, hints: `docs/notes-${id}.md`, gate: 'L3' }); // 人工闸门卡
    const first = runOrch(port, ['run', id, '--backend', 'mock'], mockEnv(1, `docs/notes-${id}.md`));
    assert.equal(first.status, 0, first.out);
    assert.equal(cardState(port, id), 'awaiting-human');
    commitFileOnBase(port, `docs/notes-${id}.md`, 'base side\n'); // 等人批示期间，基准上有人改了同一个文件
    const r = runOrch(port, ['approve', id], {});
    assert.equal(r.status, 3, `approve 应以冲突码退出：\n${r.out}`);
    assert.equal(cardState(port, id), 'awaiting-human', '卡留在闸门');
    const conflicts = of(readEventsOf(port, id), 'merge_conflict');
    assert.equal(conflicts.length, 1, 'finish 落清单时记一次，approve 不重复记账');
    assert.equal(conflicts[0].stage, 'finish');
    assert.deepEqual(conflicts[0].files, [`docs/notes-${id}.md`]);
    assert.ok(r.out.includes(`任务 "${id}" 的 approve 未执行：分支 rebase 到最新基准时冲突`), r.out.slice(-600));
    assert.ok(r.out.includes(`node .dockmaster/scripts/orchestrator.mjs retry ${id}`), '给出打回 worker 的出路');
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'state', 'merge-conflicts', `${id}.json`)), true, '冲突清单落盘');
  } finally {
    cleanupPort(port);
  }
});

test('串行自动合并：门禁后基准前进、整合验证失败 → 打回 worker 回炉（带失败输出）→ 修好合入', async () => {
  const port = makePort();
  try {
    const id = 'dd-verify';
    submitCard(port, { id, hints: `docs/notes-${id}.md` });
    const running = spawnOrch(port, ['run', id, '--backend', 'mock'], mockEnv(2500));
    // 等门禁通过（此后 mock 的审查会话还在延时）：基准前进一笔、并让随后那次全量验证红一次
    await waitFor(() => of(readEventsOf(port, id), 'gate_result').some((e) => e.gate === 'npm_test' && e.result === 'pass'), '门禁通过');
    commitFileOnBase(port, 'docs/upstream.md', 'upstream\n');
    portFlag(port, 'gate-fail-once.flag', true);
    const r = await running;
    assert.equal(r.status, 0, r.out);
    assert.equal(cardState(port, id), 'merged', r.out.slice(-800));
    const events = readEventsOf(port, id);
    const reworks = of(events, 'merge_rework');
    assert.equal(reworks.length, 1, '验证失败同样走回炉，而不是 die 后留人');
    assert.deepEqual([reworks[0].stage, reworks[0].kind, reworks[0].attempt, reworks[0].max], ['finish', 'verification_failed', 1, 2]);
    assert.equal(of(events, 'merge_conflict').length, 0, '验证失败不是冲突');
    assert.equal(workerSessions(events), 2, '回炉段注入新的 worker 会话');
    assert.equal(of(events, 'merged').length, 1);
    assert.match(r.out, /合并时整合验证失败（node \.\.\/\.\.\/\.\.\/gate\.cjs）——打回 worker 解决（第 1\/2 次回炉）/);
    assert.equal(of(events, 'merge_rework_limit').length, 0);
  } finally {
    cleanupPort(port);
  }
});

test('approve 撞整合验证失败：退出码 4、卡留在闸门、带失败输出尾部与两条出路', async () => {
  const port = makePort();
  try {
    const id = 'ee-gated';
    submitCard(port, { id, hints: `docs/notes-${id}.md`, gate: 'L3' });
    assert.equal(runOrch(port, ['run', id, '--backend', 'mock'], mockEnv(1, `docs/notes-${id}.md`)).status, 0);
    assert.equal(cardState(port, id), 'awaiting-human');
    commitFileOnBase(port, 'docs/upstream.md', 'upstream\n'); // 基准前进：approve 走全量验证
    portFlag(port, 'gate-fail.flag', true);
    const r = runOrch(port, ['approve', id], {});
    assert.equal(r.status, 4, r.out);
    assert.equal(cardState(port, id), 'awaiting-human');
    assert.ok(r.out.includes(`任务 "${id}" 的 approve 未执行：分支同步到最新基准后，整合验证没有通过`), r.out.slice(-500));
    assert.ok(r.out.includes('gate: injected') || r.out.includes('失败输出（尾部）'), '带失败输出尾部');
    assert.ok(r.out.includes(`node .dockmaster/scripts/orchestrator.mjs retry ${id}`), '给出打回 worker 的出路');
  } finally {
    cleanupPort(port);
  }
});

// ---------------------------------------------------------------------------
// 3. 并发 drain + 合并列车
// ---------------------------------------------------------------------------

test('并发 drain：两张自动合并卡并行跑，就绪后在静默点一批整合——一批一次门禁，验证期间不持整合锁', async () => {
  const port = makePort();
  try {
    submitCard(port, { id: 'aa-par', hints: 'docs/notes-aa-par.md' });
    submitCard(port, { id: 'bb-par', hints: 'docs/notes-bb-par.md' });
    // 各卡自己的门禁跑过后基准被推进（模拟「门禁之后、整合之前别的任务先合入」）：两张卡就绪时
    // 门禁结论都已失效，谁也走不了免验证落钩——只能等静默点；批验在 .merge-queue 里跑，不在名单里
    fs.writeFileSync(path.join(port, 'gate-advance-in.txt'), 'aa-par\nbb-par\n');
    const r = runOrch(port, ['drain', '--workers', '2', '--backend', 'mock'], mockEnv(2500));
    assert.equal(r.status, 0, r.out);
    assert.deepEqual([cardState(port, 'aa-par'), cardState(port, 'bb-par')], ['merged', 'merged']);
    assert.match(r.out, /合并列车：整合 2 张就绪卡（aa-par、bb-par），一批一次门禁/);

    // 并行实跑：两张卡的 worker 会话时间窗重叠
    const window = (id) => {
      const ev = readEventsOf(port, id);
      const spawns = of(ev, 'worker_spawned').map((e) => Date.parse(e.ts));
      const dones = of(ev, 'worker_done').map((e) => Date.parse(e.ts));
      return { start: Math.min(...spawns), end: Math.max(...dones) };
    };
    const a = window('aa-par');
    const b = window('bb-par');
    assert.ok(Math.max(a.start, b.start) < Math.min(a.end, b.end), `会话应重叠：aa ${a.start}–${a.end}，bb ${b.start}–${b.end}`);

    const verify = ['aa-par', 'bb-par'].map((id) => of(readEventsOf(port, id), 'integration_verify'));
    assert.equal(verify[0].length, 1);
    assert.equal(verify[1].length, 1);
    assert.equal(verify[0][0].mode, 'batch');
    assert.equal(verify[1][0].mode, 'batch');
    assert.equal(verify[0][0].batch, verify[1][0].batch, '同一批');
    assert.deepEqual([verify[0][0].batch_size, verify[1][0].batch_size], [2, 2]);
    // 门禁总次数 = 各卡门禁 1 次 ×2 + 批验 1 次（此前逐张 finish 各重验一次 = 4）
    assert.deepEqual(fs.readFileSync(path.join(port, 'gate-runs.txt'), 'utf8').split('\n').filter((l) => l.trim()).sort(), ['.merge-queue', 'aa-par', 'bb-par']);
    assert.equal(portLines(port, 'gate-lock-violations.txt'), 0, '验证窗口内不得持有 .finish.lock');
    for (const id of ['aa-par', 'bb-par']) {
      const ev = readEventsOf(port, id);
      const ready = of(ev, 'merge_ready');
      assert.equal(ready.length, 1, `${id} 就绪即退，不自己 finish`);
      assert.equal(types(ev).includes('awaiting_human'), false, '不是等人批示');
      assert.equal(of(ev, 'merged')[0]?.auto, true);
      assert.equal(fs.existsSync(path.join(port, 'docs', `notes-${id}.md`)), true);
      assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', id)), false, 'worktree 已清理');
    }
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.merge-queue')), false, '临时集成分支不残留');
  } finally {
    cleanupPort(port);
  }
});

test('并发 drain 接续：父进程崩溃遗留的就绪卡（merge_ready），下次 drain 一开始就在静默点批量整合', async () => {
  const port = makePort();
  try {
    for (const id of ['aa-left', 'bb-left']) {
      submitCard(port, { id, hints: `docs/notes-${id}.md` });
      claimCard(port, id, `docs/notes-${id}.md`, `${id}\n`);
      moveCardFile(port, id, 'running', 'awaiting-human');
      const dir = path.join(port, '.dockmaster', 'state', 'logs', id);
      fs.mkdirSync(dir, { recursive: true });
      const line = (event) => fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
      line({ type: 'auto_merge', level: 'L0' });
      line({ type: 'merge_ready', level: 'L0' }); // 子进程已报到就绪、父进程没来得及整合就退出了
    }
    const r = runOrch(port, ['drain', '--workers', '2', '--backend', 'mock'], mockEnv(1));
    assert.equal(r.status, 0, r.out);
    assert.deepEqual([cardState(port, 'aa-left'), cardState(port, 'bb-left')], ['merged', 'merged']);
    assert.deepEqual(fs.readFileSync(path.join(port, 'gate-runs.txt'), 'utf8').split('\n').filter((l) => l.trim()), ['.merge-queue'], '没有卡在跑：只批验一次');
    assert.match(r.out, /队列已清空/);
  } finally {
    cleanupPort(port);
  }
});

// ---------------------------------------------------------------------------
// 3b. 合并列车的生命周期（2026-12-12 独立审查回归）
// ---------------------------------------------------------------------------

const TRAIN_TRACKED = ['merge_ready', 'merge_train', 'merge_conflict', 'merge_rework', 'merge_rework_limit', 'merged'];

/**
 * 摆一张「就绪待列车整合」的卡：声明面 + 认领并提交（冲突提交同时带一个不冲突的文件——
 * 回炉时取基准一侧后提交不至于变空）→ 卡移 awaiting-human/ → auto_merge、before 里的历史
 * 事件、merge_ready。
 */
function parkReady(port, id, { conflictFile, before = [], gate = false, gateHead = null } = {}) {
  const extra = `docs/extra-${id}.md`;
  const notes = `docs/notes-${id}.md`;
  submitCard(port, { id, hints: [notes, conflictFile, extra].filter(Boolean).join('|') });
  claimCard(port, id, conflictFile ?? notes, `${id} side\n`);
  if (conflictFile) amendWith(port, id, extra, `${id} extra\n`);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path.join(port, '.dockmaster', 'worktrees', id), encoding: 'utf8' }).trim();
  moveCardFile(port, id, 'running', 'awaiting-human');
  const line = (event) => fs.appendFileSync(path.join(port, '.dockmaster', 'state', 'logs', id, 'events.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
  line({ type: 'auto_merge', level: 'L0' });
  for (const e of before) line(e);
  if (gate || gateHead) line({ type: 'gate_result', gate: 'npm_test', result: 'pass', head: gateHead ?? head }); // gate=true：门禁已对这棵树全量跑过；gateHead：造一份对不上当前树的门禁记录
  line({ type: 'merge_ready', level: 'L0' });
  return notes;
}

test('合并列车打回：整合时才暴露的冲突 → 回炉 → worker 解决后再就绪 → 合入', async () => {
  const port = makePort({ files: { 'docs/shared.md': 'line\n' } });
  try {
    const notes = parkReady(port, 'aa-rework', { conflictFile: 'docs/shared.md' });
    commitFileOnBase(port, 'docs/shared.md', 'base side\n'); // 就绪之后基准上别人改了同一行：只有整合时的 rebase 才撞得上
    const r = runOrch(port, ['drain', '--workers', '2', '--backend', 'mock'], mockEnv(1));
    assert.equal(r.status, 0, r.out);
    assert.equal(cardState(port, 'aa-rework'), 'merged');
    const events = readEventsOf(port, 'aa-rework');
    assert.deepEqual(types(events).filter((t) => TRAIN_TRACKED.includes(t)), ['merge_ready', 'merge_train', 'merge_conflict', 'merge_rework', 'merge_ready', 'merge_train', 'merged']);
    assert.deepEqual([of(events, 'merge_conflict')[0].stage, of(events, 'merge_conflict')[0].files], ['train', ['docs/shared.md']]);
    assert.deepEqual([of(events, 'merge_rework')[0].stage, of(events, 'merge_rework')[0].attempt, of(events, 'merge_rework')[0].max], ['train', 1, 2]);
    assert.match(r.out, /合并列车打回，回炉第 1\/2 次/);
    assert.equal(fs.readFileSync(path.join(port, 'docs/shared.md'), 'utf8'), 'base side\n', 'mock worker 照回炉指令取基准一侧的解法');
    assert.equal(fs.existsSync(path.join(port, 'docs', `extra-aa-rework.md`)), true, '任务自己的非冲突改动保留');
    assert.equal(fs.existsSync(path.join(port, notes)), true, '回炉是一个新的 worker 会话');
    assert.equal(of(events, 'merge_rework_limit').length, 0);
  } finally {
    cleanupPort(port);
  }
});

test('整合阶段的冲突回炉达上限（budget.max_merge_retries）→ merge_rework_limit，留人处置不再打回', async () => {
  const port = makePort({ files: { 'docs/shared.md': 'line\n' } });
  try {
    parkReady(port, 'aa-limit', {
      conflictFile: 'docs/shared.md',
      before: [1, 2].map((attempt) => ({ type: 'merge_rework', stage: 'gate', kind: 'conflict', attempt, max: 2 })),
    });
    commitFileOnBase(port, 'docs/shared.md', 'base side\n');
    const r = runOrch(port, ['drain', '--workers', '2', '--backend', 'mock'], mockEnv(1));
    assert.equal(r.status, 0, r.out);
    assert.equal(cardState(port, 'aa-limit'), 'awaiting-human');
    const events = readEventsOf(port, 'aa-limit');
    assert.equal(of(events, 'merge_rework').length, 2, '不再打回');
    assert.deepEqual([of(events, 'merge_rework_limit')[0].stage, of(events, 'merge_rework_limit')[0].attempts, of(events, 'merge_rework_limit')[0].max], ['train', 2, 2]);
    assert.equal(workerSessions(events), 0, '没有 worker 会话被拉起');
    assert.equal(of(events, 'merged').length, 0);
    assert.match(r.out, /任务 aa-limit 合并冲突（1 个文件）：合并回炉 2\/2 次已达上限——卡留在 awaiting-human\/，人工处置/);
  } finally {
    cleanupPort(port);
  }
});

test('列车拿不到任务锁的卡（busy）：仍是就绪态——不打回、不留人，下个静默点重试', async () => {
  const port = makePort();
  try {
    const notes = parkReady(port, 'aa-busy');
    const lock = path.join(port, '.dockmaster', 'state', '.run-aa-busy.lock');
    // 假锁要一直续拍（同步 spawn 会冻结本进程事件循环，定时器走不动）——用异步 spawn
    const beat = setInterval(() => fs.writeFileSync(lock, JSON.stringify({ pid: 999_999, task: 'aa-busy', cmd: 'run', beat: Date.now() })), 50);
    const running = spawnOrch(port, ['drain', '--workers', '2', '--backend', 'mock'], mockEnv(1));
    await sleep(600); // drain 启动要一秒上下：届时假锁已落了好几拍
    let r;
    try {
      r = await running;
    } finally {
      clearInterval(beat);
      fs.rmSync(lock, { force: true });
    }
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /⏳ 任务 aa-busy 的任务锁被持有（pid 999999，run）——本轮不带它，仍是就绪态，下个静默点重试/);
    assert.equal(cardState(port, 'aa-busy'), 'awaiting-human');
    assert.equal(of(readEventsOf(port, 'aa-busy'), 'merge_train').length, 0, '列车没处置它：不留 merge_train 事件');
    assert.doesNotMatch(r.out, /⏸ 任务 aa-busy 合并列车未能整合/);
    assert.equal(fs.existsSync(path.join(port, notes)), false, '没被整合');
    // 锁释放后的下一个静默点照常整合
    const again = runOrch(port, ['drain', '--workers', '2', '--backend', 'mock'], mockEnv(1));
    assert.equal(again.status, 0, again.out);
    assert.equal(cardState(port, 'aa-busy'), 'merged');
  } finally {
    cleanupPort(port);
  }
});

test('串行 drain 开头同样接续遗留的就绪卡（此前只有并发路径接续）', async () => {
  const port = makePort();
  try {
    for (const id of ['aa-serial', 'bb-serial']) parkReady(port, id);
    const r = runOrch(port, ['drain', '--backend', 'mock'], mockEnv(1));
    assert.equal(r.status, 0, r.out);
    assert.deepEqual([cardState(port, 'aa-serial'), cardState(port, 'bb-serial')], ['merged', 'merged']);
    assert.deepEqual(fs.readFileSync(path.join(port, 'gate-runs.txt'), 'utf8').split('\n').filter((l) => l.trim()), ['.merge-queue'], '没有卡在跑：一批只验一次');
    for (const id of ['aa-serial', 'bb-serial']) {
      const verify = of(readEventsOf(port, id), 'integration_verify');
      assert.equal(verify.length, 1);
      assert.equal(verify[0].mode, 'batch');
    }
  } finally {
    cleanupPort(port);
  }
});

test('autoapprove sweep 不再把 merge_ready 卡当超时批示：不记 autoapprove_skipped，改由合并列车接续（一批一次门禁）', async () => {
  const port = makePort({ workflow: { autoApprove: { enabled: true } } });
  try {
    for (const id of ['aa-sweep', 'bb-sweep']) parkReady(port, id);
    const r = runOrch(port, ['autoapprove', '--timeout', '1']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual([cardState(port, 'aa-sweep'), cardState(port, 'bb-sweep')], ['merged', 'merged']);
    assert.match(r.out, /等合并列车整合（已接续合并：aa-sweep, bb-sweep）/);
    for (const id of ['aa-sweep', 'bb-sweep']) {
      const events = readEventsOf(port, id);
      // 此前：没有 review_verdict 的就绪卡被记 autoapprove_skipped/no_verdict；有结论的被逐张 doApprove
      assert.equal(types(events).some((t) => t.startsWith('autoapprove')), false, `${id} 不是超时委托的对象`);
      assert.equal(of(events, 'integration_verify')[0].mode, 'batch');
    }
    assert.deepEqual(fs.readFileSync(path.join(port, 'gate-runs.txt'), 'utf8').split('\n').filter((l) => l.trim()), ['.merge-queue']);
  } finally {
    cleanupPort(port);
  }
});

test('autoapprove 超时委托的成功路径：拍板窗口已过的卡按审查结论（blockers=0）自动合并——合并后通报、以 0 退出', async () => {
  const port = makePort({ workflow: { autoApprove: { enabled: true } } });
  try {
    const id = 'aa-delegated';
    const notes = `docs/notes-${id}.md`;
    submitCard(port, { id, hints: notes });
    claimCard(port, id, notes, `${id}\n`);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path.join(port, '.dockmaster', 'worktrees', id), encoding: 'utf8' }).trim();
    moveCardFile(port, id, 'running', 'awaiting-human');
    const line = (event) => fs.appendFileSync(path.join(port, '.dockmaster', 'state', 'logs', id, 'events.jsonl'), `${JSON.stringify({ ts: new Date(Date.now() - 5 * 60_000).toISOString(), ...event })}\n`);
    line({ type: 'gate_result', gate: 'npm_test', result: 'pass', head });
    line({ type: 'review_verdict', verdict: 'approve', blockers: 0, suggestions: 1, notes: 0 });
    line({ type: 'awaiting_human', reason: 'human_gate' });
    const r = runOrch(port, ['autoapprove', '--timeout', '1']);
    assert.equal(r.status, 0, r.out);
    assert.equal(cardState(port, id), 'merged');
    assert.match(r.out, /自动合并：aa-delegated/, '合并成功的卡进得了「自动合并」通报（此前 approve 成功时返回裸布尔，这里被当成未合并跳过）');
    assert.equal(of(readEventsOf(port, id), 'merged')[0]?.auto, true);
    assert.equal(of(readEventsOf(port, id), 'autoapprove_decision')[0]?.decision, 'merge');
    assert.equal(portLines(port, 'gate-runs.txt'), 0, '门禁结论仍有效：免验证落钩');
  } finally {
    cleanupPort(port);
  }
});

test('sweep 接续时别处还有任务在跑：只做免验证落钩，不为批验干等静默（sweep 持着调度锁，干等会把 drain 挡在门外）', async () => {
  const port = makePort({ workflow: { autoApprove: { enabled: true } } });
  try {
    parkReady(port, 'aa-fresh', { gate: true }); // 门禁结论仍有效
    parkReady(port, 'bb-stale', { gateHead: 'e'.repeat(40) }); // 门禁记录对不上当前的树：结论已失效，要重验（批验须等编排器静默）
    const lock = path.join(port, '.dockmaster', 'state', '.run-zz-other.lock');
    // 假锁要一直续拍（同步 spawn 会冻结本进程事件循环，定时器走不动）——用异步 spawn
    const beat = setInterval(() => fs.writeFileSync(lock, JSON.stringify({ pid: 999_999, task: 'zz-other', cmd: 'run', beat: Date.now() })), 50);
    const running = spawnOrch(port, ['autoapprove', '--timeout', '1']);
    await sleep(600);
    let r;
    try {
      r = await running;
    } finally {
      clearInterval(beat);
      fs.rmSync(lock, { force: true });
    }
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /仍有任务在跑（zz-other）——列车只做免验证落钩/);
    assert.deepEqual([cardState(port, 'aa-fresh'), cardState(port, 'bb-stale')], ['merged', 'awaiting-human']);
    assert.equal(of(readEventsOf(port, 'aa-fresh'), 'integration_verify')[0].mode, 'fastpath');
    assert.equal(of(readEventsOf(port, 'bb-stale'), 'merge_train')[0].outcome, 'deferred', '结论已失效的卡原样交回，仍是就绪态');
    assert.equal(portLines(port, 'gate-runs.txt'), 0, '没跑门禁、没等静默');
    // 别处静默之后：下一个接续方（这里是再跑一次 sweep）把它批验合入
    const again = runOrch(port, ['autoapprove', '--timeout', '1']);
    assert.equal(again.status, 0, again.out);
    assert.equal(cardState(port, 'bb-stale'), 'merged');
    assert.equal(portLines(port, 'gate-runs.txt'), 1);
  } finally {
    cleanupPort(port);
  }
});

test('approve 成功路径：合入后 CLI 以 0 退出、卡落 merged/（approve 的返回值是结构化结果，不是裸布尔）', async () => {
  const port = makePort();
  try {
    parkReady(port, 'aa-ok', { gate: true }); // 就绪卡：人工直接 approve
    const r = runOrch(port, ['approve', 'aa-ok']);
    assert.equal(r.status, 0, r.out);
    assert.equal(cardState(port, 'aa-ok'), 'merged');
    assert.match(r.out, /已合并：[0-9a-f]{7}（任务转 merged\/）/);
    assert.doesNotMatch(r.out, /未记 merged/, '合都合了，不能反过来报「未记 merged」');
    assert.equal(of(readEventsOf(port, 'aa-ok'), 'merged')[0]?.auto, undefined, '人工放行不带 auto 标记');
    assert.equal(portLines(port, 'gate-runs.txt'), 0, '门禁结论仍有效：免验证落钩');
  } finally {
    cleanupPort(port);
  }
});

test('approve 撞上「分支已被别的整合合入、worktree 没清」：补完清理并落 merged/（不再被零提交门误判成 failed）', async () => {
  const port = makePort();
  try {
    parkReady(port, 'aa-settled');
    // 模拟「合并列车合完就崩、卡没落位、分支 / worktree 没清」：同一笔 --no-ff 合并已在基准分支上
    gitIn(port, ['merge', '--no-ff', 'feature/aa-settled', '-m', "Merge branch 'feature/aa-settled'"]);
    const doneBy = gitIn(port, ['rev-parse', 'HEAD']);
    const r = runOrch(port, ['approve', 'aa-settled']);
    assert.equal(r.status, 0, r.out);
    assert.equal(cardState(port, 'aa-settled'), 'merged');
    const events = readEventsOf(port, 'aa-settled');
    assert.equal(of(events, 'merged')[0]?.merge_commit, doneBy, '记真正的那笔合并提交，不是落位时的基准 tip');
    assert.equal(of(events, 'failed').length, 0);
    assert.equal(portLines(port, 'gate-runs.txt'), 0, '没有可验证的东西');
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', 'aa-settled')), false, 'worktree 补完清理');
  } finally {
    cleanupPort(port);
  }
});

test('sweep 子进程环境剥掉父调度器的锁豁免与合并列车标记（标记名随 envPrefix 派生）', () => {
  const cfg = { envPrefix: 'DEMO' };
  assert.equal(mergeTrainEnvName(cfg), 'DEMO_MERGE_TRAIN');
  assert.deepEqual(sweepChildEnv(cfg, { PATH: '/bin', [SCHED_LOCK_ENV]: '1', DEMO_MERGE_TRAIN: '1', KEEP: 'x' }), { PATH: '/bin', KEEP: 'x' });
  assert.deepEqual(sweepChildEnv({}, { PATH: '/bin', AGENTS_MERGE_TRAIN: '1' }), { PATH: '/bin' }, 'envPrefix 缺省 AGENTS');
});

// ---------------------------------------------------------------------------
// 4. 分区
// ---------------------------------------------------------------------------

test('分区：交互 agent 认领的在途卡拦住重叠候选；与队首相交的后车不许插队；不相交的照常填补空位', async () => {
  const port = makePort();
  try {
    submitCard(port, { id: 'x-claim', hints: 'docs/x.md' });
    claimCard(port, 'x-claim', 'docs/x.md', 'in flight\n'); // 别的 agent 正在做的卡（不持 run 锁，卡在 running/）
    submitCard(port, { id: 'h-wait', hints: 'docs/x.md|docs/l.md' }); // 与在途的 x-claim 抢 docs/x.md → 队首
    submitCard(port, { id: 'l-behind', hints: 'docs/l.md' }); // 不碰 x-claim，但与队首 h-wait 抢 docs/l.md → 陪等
    submitCard(port, { id: 'm-free', hints: 'docs/notes-m-free.md' }); // 独立工作 → 出航
    const r = runOrch(port, ['drain', '--workers', '2', '--backend', 'mock'], mockEnv(1500));
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(
      ['x-claim', 'h-wait', 'l-behind', 'm-free'].map((id) => cardState(port, id)),
      ['running', 'pending', 'pending', 'merged'],
    );
    assert.match(r.out, /不许插队：h-wait 在等在途任务让出分区，与它改动面相交的 l-behind 一并等待/);
    for (const id of ['h-wait', 'l-behind']) assert.equal(of(readEventsOf(port, id), 'task_accepted').length, 0, `${id} 不派发`);
    assert.equal(of(readEventsOf(port, 'm-free'), 'task_accepted').length, 1);
    assert.match(r.out, /无可并行调度的任务/);
  } finally {
    cleanupPort(port);
  }
});

test('分区：在途卡的实际改动越出声明面（scope 漂移）照样拦，并留 partition_overlap 痕；exclusive 卡不与任何在途并行', async () => {
  const port = makePort();
  try {
    submitCard(port, { id: 'x-drift', hints: 'docs/x.md' });
    claimCard(port, 'x-drift', 'docs/shared-drift.md', 'drift\n', { commit: false }); // 声明 docs/x.md，实际改了 docs/shared-drift.md
    submitCard(port, { id: 'y-overlap', hints: 'docs/shared-drift.md' }); // 只与在途的「实际改动」相交
    submitCard(port, { id: 'e-exclusive', hints: 'docs/e.md', extra: ['exclusive: true'] });
    submitCard(port, { id: 'm-free', hints: 'docs/notes-m-free.md' });
    const r = runOrch(port, ['drain', '--workers', '2', '--backend', 'mock'], mockEnv(1500));
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(
      ['x-drift', 'y-overlap', 'e-exclusive', 'm-free'].map((id) => cardState(port, id)),
      ['running', 'pending', 'pending', 'merged'],
    );
    const overlap = fleetEvents(port).filter((e) => e.type === 'partition_overlap');
    assert.deepEqual(overlap.map((e) => [e.task, e.blocked_by, e.via]), [['y-overlap', 'x-drift', 'files']], '只按声明面看这两张卡不相交——实际改动面才拦得住');
  } finally {
    cleanupPort(port);
  }
});

// ---------------------------------------------------------------------------
// worker 白名单
// ---------------------------------------------------------------------------

test('worker 白名单：放行 git rebase（回炉要 worker 自己 rebase），交互形态仍禁', () => {
  const args = buildClaudeArgs({ maxTurns: 5, readonly: false, web: false, model: null, settingsFile: '/tmp/x.json' });
  const allowedAt = args.indexOf('--allowedTools');
  const disallowedAt = args.indexOf('--disallowedTools');
  const allowed = args.slice(allowedAt + 1, disallowedAt);
  const disallowed = args.slice(disallowedAt + 1);
  assert.ok(allowed.includes('Bash(git rebase:*)'));
  assert.ok(allowed.includes('PowerShell(git rebase:*)'));
  for (const p of [
    'Bash(git rebase -i:*)',
    'PowerShell(git rebase -i:*)',
    'Bash(git rebase --interactive:*)',
    'Bash(git rebase -x:*)',
    'PowerShell(git rebase --exec:*)', // --exec / -x：每个重放提交后跑任意命令（纵深防御，裁决在 policy.mjs rebase-args）
  ]) assert.ok(disallowed.includes(p), p);
  assert.ok(disallowed.includes('Bash(git push:*)'), '发布红线不动');
});
