// integration.test.mjs — 整合核心（feature-branch finish 的三段式：锁外同步 → 锁外验证 →
// 锁内复查基准 tip 后落钩）的回归锚。真实 git 拓扑（临时港 + 整目录拷贝 scripts），不碰真实队列。
// 2026-12-12 整合重构补齐：此前 finish 的合并主路径零单测（TODOList T-4）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

import {
  makePort,
  gitIn,
  gitOk,
  runFb,
  startAndCommit,
  commitOnBase,
  commitFileOnBase,
  cleanupPort,
  portLines,
  portFlag,
  readEventsOf,
} from './helpers/port.mjs';

const worktreeOf = (port, id) => path.join(port, '.dockmaster', 'worktrees', id);
const conflictRecordOf = (port, id) => path.join(port, '.dockmaster', 'state', 'merge-conflicts', `${id}.json`);

/** 在临时港的事件账里落一条「npm_test 门禁通过」记录——编排器跑完门禁后的落盘动作。 */
const recordGate = (port, id, head) => {
  const dir = path.join(port, '.dockmaster', 'state', 'logs', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'gate_result', gate: 'npm_test', result: 'pass', head, ts: new Date().toISOString() })}\n`);
};

test('finish：基准未前进时锁外验证后落钩，验证期间不持整合锁', () => {
  const port = makePort();
  try {
    const wt = startAndCommit(port, 'task-fresh', 'a.txt');
    const r = runFb(port, ['finish', 'task-fresh']);
    assert.equal(r.status, 0, r.out);
    assert.equal(portLines(port, 'gate-runs.txt'), 1, '验证恰好跑一次');
    assert.equal(portLines(port, 'gate-lock-violations.txt'), 0, '验证窗口内不得持有 .finish.lock');
    assert.equal(fs.existsSync(path.join(port, 'a.txt')), true, '产出已落 develop');
    assert.equal(fs.existsSync(wt), false, 'worktree 已清理');
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.finish.lock')), false, '锁已释放');
    const ev = readEventsOf(port, 'task-fresh').find((e) => e.type === 'integration_verify');
    assert.equal(ev?.mode, 'full');
    assert.equal(ev?.attempts, 1);
    assert.equal(typeof ev?.lock_wait_ms, 'number');
  } finally {
    cleanupPort(port);
  }
});

test('finish：宿主只有 main 且未配置 baseBranch——自动创建集成分支 develop，产出落 develop', () => {
  const port = makePort({ initialBranch: 'main', workflow: { baseBranch: undefined } });
  try {
    const wt = startAndCommit(port, 'task-main-only', 'a.txt');
    assert.equal(gitOk(port, ['rev-parse', '--verify', '--quiet', 'refs/heads/develop']), true, 'develop 应被自动创建');
    assert.equal(gitIn(port, ['rev-parse', 'develop']), gitIn(port, ['rev-parse', 'main']), 'develop 应自 main 创建（同 tip）');
    assert.equal(gitIn(port, ['rev-parse', '--abbrev-ref', 'HEAD']), 'develop', '主检出应切到 develop（finish 的就位校验要求）');
    const r = runFb(port, ['finish', 'task-main-only']);
    assert.equal(r.status, 0, r.out);
    assert.equal(fs.existsSync(path.join(port, 'a.txt')), true, '产出已落 develop');
    assert.equal(gitIn(port, ['rev-parse', '--abbrev-ref', 'HEAD']), 'develop', 'finish 后主检出仍在 develop');
    assert.equal(fs.existsSync(wt), false, 'worktree 已清理');
  } finally {
    cleanupPort(port);
  }
});

test('finish：宿主只有 master（productionBranch=master）——develop 自 master 创建', () => {
  const port = makePort({ initialBranch: 'master', workflow: { baseBranch: undefined, productionBranch: 'master' } });
  try {
    startAndCommit(port, 'task-master-only', 'm.txt');
    assert.equal(gitOk(port, ['rev-parse', '--verify', '--quiet', 'refs/heads/develop']), true, 'develop 应被自动创建');
    assert.equal(gitIn(port, ['rev-parse', 'develop']), gitIn(port, ['rev-parse', 'master']), '生产分支叫 master 时 develop 同样自它创建');
  } finally {
    cleanupPort(port);
  }
});

test('start：显式配置 baseBranch 时尊重配置，不自动创建 develop', () => {
  const port = makePort({ initialBranch: 'main', workflow: { baseBranch: 'main' } });
  try {
    const wt = startAndCommit(port, 'task-cfg-main', 'b.txt');
    assert.equal(gitOk(port, ['rev-parse', '--verify', '--quiet', 'refs/heads/develop']), false, '显式配置优先，develop 不应被代建');
    const r = runFb(port, ['finish', 'task-cfg-main']);
    assert.equal(r.status, 0, r.out);
    assert.equal(fs.existsSync(path.join(port, 'b.txt')), true, '产出落显式基准 main');
  } finally {
    cleanupPort(port);
  }
});

test('finish：基准已前进时先 rebase 再验证，合入的是针对新基准验证过的树', () => {
  const port = makePort();
  try {
    const wt = startAndCommit(port, 'task-behind', 'b.txt');
    commitOnBase(port, 'up.txt', 'upstream\n');
    const upstream = gitIn(port, ['rev-parse', 'develop']);
    const r = runFb(port, ['finish', 'task-behind']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /Rebasing feature\/task-behind onto develop \(1 new commit/);
    assert.equal(portLines(port, 'gate-runs.txt'), 1, '落后时也只跑一次全量验证');
    assert.equal(portLines(port, 'gate-lock-violations.txt'), 0);
    for (const f of ['up.txt', 'b.txt']) assert.equal(fs.existsSync(path.join(port, f)), true, `${f} 已落 develop`);
    // 合并提交的第一父 = 推进后的基准 tip，第二父 = rebase 后的任务分支（基于该 tip）
    const [p1, p2] = gitIn(port, ['log', '-1', '--format=%P', 'develop']).split(' ');
    assert.equal(p1, upstream);
    assert.equal(gitIn(port, ['rev-parse', `${p2}^`]), upstream, '任务分支已 rebase 到新基准 tip 之上');
    assert.equal(gitIn(port, ['branch', '--list', 'feature/task-behind']), '', '分支已删除');
    assert.equal(fs.existsSync(wt), false);
    assert.equal(readEventsOf(port, 'task-behind').find((e) => e.type === 'integration_verify')?.behind_commits, 1);
  } finally {
    cleanupPort(port);
  }
});

test('finish 门禁快捷路径：事件账有对应门禁记录、基准未前进且 HEAD 与门禁一致才免验证；任一不成立即回落全量', () => {
  const port = makePort();
  try {
    startAndCommit(port, 'task-fast', 'c.txt');
    const head = gitIn(worktreeOf(port, 'task-fast'), ['rev-parse', 'HEAD']);
    recordGate(port, 'task-fast', head);
    const fast = runFb(port, ['finish', 'task-fast', '--skip-test'], { ORCHESTRATOR_GATE_HEAD: head });
    assert.equal(fast.status, 0, fast.out);
    assert.match(fast.out, /Gate already verified this exact tree/);
    assert.equal(portLines(port, 'gate-runs.txt'), 0, '快捷路径不重跑门禁');
    assert.equal(readEventsOf(port, 'task-fast').find((e) => e.type === 'integration_verify')?.mode, 'fastpath');

    startAndCommit(port, 'task-stale', 'd.txt');
    commitOnBase(port, 'up2.txt', 'upstream 2\n');
    const staleHead = gitIn(worktreeOf(port, 'task-stale'), ['rev-parse', 'HEAD']);
    recordGate(port, 'task-stale', staleHead);
    const stale = runFb(port, ['finish', 'task-stale', '--skip-test'], { ORCHESTRATOR_GATE_HEAD: staleHead });
    assert.equal(stale.status, 0, stale.out);
    assert.match(stale.out, /--skip-test declined \(develop advanced by 1 commit/);
    assert.equal(portLines(port, 'gate-runs.txt'), 1, '门禁结论失效后回落全量');
    const ev = readEventsOf(port, 'task-stale').find((e) => e.type === 'integration_verify');
    assert.equal(ev?.mode, 'full');
    assert.equal(ev?.reason, 'base_advanced');

    // 2026-12-19 审查回归：ORCHESTRATOR_GATE_HEAD 是环境变量，谁都能报一个 sha——事件账里没有
    // 对应的门禁记录时不得免验证（此前只信环境变量，agent 自设即走快捷路径）。
    startAndCommit(port, 'task-envonly', 'e.txt');
    const envOnlyHead = gitIn(worktreeOf(port, 'task-envonly'), ['rev-parse', 'HEAD']);
    const envOnly = runFb(port, ['finish', 'task-envonly', '--skip-test'], { ORCHESTRATOR_GATE_HEAD: envOnlyHead });
    assert.equal(envOnly.status, 0, envOnly.out);
    assert.match(envOnly.out, /--skip-test declined \(no passing npm_test gate_result/);
    assert.equal(portLines(port, 'gate-runs.txt'), 2, '只有环境变量、账上没有记录：照常全量验证');
    const envEv = readEventsOf(port, 'task-envonly').find((e) => e.type === 'integration_verify');
    assert.equal(envEv?.mode, 'full');
    assert.equal(envEv?.reason, 'no_gate_record');
  } finally {
    cleanupPort(port);
  }
});

test('finish 基准 tip 复查：验证期间基准被推进则结论作废，重新同步验证后再落钩', () => {
  const port = makePort();
  try {
    startAndCommit(port, 'task-cas', 'e.txt');
    portFlag(port, 'gate-advance.flag', true); // 第一次验证期间：门禁桩在主检出提交一笔
    const r = runFb(port, ['finish', 'task-cas']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /在验证期间被推进（第 1 次复查失效）——验证结论作废/);
    assert.equal(portLines(port, 'gate-runs.txt'), 2, '作废的那次不算数，针对新基准重新验证');
    for (const f of ['upstream.txt', 'e.txt']) assert.equal(fs.existsSync(path.join(port, f)), true, `${f} 已落 develop`);
    const upstreamTip = gitIn(port, ['log', '--format=%H', '--grep=^upstream change', '-1']);
    const p1 = gitIn(port, ['log', '-1', '--format=%P', 'develop']).split(' ')[0];
    assert.equal(p1, upstreamTip, '合并提交落在推进后的基准 tip 之上（合入的树就是第二次验证的那棵）');
  } finally {
    cleanupPort(port);
  }
});

test('finish rebase 冲突：退出码 3 + 冲突清单落盘；人工路径保留现场，--abort-on-conflict 还原分支', () => {
  const port = makePort({ files: { 'shared.txt': 'line\n' } });
  try {
    // 两张卡都从旧基准开工，之后基准才改了同一个文件
    const wtA = startAndCommit(port, 'task-conf-manual', 'shared.txt', 'task A version\n');
    startAndCommit(port, 'task-conf-abort', 'shared.txt', 'task B version\n');
    commitOnBase(port, 'shared.txt', 'base version\n');
    // 人工路径：rebase 现场原样保留
    const manual = runFb(port, ['finish', 'task-conf-manual']);
    assert.equal(manual.status, 3, manual.out);
    assert.match(manual.out, /has conflicts \(1 file\(s\)\):\n  - shared\.txt/);
    const record = JSON.parse(fs.readFileSync(conflictRecordOf(port, 'task-conf-manual'), 'utf8'));
    assert.deepEqual(record.files, ['shared.txt']);
    assert.equal(record.stage, 'finish');
    assert.equal(gitOk(wtA, ['rev-parse', '--verify', '-q', 'REBASE_HEAD']), true, '人工路径：rebase 现场保留供续解');
    assert.equal(gitOk(port, ['merge-base', '--is-ancestor', 'feature/task-conf-manual', 'develop']), false, '未合并');
    assert.equal(readEventsOf(port, 'task-conf-manual').filter((e) => e.type === 'merge_conflict').length, 1);

    // 编排器路径：分支还原到 rebase 前
    const wtB = worktreeOf(port, 'task-conf-abort');
    const before = gitIn(wtB, ['rev-parse', 'HEAD']);
    const aborted = runFb(port, ['finish', 'task-conf-abort', '--abort-on-conflict', '--capture-output']);
    assert.equal(aborted.status, 3, aborted.out);
    assert.equal(gitIn(wtB, ['rev-parse', 'HEAD']), before, '分支还原到 rebase 前');
    assert.equal(gitOk(wtB, ['rev-parse', '--verify', '-q', 'REBASE_HEAD']), false, '不在 rebase 态');
    assert.equal(gitIn(wtB, ['status', '--porcelain']), '', 'worktree 干净');
    assert.match(aborted.out, /分支已还原到 rebase 前/);
  } finally {
    cleanupPort(port);
  }
});

test('finish + rerere：人工解决过一次的冲突再次出现时自动套用解法并续跑', () => {
  const port = makePort({ files: { 'shared.txt': 'line\n' } });
  try {
    const wt = startAndCommit(port, 'task-rerere', 'shared.txt', 'task version\n');
    const taskTip = gitIn(wt, ['rev-parse', 'HEAD']);
    commitOnBase(port, 'shared.txt', 'base version\n');
    const first = runFb(port, ['finish', 'task-rerere']);
    assert.equal(first.status, 3, first.out);

    // 在 rebase 现场解决冲突并续跑：rerere 记录解法
    fs.writeFileSync(path.join(wt, 'shared.txt'), 'resolved by hand\n');
    gitIn(wt, ['add', 'shared.txt']);
    gitIn(wt, ['-c', 'core.editor=true', 'rebase', '--continue']);
    assert.equal(fs.existsSync(path.join(port, '.git', 'rr-cache')), true, 'rerere 已记录解法');

    // 把分支退回 rebase 前，重现同一处冲突：这次 finish 应自动续跑
    gitIn(wt, ['reset', '--hard', taskTip]);
    const second = runFb(port, ['finish', 'task-rerere']);
    assert.equal(second.status, 0, second.out);
    assert.match(second.out, /rerere 已按既往解法自动解决 1 个冲突文件/);
    assert.equal(fs.readFileSync(path.join(port, 'shared.txt'), 'utf8'), 'resolved by hand\n');
    assert.equal(portLines(port, 'gate-runs.txt'), 1, '冲突本身不进验证；自动续跑后只验证一次');
  } finally {
    cleanupPort(port);
  }
});

test('finish 整合验证失败：退出码 4（与一般失败区分），失败输出尾部随 stderr 返回，分支与 worktree 保留', () => {
  const port = makePort();
  try {
    const wt = startAndCommit(port, 'task-red', 'r.txt');
    portFlag(port, 'gate-fail.flag', true);
    const r = runFb(port, ['finish', 'task-red']);
    assert.equal(r.status, 4, r.out);
    assert.match(r.out, /verification failed on feature\/task-red \("node \.\.\/\.\.\/\.\.\/gate\.cjs"\)/);
    assert.equal(fs.existsSync(wt), true, 'worktree 保留，回 worktree修复后重跑');
    assert.equal(fs.existsSync(path.join(port, 'r.txt')), false, '红的没合入');
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.finish.lock')), false, '锁已释放');
    assert.equal(readEventsOf(port, 'task-red').some((e) => e.type === 'integration_verify'), false, '失败不计入整合验证度量');
  } finally {
    cleanupPort(port);
  }
});

test('finish 零提交：显式失败并保留 worktree（不把假合并伪装成成功）', () => {
  const port = makePort();
  try {
    const r0 = runFb(port, ['start', 'task-empty']);
    assert.equal(r0.status, 0, r0.out);
    const r = runFb(port, ['finish', 'task-empty']);
    assert.equal(r.status, 1);
    assert.match(r.out, /has no commits relative to develop/);
    assert.equal(fs.existsSync(worktreeOf(port, 'task-empty')), true, 'worktree 保留供核对');
    assert.equal(gitIn(port, ['branch', '--list', 'feature/task-empty']) !== '', true, '分支保留');
  } finally {
    cleanupPort(port);
  }
});

test('finish 并发：两张卡同时 finish 都能合入，验证期间谁都不持锁', async () => {
  const port = makePort();
  try {
    startAndCommit(port, 'task-p1', 'p1.txt');
    startAndCommit(port, 'task-p2', 'p2.txt');
    portFlag(port, 'gate-slow.flag', true); // 两边验证窗口重叠：后到者复查到基准已推进，重新验证后落钩
    const script = path.join(port, '.dockmaster', 'scripts', 'feature-branch.mjs');
    const env = { ...process.env, FINISH_LOCK_WAIT_SECONDS: '30', FINISH_COLLISION_POLL_MS: '100' };
    const results = await Promise.all(
      ['task-p1', 'task-p2'].map(
        (id) =>
          new Promise((resolve) => {
            const proc = spawn(process.execPath, [script, 'finish', id], { cwd: port, env });
            let out = '';
            proc.stdout.on('data', (d) => { out += d; });
            proc.stderr.on('data', (d) => { out += d; });
            proc.on('close', (status) => resolve({ id, status, out }));
          }),
      ),
    );
    for (const r of results) assert.equal(r.status, 0, `${r.id}:\n${r.out}`);
    for (const f of ['p1.txt', 'p2.txt']) assert.equal(fs.existsSync(path.join(port, f)), true, `${f} 已落 develop`);
    assert.equal(portLines(port, 'gate-lock-violations.txt'), 0, '验证窗口内不得持有 .finish.lock');
    assert.ok(portLines(port, 'gate-runs.txt') >= 2, `至少各验证一次（实际 ${portLines(port, 'gate-runs.txt')} 次）`);
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.finish.lock')), false, '两个进程都释放了锁');
  } finally {
    cleanupPort(port);
  }
});

test('复查连续失效 → 回落锁内全量：持锁同步、验证、落钩一轮走完（持锁期间基准不会被别人推进，必然收敛）', () => {
  const port = makePort();
  try {
    startAndCommit(port, 'task-cas', 'a.txt');
    fs.writeFileSync(path.join(port, 'gate-advance-left.txt'), '3'); // 锁外每一轮验证期间基准都被推进
    portFlag(port, 'gate-allow-lock.flag', true); // 锁内全量本就持锁验证
    const r = runFb(port, ['finish', 'task-cas']);
    assert.equal(r.status, 0, r.out);
    assert.equal(fs.existsSync(path.join(port, 'a.txt')), true);
    assert.match(r.out, /在验证期间被推进（第 3 次复查失效）/);
    const verify = readEventsOf(port, 'task-cas').filter((e) => e.type === 'integration_verify');
    assert.equal(verify.length, 1);
    assert.equal(verify[0].attempts, 4, '锁外 3 轮复查失效 + 锁内 1 轮');
    assert.equal(verify[0].mode, 'full');
    assert.equal(portLines(port, 'gate-runs.txt'), 4);
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.finish.lock')), false, '锁已放');
  } finally {
    cleanupPort(port);
  }
});

test('start 为仓库打开 rerere 与 zdiff3 冲突风格；任何作用域已显式设置的不覆盖', () => {
  const port = makePort();
  try {
    assert.equal(runFb(port, ['start', 'task-cfg']).status, 0);
    assert.equal(gitIn(port, ['config', '--get', 'rerere.enabled']), 'true', '同一处冲突再次出现时按既往解法自动续跑');
    const minor = Number(/^git version \d+\.(\d+)/.exec(gitIn(port, ['--version']))[1]);
    assert.equal(gitIn(port, ['config', '--get', 'merge.conflictstyle']), minor >= 35 ? 'zdiff3' : '', minor >= 35 ? '' : 'Git < 2.35 没有 zdiff3：不设置');
    // 已显式设置（这里是本地作用域；全局 / 系统作用域同理由 --get 读到）→ 不覆盖
    gitIn(port, ['config', 'rerere.enabled', 'false']);
    assert.equal(runFb(port, ['start', 'task-cfg2']).status, 0);
    assert.equal(gitIn(port, ['config', '--get', 'rerere.enabled']), 'false');
  } finally {
    cleanupPort(port);
  }
});

test('rebase 因非冲突原因停下（提交类 hook 失败）→ 不误报冲突、不当 rerere 已解：现场保留、退出码 1', () => {
  const port = makePort();
  try {
    const wt = startAndCommit(port, 'task-hook', 'a.txt');
    const head = gitIn(wt, ['rev-parse', 'HEAD']);
    commitFileOnBase(port, 'up.txt', 'u\n'); // 基准前进（与本卡不冲突）
    // 重放提交时提交类 hook 失败：没有未合并文件，却也不是 rerere 能续的场景
    const hooks = path.join(port, '.git', 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    for (const hook of ['pre-commit', 'pre-applypatch']) { // merge 后端走 git commit、apply 后端走 git am，各认各的 hook
      fs.writeFileSync(path.join(hooks, hook), '#!/bin/sh\necho "hook rejected" >&2\nexit 1\n');
      fs.chmodSync(path.join(hooks, hook), 0o755);
    }
    const r = runFb(port, ['finish', 'task-hook', '--abort-on-conflict']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /stopped for a non-conflict reason/);
    assert.doesNotMatch(r.out, /has conflicts|rerere 已按既往解法/);
    assert.equal(fs.existsSync(conflictRecordOf(port, 'task-hook')), false, '不是冲突：不落冲突清单');
    const types = readEventsOf(port, 'task-hook').map((e) => e.type);
    assert.equal(types.includes('merge_conflict'), false);
    assert.equal(types.includes('integration_verify'), false, '没走到验证');
    assert.match(gitIn(wt, ['status']), /rebase in progress/, '现场保留供人查看（hook 输出还在终端）');
    gitIn(wt, ['rebase', '--abort']);
    assert.equal(gitIn(wt, ['rev-parse', 'HEAD']), head, '还原后分支回到 rebase 前');
  } finally {
    cleanupPort(port);
  }
});
