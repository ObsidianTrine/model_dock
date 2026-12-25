// merge-train.test.mjs — 批量整合（合并队列 queue / 合并列车 train）的回归锚。
// 覆盖 2026-12-12 重构的三条行为：一批一次门禁；冲突卡隔离后继续验其余（不砍队尾、
// 不再整批无绿）；红批退回逐张整合定位元凶（不线性缩批）。外加列车的免验证落钩与
// 队列不再因活跃编排器任务锁拒绝启动。真实 git 拓扑（临时港），不碰真实队列。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { makePort, gitIn, gitOk, runFb, startAndCommit, commitOnBase, cleanupPort, portLines, portFlag, submitCard, readEventsOf } from './helpers/port.mjs';
import { moveCard } from '../scripts/orchestrator/queue.mjs';
import { appendEvent, logDir } from '../scripts/orchestrator/events.mjs';
import { leaveTrainResultToHuman, trainBudgetMs } from '../scripts/orchestrator/merge-train.mjs';
import { INTEGRATE_CAS_ATTEMPTS, integrateWorstCaseMs, verifyCmdTimeoutMs } from '../scripts/orchestrator/integration.mjs';

const exists = (port, f) => fs.existsSync(path.join(port, f));
const gone = (port, id) => !fs.existsSync(path.join(port, '.dockmaster', 'worktrees', id));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 轮询到条件成立（上限 20s）。 */
async function waitFor(pred, what) {
  for (let i = 0; i < 400; i++) {
    if (pred()) return;
    await sleep(50);
  }
  assert.fail(`等待超时：${what}`);
}

/** 异步跑临时港里的 feature-branch.mjs（要和别的进程并发时用）。返回 { status, out } 的 Promise。 */
function spawnFb(port, args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(port, '.dockmaster', 'scripts', 'feature-branch.mjs'), ...args], {
      cwd: port,
      env: { ...process.env, FINISH_LOCK_WAIT_SECONDS: '10', FINISH_COLLISION_POLL_MS: '100', ...extraEnv },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (status) => resolve({ status, out }));
  });
}

function resultFile(port, name) {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'train-result-')), name);
}

function readResult(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('合并列车：两张卡一批、一次门禁、全部落钩，结果文件逐卡记账，验证期间不持锁', () => {
  const port = makePort();
  try {
    startAndCommit(port, 'aa-train', 'a.txt');
    startAndCommit(port, 'bb-train', 'b.txt');
    const file = resultFile(port, 'r.json');
    const r = runFb(port, ['train', '--result', file, 'aa-train', 'bb-train']);
    assert.equal(r.status, 0, r.out);
    const out = readResult(file);
    assert.deepEqual(out.results.map((x) => [x.id, x.status]), [['aa-train', 'merged'], ['bb-train', 'merged']]);
    const heads = gitIn(port, ['log', '--merges', '--reverse', '--format=%H', 'develop']).split('\n'); // 回放顺序
    assert.deepEqual(out.results.map((x) => x.merge_commit), heads, '逐卡 merge_commit 记账（按回放顺序）');
    for (const x of out.results) assert.equal(x.cleanup_failed, false);
    assert.equal(portLines(port, 'gate-runs.txt'), 1, '一批只跑一次门禁');
    assert.equal(portLines(port, 'gate-lock-violations.txt'), 0, '验证窗口内不得持有 .finish.lock');
    assert.equal(exists(port, 'a.txt') && exists(port, 'b.txt'), true);
    assert.equal(gone(port, 'aa-train') && gone(port, 'bb-train'), true, 'worktree 已清理');
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.merge-queue')), false, '临时集成分支不残留');
    assert.deepEqual(
      gitIn(port, ['log', '--merges', '--reverse', '--format=%s', 'develop']).split('\n'),
      ["Merge branch 'feature/aa-train'", "Merge branch 'feature/bb-train'"],
      '回放用标准合并标题（reconcile 可识别）',
    );
  } finally {
    cleanupPort(port);
  }
});

test('批量整合冲突隔离：中间一张与链冲突只隔离它，后面的卡照常入批合入', () => {
  const port = makePort({ files: { 'shared.txt': 'line\n' } });
  try {
    startAndCommit(port, 'aa-first', 'shared.txt', 'first\n');
    startAndCommit(port, 'bb-clash', 'shared.txt', 'clash\n');
    startAndCommit(port, 'cc-tail', 'c.txt');
    const r = runFb(port, ['queue']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /feature\/bb-clash 与基准或前序候选冲突（1 个文件）——隔离，继续验其余/);
    assert.equal(fs.readFileSync(path.join(port, 'shared.txt'), 'utf8'), 'first\n', 'aa-first 已合入');
    assert.equal(exists(port, 'c.txt'), true, 'cc-tail 不因前序冲突被连坐（此前缩批会把它一并落车）');
    assert.equal(gone(port, 'bb-clash'), false, '冲突卡的 worktree 保留');
    assert.equal(portLines(port, 'gate-runs.txt'), 1, '隔离后剩余候选仍只验一次');
    assert.match(r.out, /合并队列完成（mq-\d+）：合并 2 个，隔离\/回炉 1 个/);
    assert.match(r.out, /隔离 bb-clash/);
  } finally {
    cleanupPort(port);
  }
});

test('批量整合红批：退回逐张整合定位元凶——单卡绿的先合入，组合后红的回炉', () => {
  const port = makePort();
  try {
    startAndCommit(port, 'aa-ok', 'a.txt');
    startAndCommit(port, 'bb-interact', 'b.txt');
    fs.writeFileSync(path.join(port, 'gate-fail-when-both.txt'), 'a.txt\nb.txt\n'); // 两绿合红的语义冲突桩
    const file = resultFile(port, 'r.json');
    const r = runFb(port, ['train', '--result', file, 'aa-ok', 'bb-interact']);
    assert.equal(r.status, 0, r.out);
    const out = readResult(file);
    assert.deepEqual(out.results.map((x) => [x.id, x.status]), [['aa-ok', 'merged'], ['bb-interact', 'verification_failed']]);
    assert.equal(exists(port, 'a.txt'), true, '单卡绿的先合入');
    assert.equal(exists(port, 'b.txt'), false, '组合后红的未合入');
    assert.equal(gone(port, 'bb-interact'), false, '回炉卡 worktree 保留');
    assert.equal(portLines(port, 'gate-runs.txt'), 3, '批验 1 次 + 逐张各 1 次（不是每减一个队尾就重跑一批）');
    assert.match(r.out, /合并后门禁失败.*退回逐张整合定位元凶/);
  } finally {
    cleanupPort(port);
  }
});

test('合并列车免验证落钩：门禁结论仍有效的新鲜卡不重跑门禁；已失效的卡在 fast-path-only 下原样交回', () => {
  const port = makePort();
  try {
    startAndCommit(port, 'aa-fresh', 'a.txt');
    const freshHead = gitIn(path.join(port, '.dockmaster', 'worktrees', 'aa-fresh'), ['rev-parse', 'HEAD']);
    // 编排器跑完门禁先落账，再把同一份 head 经 --gate 交给列车：免验证只认账上的记录（2026-12-19 审查后）
    appendEvent(logDir(port, 'aa-fresh'), 'gate_result', { gate: 'npm_test', result: 'pass', head: freshHead });
    const f1 = resultFile(port, 'r1.json');
    const r1 = runFb(port, ['train', '--result', f1, '--fast-path-only', '--gate', `aa-fresh=${freshHead}`, 'aa-fresh']);
    assert.equal(r1.status, 0, r1.out);
    assert.deepEqual([readResult(f1).results[0].id, readResult(f1).results[0].status], ['aa-fresh', 'merged'], '逐卡结果带 id（父进程按 id 对账落位）');
    assert.equal(portLines(port, 'gate-runs.txt'), 0, '门禁验证过的树原样落钩，不重跑');

    startAndCommit(port, 'bb-stale', 'b.txt');
    const staleHead = gitIn(path.join(port, '.dockmaster', 'worktrees', 'bb-stale'), ['rev-parse', 'HEAD']);
    appendEvent(logDir(port, 'bb-stale'), 'gate_result', { gate: 'npm_test', result: 'pass', head: staleHead });
    commitOnBase(port, 'up.txt', 'upstream\n');
    const f2 = resultFile(port, 'r2.json');
    const r2 = runFb(port, ['train', '--result', f2, '--fast-path-only', '--gate', `bb-stale=${staleHead}`, 'bb-stale']);
    assert.equal(r2.status, 0, r2.out);
    assert.equal(readResult(f2).results[0].status, 'deferred', '门禁结论已失效、调用方不许此刻测试 → 原样交回');
    assert.equal(readResult(f2).results[0].reason, 'base_advanced');
    assert.equal(portLines(port, 'gate-runs.txt'), 0, 'deferred 不跑门禁');
    assert.equal(gone(port, 'bb-stale'), false);

    // 静默点再整合：rebase 到新基准后验证一次再落钩
    const f3 = resultFile(port, 'r3.json');
    const r3 = runFb(port, ['train', '--result', f3, 'bb-stale']);
    assert.equal(r3.status, 0, r3.out);
    assert.equal(readResult(f3).results[0].status, 'merged');
    assert.equal(portLines(port, 'gate-runs.txt'), 1);
    assert.equal(exists(port, 'b.txt'), true);
  } finally {
    cleanupPort(port);
  }
});

test('合并队列不再因活跃编排器任务锁拒绝启动：等其静默后照常整合', async () => {
  const port = makePort();
  try {
    startAndCommit(port, 'aa-quiet', 'a.txt');
    // 伪造一个存活的任务锁（心跳新鲜），由「别人」在队列进入等待后释放。
    // 时序封闭化（TODOList ⑤，比照 ea4bb07）：旧版赌「队列子进程 700ms 内走到锁扫描点」——
    // 门禁负载下走不到，锁先撤、等待分支没触发，假红（12-17 / 12-25 两次门禁实测）。
    // 改为事件驱动：心跳一直跳到队列输出「须等编排器静默」为止，再放锁；等待消息本身就是断言对象。
    const lockDir = path.join(port, '.dockmaster', 'state');
    fs.mkdirSync(lockDir, { recursive: true });
    const lock = path.join(lockDir, '.run-other-task.lock');
    const beat = setInterval(() => fs.writeFileSync(lock, JSON.stringify({ pid: 999_999, task: 'other-task', cmd: 'run', beat: Date.now() })), 50);
    const script = path.join(port, '.dockmaster', 'scripts', 'feature-branch.mjs');
    let out = '';
    const done = new Promise((resolve) => {
      const proc = spawn(process.execPath, [script, 'queue'], { cwd: port, env: { ...process.env, FINISH_COLLISION_POLL_MS: '100' } });
      proc.stdout.on('data', (d) => { out += d; });
      proc.stderr.on('data', (d) => { out += d; });
      proc.on('close', (status) => resolve({ status, out }));
    });
    const sawWait = await new Promise((resolve) => {
      const startedAt = Date.now();
      const t = setInterval(() => {
        if (/须等编排器静默/.test(out)) { clearInterval(t); resolve(true); }
        else if (Date.now() - startedAt > 30_000) { clearInterval(t); resolve(false); }
      }, 25);
    });
    clearInterval(beat);
    fs.rmSync(lock, { force: true });
    assert.ok(sawWait, `队列未在 30s 内进入「等编排器静默」等待，实际输出：\n${out}`);
    const r = await done;
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /须等编排器静默后开跑/, '不再是「编排器正在活跃——合并队列会撞车」的直接退出');
    assert.equal(exists(port, 'a.txt'), true);
  } finally {
    cleanupPort(port);
  }
});

test('合并列车入口校验：缺结果文件 / 缺任务 id 直接报用法', () => {
  const port = makePort();
  try {
    assert.notEqual(runFb(port, ['train']).status, 0);
    assert.notEqual(runFb(port, ['train', '--result', resultFile(port, 'x.json')]).status, 0);
    // 点名不存在的任务：跳过并记账，不崩
    const f = resultFile(port, 'r.json');
    const r = runFb(port, ['train', '--result', f, 'no-such-task']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(readResult(f).results.map((x) => [x.id, x.status]), [['no-such-task', 'skipped']]);
  } finally {
    cleanupPort(port);
  }
});

// ---------------------------------------------------------------------------
// 2026-12-12 独立审查回归：复查失效的锁纪律 / 批验现场的环境准备 / 分支消失 /
// 回合并欠条 / 合并队列避让列车
// ---------------------------------------------------------------------------

const gateRuns = (port) => fs.readFileSync(path.join(port, 'gate-runs.txt'), 'utf8').split('\n').filter((l) => l.trim());

/** 把一张已认领的卡摆成「等合并列车整合」：卡移到 awaiting-human/，最新裁决 merge_ready。 */
function parkAsMergeReady(port, id) {
  const queue = path.join(port, '.dockmaster', 'state', 'queue');
  moveCard(queue, id, 'running', 'awaiting-human');
  appendEvent(path.join(port, '.dockmaster', 'state', 'logs', id), 'auto_merge', { level: 'L0' });
  appendEvent(path.join(port, '.dockmaster', 'state', 'logs', id), 'merge_ready', { level: 'L0' });
}

test('批量整合复查失效：验证期间基准被推进 → 整批作废、重新组批验证后再落钩（不合入没验证过的树）', () => {
  const port = makePort();
  try {
    startAndCommit(port, 'aa-cas', 'a.txt');
    startAndCommit(port, 'bb-cas', 'b.txt');
    fs.writeFileSync(path.join(port, 'gate-advance-left.txt'), '1'); // 只在第一次批验期间推进基准
    const file = resultFile(port, 'r.json');
    const r = runFb(port, ['train', '--result', file, 'aa-cas', 'bb-cas']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(readResult(file).results.map((x) => [x.id, x.status]), [['aa-cas', 'merged'], ['bb-cas', 'merged']]);
    assert.deepEqual(gateRuns(port), ['.merge-queue', '.merge-queue'], '作废的那批不算数：重新组批后再验一次');
    assert.match(r.out, /本批验证结果作废，重新组批验证（第 1 次）/);
    assert.equal(portLines(port, 'gate-lock-violations.txt'), 0);
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.merge-queue')), false, '临时集成分支不残留');
  } finally {
    cleanupPort(port);
  }
});

test('批量整合连续复查失效 → 退回逐张整合：逐张在放锁之后跑，不与自己的批锁对撞', () => {
  const port = makePort();
  try {
    startAndCommit(port, 'aa-stale', 'a.txt');
    startAndCommit(port, 'bb-stale', 'b.txt');
    fs.writeFileSync(path.join(port, 'gate-advance-left.txt'), String(INTEGRATE_CAS_ATTEMPTS)); // 每轮批验期间基准都被推进
    const file = resultFile(port, 'r.json');
    const r = runFb(port, ['train', '--result', file, 'aa-stale', 'bb-stale'], { FINISH_LOCK_WAIT_SECONDS: '0' }); // 撞上自己的锁 = 立刻 die，不靠等超时暴露
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(readResult(file).results.map((x) => [x.id, x.status]), [['aa-stale', 'merged'], ['bb-stale', 'merged']]);
    assert.match(r.out, /连续失效——退回逐张整合/);
    assert.deepEqual(gateRuns(port), ['.merge-queue', '.merge-queue', '.merge-queue', 'aa-stale', 'bb-stale'], `批验 ${INTEGRATE_CAS_ATTEMPTS} 轮（复查上限）+ 逐张各 1 轮`);
    // 此前逐张回退跑在批锁里面：逐张整合的验证窗口内持有 .finish.lock（锁外验证纪律破），
    // 且它自己拿这把锁时会和本进程的批锁对撞
    assert.equal(portLines(port, 'gate-lock-violations.txt'), 0, '逐张整合的验证窗口内不得持有 .finish.lock');
    assert.doesNotMatch(r.out, /another finish is (already running|running)/);
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.finish.lock')), false, '批锁已放');
  } finally {
    cleanupPort(port);
  }
});

test('批验现场先跑 setupCmd：要装依赖才跑得起门禁的宿主，批验一次门禁即绿', () => {
  const port = makePort({
    workflow: { setupCmd: ['node ../../../setup.cjs'] },
    files: {
      '.gitignore': '.dockmaster/worktrees/\n.dockmaster/state/\nNOTES.md\ndeps/\nsetup-runs.txt\n',
      'setup.cjs': [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "fs.mkdirSync('deps', { recursive: true });",
        "fs.writeFileSync(path.join('deps', 'installed.txt'), process.cwd());",
        "fs.appendFileSync(path.join(__dirname, 'setup-runs.txt'), `${path.basename(process.cwd())}\\n`);",
      ].join('\n'),
    },
  });
  try {
    startAndCommit(port, 'aa-setup', 'a.txt'); // start 同样在各卡 worktree 里跑 setup
    startAndCommit(port, 'bb-setup', 'b.txt');
    fs.writeFileSync(path.join(port, 'gate-require.txt'), 'deps/installed.txt\n'); // 没装依赖 = 门禁红
    const r = runFb(port, ['queue']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /合并队列完成（mq-\d+）：合并 2 个/);
    assert.equal(portLines(port, 'gate-runs.txt'), 1, '批验现场装好依赖：一轮门禁即绿（此前必红 → 白跑一轮再退回逐张）');
    assert.deepEqual(
      fs.readFileSync(path.join(port, 'setup-runs.txt'), 'utf8').split('\n').filter((l) => l.trim()),
      ['aa-setup', 'bb-setup', '.merge-queue'],
    );
  } finally {
    cleanupPort(port);
  }
});

test('批验现场的 setupCmd 失败：不浪费一轮门禁，直接退回逐张整合（各卡 worktree 已装过依赖）', () => {
  const port = makePort({
    workflow: { setupCmd: ['node ../../../setup.cjs'] },
    files: {
      '.gitignore': '.dockmaster/worktrees/\n.dockmaster/state/\nNOTES.md\ndeps/\n',
      'setup.cjs': [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "if (path.basename(process.cwd()) === '.merge-queue') process.exit(1);",
        "fs.mkdirSync('deps', { recursive: true });",
        "fs.writeFileSync(path.join('deps', 'installed.txt'), 'ok');",
      ].join('\n'),
    },
  });
  try {
    startAndCommit(port, 'aa-sfail', 'a.txt');
    startAndCommit(port, 'bb-sfail', 'b.txt');
    fs.writeFileSync(path.join(port, 'gate-require.txt'), 'deps/installed.txt\n');
    const r = runFb(port, ['queue']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /合并队列完成（mq-\d+）：合并 2 个/);
    assert.match(r.out, /setupCmd）失败——不浪费一轮门禁，直接退回逐张整合/);
    assert.deepEqual(gateRuns(port), ['aa-sfail', 'bb-sfail'], '批验现场没跑门禁');
  } finally {
    cleanupPort(port);
  }
});

test('批验途中 die（落钩前撞上别的 finish 持锁、等锁超时）→ 退出兜底撤掉临时集成分支，已定局结果不丢', () => {
  const port = makePort();
  try {
    startAndCommit(port, 'aa-die', 'a.txt');
    startAndCommit(port, 'bb-die', 'b.txt');
    portFlag(port, 'gate-plant-lock.flag', true);
    const file = resultFile(port, 'r.json');
    const r = runFb(port, ['train', '--result', file, 'aa-die', 'bb-die'], { FINISH_LOCK_WAIT_SECONDS: '1' });
    assert.notEqual(r.status, 0);
    assert.match(r.out, /another finish is still running after waiting/);
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.merge-queue')), false, 'die 不跑 finally：批验现场由进程退出兜底撤掉');
    assert.equal(fs.existsSync(file), false, '一张都没定局：不产生结果文件（调用方按「未取得结果」处理，卡仍是就绪态）');
    assert.equal(exists(port, 'a.txt'), false);
  } finally {
    cleanupPort(port);
  }
});

test('候选分支在批验期间被别处合并并清理：按 gone 跳过（不崩、不误判冲突），其余照常落钩', () => {
  const port = makePort();
  try {
    startAndCommit(port, 'aa-stay', 'a.txt');
    startAndCommit(port, 'bb-vanish', 'b.txt');
    fs.writeFileSync(path.join(port, 'gate-remove-during-batch.txt'), 'bb-vanish\n');
    const file = resultFile(port, 'r.json');
    const r = runFb(port, ['train', '--result', file, 'aa-stay', 'bb-vanish']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(readResult(file).results.map((x) => [x.id, x.status]), [['bb-vanish', 'gone'], ['aa-stay', 'merged']]);
    assert.match(r.out, /feature\/bb-vanish 已不在（多半已被别处合并并清理）——跳过/);
    assert.equal(exists(port, 'a.txt'), true);
    assert.equal(exists(port, 'b.txt'), false);
  } finally {
    cleanupPort(port);
  }
});

test('hotfix 卡经批量整合合并后同样落回合并欠条（与单卡 finish 同款）', () => {
  const port = makePort();
  try {
    for (const id of ['hot-aa', 'hot-bb']) {
      submitCard(port, { id, hints: `${id}.txt`, extra: ['kind: hotfix'] });
      startAndCommit(port, id, `${id}.txt`);
    }
    const r = runFb(port, ['queue']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /合并队列完成（mq-\d+）：合并 2 个/);
    for (const id of ['hot-aa', 'hot-bb']) {
      const file = path.join(port, '.dockmaster', 'state', 'backports', `${id}.json`);
      const duty = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(duty.lane, 'hotfix');
      assert.equal(duty.commits.length, 1, `${id}：欠条带该任务的提交（合并后分支即删，事后无法反推）`);
      assert.equal(gitIn(port, ['rev-parse', `${duty.merge_sha}^2`]).trim(), duty.commits[0], 'merge_sha 是它在基准上的那笔合并（第二父提交 = 卡的提交）');
    }
  } finally {
    cleanupPort(port);
  }
});

test('两个批量整合撞车：批验现场同一时间只给一个批用——后到的等现场锁，不再拆掉前一个正在验证的现场', async () => {
  const port = makePort();
  try {
    for (const id of ['aa-b1', 'bb-b1', 'cc-b2', 'dd-b2']) startAndCommit(port, id, `${id}.txt`);
    portFlag(port, 'gate-slow.flag', true); // 撑开验证窗口
    const f1 = resultFile(port, 'r1.json');
    const f2 = resultFile(port, 'r2.json');
    const first = spawnFb(port, ['train', '--result', f1, 'aa-b1', 'bb-b1']);
    await waitFor(() => fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.batch.lock')), '第一批拿到现场锁');
    const second = spawnFb(port, ['train', '--result', f2, 'cc-b2', 'dd-b2']); // 第一批还在批验时到场
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.status, 0, r1.out);
    assert.equal(r2.status, 0, r2.out);
    assert.doesNotMatch(r1.out, /another batch integration is running/);
    assert.match(r2.out, /another batch integration is running [^\n]*— waiting up to \d+s/, '后到的等现场锁');
    for (const [file, ids] of [[f1, ['aa-b1', 'bb-b1']], [f2, ['cc-b2', 'dd-b2']]]) {
      assert.deepEqual(readResult(file).results.map((x) => [x.id, x.status]), ids.map((id) => [id, 'merged']), '两张都合入、各记各的账');
    }
    // 各批各验一次：没有谁的门禁跑在被别人拆掉 / 重建的现场里（此前现场无保护，回放的是没验证过的树）
    assert.deepEqual(gateRuns(port), ['.merge-queue', '.merge-queue']);
    for (const id of ['aa-b1', 'bb-b1', 'cc-b2', 'dd-b2']) assert.equal(exists(port, `${id}.txt`), true, `${id} 合入`);
    assert.equal(portLines(port, 'gate-lock-violations.txt'), 0, '整合锁仍然只罩回放');
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.batch.lock')), false, '现场锁已放');
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.merge-queue')), false, '现场已撤');
  } finally {
    cleanupPort(port);
  }
});

test('批量整合 + rerere：候选之间冲突但 rerere 有既往解法——建链与回放都按既往解法续跑，主检出不留 merge 态', () => {
  const port = makePort({ files: { 'shared.txt': 'base\n' } });
  try {
    startAndCommit(port, 'card-a', 'shared.txt', 'from a\n');
    startAndCommit(port, 'card-b', 'shared.txt', 'from b\n');
    // 造一份既往解法，方向与批验建链一致：先合 card-a，再合 card-b 冲突 → 取 card-b 一侧解决并提交；
    // rerere 记下解法后把基准分支退回
    const baseTip = gitIn(port, ['rev-parse', 'HEAD']);
    gitIn(port, ['merge', '--no-ff', 'feature/card-a', '-m', "Merge branch 'feature/card-a'"]);
    assert.notEqual(gitOk(port, ['merge', '--no-ff', 'feature/card-b', '-m', "Merge branch 'feature/card-b'"]), true);
    gitIn(port, ['checkout', '--theirs', '--', 'shared.txt']);
    gitIn(port, ['add', 'shared.txt']);
    gitIn(port, ['-c', 'core.editor=true', 'commit', '--no-edit']);
    gitIn(port, ['reset', '--hard', baseTip]);
    const r = runFb(port, ['queue']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /合并队列完成（mq-\d+）：合并 2 个/);
    // git 的 rerere 提示走子进程 stderr、不进这份输出；路径走没走看结果：两张都在批里（没有一张被
    // 当成冲突隔离）、且只验了一次门禁——说明建链与回放都是靠既往解法续跑下来的
    assert.doesNotMatch(r.out, /隔离/);
    assert.doesNotMatch(r.out, /队列回放合并 .* 失败/);
    for (const id of ['card-a', 'card-b']) assert.equal(readEventsOf(port, id).filter((e) => e.type === 'integration_verify')[0]?.mode, 'batch', `${id} 经批验合入`);
    assert.equal(fs.readFileSync(path.join(port, 'shared.txt'), 'utf8'), 'from b\n', '按既往解法（取 card-b 一侧）合入');
    assert.equal(gitOk(port, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']), false, '主检出不在 merge 态（此前回放失败会把它留在 merge 态，后续 finish / queue 全被挡）');
    assert.equal(portLines(port, 'gate-runs.txt'), 1, '批验一次；回放不再各跑一遍');
    // 回放到基准上的树 == 批验验证过的树：逐张合并提交的标题仍是标准合并标题
    assert.deepEqual(
      gitIn(port, ['log', '--merges', '--reverse', '--format=%s', 'develop']).split('\n').slice(-2),
      ["Merge branch 'feature/card-a'", "Merge branch 'feature/card-b'"],
    );
    assert.equal(gone(port, 'card-a') && gone(port, 'card-b'), true);
  } finally {
    cleanupPort(port);
  }
});

test('批验现场的 setupCmd 挂住：按验证命令同款超时收割，直接退回逐张整合', () => {
  const port = makePort({
    workflow: { setupCmd: ['node ../../../setup.cjs'] },
    files: {
      '.gitignore': '.dockmaster/worktrees/\n.dockmaster/state/\nNOTES.md\ndeps/\n',
      'setup.cjs': [
        "const path = require('node:path');",
        "const { execFileSync } = require('node:child_process');",
        "if (path.basename(process.cwd()) === '.merge-queue') { execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'inherit' }); }", // 卡 worktree 里秒回，批验现场里挂住
        "require('node:fs').mkdirSync('deps', { recursive: true });",
        "require('node:fs').writeFileSync(path.join('deps', 'installed.txt'), 'ok');",
      ].join('\n'),
    },
  });
  try {
    startAndCommit(port, 'aa-tmo', 'a.txt');
    startAndCommit(port, 'bb-tmo', 'b.txt');
    fs.writeFileSync(path.join(port, 'gate-require.txt'), 'deps/installed.txt\n');
    const r = runFb(port, ['queue'], { FINISH_TESTCMD_TIMEOUT_MS: '600' });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /批验现场的 setup 未成功（超时）：node \.\.\/\.\.\/\.\,?\/setup\.cjs|批验现场的 setup 未成功（超时）/);
    assert.match(r.out, /setupCmd）失败——不浪费一轮门禁，直接退回逐张整合/);
    assert.deepEqual(gateRuns(port), ['aa-tmo', 'bb-tmo'], '批验现场没跑门禁；挂住的 setup 被收割后进程没有停摆');
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.batch.lock')), false, '现场锁已放');
  } finally {
    cleanupPort(port);
  }
});

test('等整合锁期间批验现场锁被接管：本批验证结果作废、不落钩，拿回现场锁后重新组批验证', () => {
  const port = makePort();
  try {
    startAndCommit(port, 'aa-lost', 'a.txt');
    startAndCommit(port, 'bb-lost', 'b.txt');
    portFlag(port, 'gate-steal-batch.flag', true);
    const file = resultFile(port, 'r.json');
    const r = runFb(port, ['train', '--result', file, 'aa-lost', 'bb-lost']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /等整合锁期间批验现场锁被接管——本批验证结果作废，重新组批验证/);
    assert.deepEqual(readResult(file).results.map((x) => [x.id, x.status]), [['aa-lost', 'merged'], ['bb-lost', 'merged']]);
    assert.deepEqual(gateRuns(port), ['.merge-queue', '.merge-queue'], '作废的那批不算数：重新组批后再验一次');
    assert.equal(exists(port, 'a.txt') && exists(port, 'b.txt'), true);
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.batch.lock')), false, '现场锁已放');
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.merge-queue')), false, '现场已撤');
  } finally {
    cleanupPort(port);
  }
});

test('整合锁被别人占着：fail-fast 与等锁超时的报错里，重跑命令带得上任务 id', () => {
  const port = makePort();
  try {
    startAndCommit(port, 'aa-msg', 'a.txt');
    const lock = path.join(port, '.dockmaster', 'worktrees', '.finish.lock');
    // 别人的活锁在验证结束时才落下（门禁桩）：验证窗口里不能有整合锁，否则门禁桩按「锁外验证」纪律直接判红
    portFlag(port, 'gate-plant-lock.flag', true);
    const fast = runFb(port, ['finish', 'aa-msg'], { FINISH_LOCK_WAIT_SECONDS: '0' });
    assert.equal(fast.status, 1);
    assert.match(fast.out, /another finish is already running [^\n]*\n  Wait for it to complete, then re-run: node \.dockmaster\/scripts\/feature-branch\.mjs finish aa-msg/);
    fs.rmSync(lock, { force: true });
    portFlag(port, 'gate-plant-lock.flag', true);
    const slow = runFb(port, ['finish', 'aa-msg'], { FINISH_LOCK_WAIT_SECONDS: '1' });
    assert.equal(slow.status, 1);
    assert.match(slow.out, /another finish is still running after waiting \d+s [^\n]*\n  Wait for it to complete, then re-run: node \.dockmaster\/scripts\/feature-branch\.mjs finish aa-msg/);
    assert.doesNotMatch(`${fast.out}${slow.out}`, /undefined/);
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, 999_999, '别人的锁没被误删');
  } finally {
    cleanupPort(port);
  }
});

test('建批验现场期间现场锁被接管（同步操作冻结心跳）：不在别人的现场里跑验证，拿回现场锁后重新组批', () => {
  const port = makePort();
  try {
    startAndCommit(port, 'aa-early', 'a.txt');
    startAndCommit(port, 'bb-early', 'b.txt');
    // 建现场会触发检出：用 post-checkout 钩子在这一刻把现场锁换成别人（心跳已陈旧，方便原批拿回）
    const hooks = path.join(port, '.git', 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(
      path.join(hooks, 'post-checkout'),
      [
        '#!/bin/sh',
        `if [ "$(basename "$PWD")" = ".merge-queue" ] && [ -f "${port}/steal.once" ]; then`,
        `  rm -f "${port}/steal.once"`,
        '  beat=$(( $(date +%s) * 1000 - 120000 ))',
        `  printf '{"pid":999999,"task":"other-batch","beat":%s}' "$beat" > "${port}/.dockmaster/worktrees/.batch.lock"`,
        'fi',
        'exit 0',
        '',
      ].join('\n'),
    );
    fs.chmodSync(path.join(hooks, 'post-checkout'), 0o755);
    fs.writeFileSync(path.join(port, 'steal.once'), '');
    const file = resultFile(port, 'r.json');
    const r = runFb(port, ['train', '--result', file, 'aa-early', 'bb-early']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /建批验现场期间批验现场锁被接管——本批作废，重新排队/);
    assert.deepEqual(gateRuns(port), ['.merge-queue'], '被接管的那一轮没有跑验证：只有重新组批后的那一次');
    assert.deepEqual(readResult(file).results.map((x) => [x.id, x.status]), [['aa-early', 'merged'], ['bb-early', 'merged']]);
    assert.equal(exists(port, 'a.txt') && exists(port, 'b.txt'), true);
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.batch.lock')), false, '现场锁已放');
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.merge-queue')), false, '现场已撤');
  } finally {
    cleanupPort(port);
  }
});

test('分支已被别的整合合入、分支与 worktree 没清：批内按已合并收尾并补完清理；从没提交过的分支不算', () => {
  const port = makePort();
  try {
    startAndCommit(port, 'aa-done', 'a.txt');
    startAndCommit(port, 'bb-fresh', 'b.txt');
    gitIn(port, ['merge', '--no-ff', 'feature/aa-done', '-m', "Merge branch 'feature/aa-done'"]); // 别的整合方合完了，分支 / worktree 没清
    const doneBy = gitIn(port, ['rev-parse', 'HEAD']);
    runFb(port, ['start', 'cc-nothing']); // 建了 worktree 但一个提交都没有：不能被当成「已合并」
    const file = resultFile(port, 'r.json');
    const r = runFb(port, ['train', '--result', file, 'aa-done', 'bb-fresh', 'cc-nothing']);
    assert.equal(r.status, 0, r.out);
    const out = readResult(file);
    assert.deepEqual(out.results.map((x) => [x.id, x.status]), [['cc-nothing', 'skipped'], ['aa-done', 'merged'], ['bb-fresh', 'merged']]);
    assert.equal(out.results[1].already_merged, true);
    assert.equal(out.results[1].merge_commit, doneBy, '记的是真正的那笔合并提交');
    assert.match(out.results[0].reason ?? '', /相对基准分支零提交/);
    assert.match(r.out, /feature\/aa-done 已被别的整合合入 develop（合并提交 [0-9a-f]{7}）——按已合并收尾，补完清理/);
    assert.deepEqual(gateRuns(port), ['.merge-queue'], '只为还没合入的那张验一次');
    assert.equal(gone(port, 'aa-done') && gone(port, 'bb-fresh'), true, '两张的 worktree 都清了');
    assert.equal(gitOk(port, ['rev-parse', '--verify', '--quiet', 'refs/heads/feature/aa-done']), false, '已合并的分支一并删除');
    assert.equal(gone(port, 'cc-nothing'), false, '零提交的卡现场原样保留（留人核对是不是漏提交）');
  } finally {
    cleanupPort(port);
  }
});

test('finish 撞上「分支已被别的整合合入、worktree 没清」：补完清理即成功收尾（不再撞零提交门）', () => {
  const port = makePort();
  try {
    startAndCommit(port, 'aa-left', 'a.txt');
    gitIn(port, ['merge', '--no-ff', 'feature/aa-left', '-m', "Merge branch 'feature/aa-left'"]);
    const r = runFb(port, ['finish', 'aa-left']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /feature\/aa-left 已被别的整合合入 develop（合并提交 [0-9a-f]{7}）——补完清理/);
    assert.equal(gone(port, 'aa-left'), true);
    assert.equal(portLines(port, 'gate-runs.txt'), 0, '没有可验证的东西');
    assert.equal(readEventsOf(port, 'aa-left').filter((e) => e.type === 'integration_verify')[0]?.reason, 'already_merged');
  } finally {
    cleanupPort(port);
  }
});

test('批验现场锁被别人占着且不等（FINISH_LOCK_WAIT_SECONDS=0）：不建现场、不合并，报错说出路', () => {
  const port = makePort();
  try {
    startAndCommit(port, 'aa-busy2', 'a.txt');
    startAndCommit(port, 'bb-busy2', 'b.txt');
    const lock = path.join(port, '.dockmaster', 'worktrees', '.batch.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: 999_999, task: 'other-batch', time: new Date().toISOString(), beat: Date.now() }));
    const file = resultFile(port, 'r.json');
    const r = runFb(port, ['train', '--result', file, 'aa-busy2', 'bb-busy2'], { FINISH_LOCK_WAIT_SECONDS: '0' });
    assert.equal(r.status, 1);
    assert.match(r.out, /another batch integration is already running [^\n]*\n  批验现场同一时间只给一个批量整合用。[^\n]*finish <task-id>/);
    assert.doesNotMatch(r.out, /undefined/);
    assert.equal(portLines(port, 'gate-runs.txt'), 0, '没碰现场、没跑验证');
    assert.equal(exists(port, 'a.txt') || exists(port, 'b.txt'), false, '谁都没合入');
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, 999_999, '别人的现场锁没被误删');
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.merge-queue')), false);
  } finally {
    cleanupPort(port);
  }
});

test('合并队列避让列车名下的卡（最新裁决 merge_ready）：队列不抢，列车点名整合照常', () => {
  const port = makePort();
  try {
    submitCard(port, { id: 'aa-owned', hints: 'a.txt' });
    startAndCommit(port, 'aa-owned', 'a.txt'); // start 认领：卡 running/
    parkAsMergeReady(port, 'aa-owned');
    const dry = runFb(port, ['queue', '--dry-run']);
    assert.equal(dry.status, 0, dry.out);
    assert.match(dry.out, /跳过 aa-owned（feature）：等合并列车整合（merge_ready）/);
    const q = runFb(port, ['queue']);
    assert.equal(q.status, 0, q.out);
    assert.match(q.out, /没有可合并的任务/);
    assert.equal(gone(port, 'aa-owned'), false, '队列没动它');
    assert.equal(portLines(port, 'gate-runs.txt'), 0);
    const f = resultFile(port, 'r.json');
    const t = runFb(port, ['train', '--result', f, 'aa-owned']);
    assert.equal(t.status, 0, t.out);
    assert.equal(readResult(f).results[0].status, 'merged', '列车点名（onlyIds）不受避让影响');
  } finally {
    cleanupPort(port);
  }
});

test('列车结果的留人处置：冲突 / 整合验证失败 / 其余结果都通报 + 给出路，冲突补记 merge_conflict(stage=train)', async () => {
  const port = makePort();
  try {
    const lines = [];
    const log = (m) => lines.push(m);
    leaveTrainResultToHuman(port, { id: 't-conflict', status: 'conflict', files: ['a.ts'], behind_commits: 2 }, log, { why: '合并回炉 2/2 次已达上限' });
    leaveTrainResultToHuman(port, { id: 't-verify', status: 'verification_failed', failed_cmd: 'npm test' }, log);
    leaveTrainResultToHuman(port, { id: 't-gone', status: 'gone', reason: '分支已不在' }, log);
    leaveTrainResultToHuman(port, { id: 't-skip', status: 'skipped', reason: 'worktree 有未提交改动' }, log);
    await new Promise((r) => setTimeout(r, 50)); // settleNotify 尽力而为，不断言通报
    const out = lines.join('\n');
    assert.match(out, /⏸ 任务 t-conflict 合并冲突（1 个文件）：合并回炉 2\/2 次已达上限——卡留在 awaiting-human\/，人工处置\n  任务 "t-conflict" 的自动合并未执行[^\n]*两条出路/);
    assert.match(out, /⏸ 任务 t-verify 整合验证失败（npm test）——卡留在 awaiting-human\/，人工处置\n  [^\n]*两条出路/);
    assert.match(out, /⏸ 任务 t-gone 合并列车未能整合（gone：分支已不在）——worktree 已不在（多半已合并但卡未落位），核对后 node \.dockmaster\/scripts\/orchestrator\.mjs reconcile --fix-states/);
    assert.match(out, /⏸ 任务 t-skip 合并列车未能整合（skipped：worktree 有未提交改动）——卡留在 awaiting-human\/，人工处置/);
    const conflict = readEventsOf(port, 't-conflict').filter((e) => e.type === 'merge_conflict');
    assert.deepEqual(conflict.map((e) => [e.stage, e.files, e.behind_commits]), [['train', ['a.ts'], 2]]);
    for (const id of ['t-verify', 't-gone', 't-skip']) assert.equal(readEventsOf(port, id).some((e) => e.type === 'merge_conflict'), false, `${id} 不是冲突，不记 merge_conflict`);
  } finally {
    cleanupPort(port);
  }
});

test('外层超时预算罩得住整合的全部合法重试：逐张回退的每张都是完整的单卡整合（至多 4 轮、每轮含撞窗重跑）', () => {
  // 缺省旋钮（等锁 25min、每条验证命令 20min、等静默 10min）下单卡整合的合法最坏：4 轮 ×（2×10 + 2×20 + 25）min
  assert.equal(integrateWorstCaseMs({ testCmdCount: 1 }), 340 * 60_000);
  assert.equal(integrateWorstCaseMs({ testCmdCount: 2 }), 500 * 60_000, '两条验证命令：4 轮 ×（2×10 + 2×40 + 25）min');
  const worst = integrateWorstCaseMs({ testCmdCount: 2 });
  for (const n of [1, 2, 5]) {
    const budget = trainBudgetMs({ testCmd: ['a', 'b'] }, n);
    // 批验 1 轮 + 重新组批 INTEGRATE_CAS_ATTEMPTS 轮 + 逐张 n 轮（此前逐张每张只按 1 轮估，合法最坏会超预算被外层杀掉）
    assert.equal(budget, (INTEGRATE_CAS_ATTEMPTS + n) * worst + (INTEGRATE_CAS_ATTEMPTS + 1) * verifyCmdTimeoutMs() + 5 * 60_000);
  }
});

test('合并列车：--gate 报的 head 在事件账里没有对应门禁记录 → fast-path-only 下 deferred、不落钩；不带 fast-path-only 则回落全量验证', () => {
  // 2026-12-19 审查：--gate 与环境变量一样谁都能报一个 sha，免验证只认事件账里的记录
  const port = makePort();
  try {
    startAndCommit(port, 'cc-nogate', 'c.txt');
    const head = gitIn(path.join(port, '.dockmaster', 'worktrees', 'cc-nogate'), ['rev-parse', 'HEAD']);
    const f = resultFile(port, 'rn.json');
    const r = runFb(port, ['train', '--result', f, '--fast-path-only', '--gate', `cc-nogate=${head}`, 'cc-nogate']);
    assert.equal(r.status, 0, r.out);
    assert.equal(readResult(f).results[0].status, 'deferred', r.out);
    assert.equal(readResult(f).results[0].reason, 'no_gate_record');
    assert.equal(portLines(port, 'gate-runs.txt'), 0, 'deferred 不跑门禁');
    assert.equal(exists(port, 'c.txt'), false, '没有门禁记录不得落钩');

    const f2 = resultFile(port, 'r2.json');
    const r2 = runFb(port, ['train', '--result', f2, '--gate', `cc-nogate=${head}`, 'cc-nogate']);
    assert.equal(r2.status, 0, r2.out);
    assert.equal(readResult(f2).results[0].status, 'merged', '静默点回落全量验证后照常合并');
    assert.equal(portLines(port, 'gate-runs.txt'), 1, '回落全量验证恰好一次');
    assert.equal(exists(port, 'c.txt'), true);
  } finally {
    cleanupPort(port);
  }
});
