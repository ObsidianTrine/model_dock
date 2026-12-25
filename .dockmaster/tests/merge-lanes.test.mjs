// merge-lanes.test.mjs — 任务车道（kind）与合并队列 / 回合并的回归锚。
// 覆盖三层：
//   1. 纯函数（lanes.mjs / queue.validateCard / 摘要渲染）——秒级；
//   2. 真实 git 拓扑（临时港 + 整目录拷贝 scripts）：start 认 hotfix 车道 →
//      finish 合并并落"回合并欠条" → backport 拣选到生产分支；
//   3. 合并队列：两张卡一批、一次门禁、全部落位。
// 临时港形态对齐 drill.mjs（mkdtemp + git init + 最小 workflow.json），不碰真实队列。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { LANES, branchForLane, laneRank, normalizeLane, parseTaskBranch, requiresBackport } from '../scripts/orchestrator/lanes.mjs';
import { renderCardDigest, validateCard } from '../scripts/orchestrator/queue.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// ---------------------------------------------------------------------------
// 1. 纯函数
// ---------------------------------------------------------------------------

test('lanes：缺省/归一化/未知值', () => {
  assert.equal(normalizeLane(undefined), 'feature');
  assert.equal(normalizeLane('  HOTFIX '), 'hotfix');
  assert.deepEqual([...LANES], ['feature', 'hotfix', 'chore', 'spike']);
});

test('lanes：分支名构造与反解（只认四种车道前缀）', () => {
  assert.equal(branchForLane('hotfix', 'fix-x'), 'hotfix/fix-x');
  assert.equal(branchForLane('feature', 'fix-x'), 'feature/fix-x');
  // 未知车道回落缺省前缀（调用方应先 isKnownLane 校验；这里只保证不炸）
  assert.equal(branchForLane('weird', 'fix-x'), 'feature/fix-x');
  assert.deepEqual(parseTaskBranch('chore/polish-docs'), { kind: 'chore', taskId: 'polish-docs' });
  assert.deepEqual(parseTaskBranch('spike/try-flag'), { kind: 'spike', taskId: 'try-flag' });
  assert.equal(parseTaskBranch('main'), null);
  assert.equal(parseTaskBranch('release/1.2.0'), null);
  assert.equal(parseTaskBranch('feature/Bad-Id'), null, '大写 task-id 不是任务分支');
  assert.equal(parseTaskBranch('feature/a/b'), null, '多级路径不是任务分支');
});

test('lanes：合并顺序 hotfix > feature > chore > spike', () => {
  assert.ok(laneRank('hotfix') < laneRank('feature'));
  assert.ok(laneRank('feature') < laneRank('chore'));
  assert.ok(laneRank('chore') < laneRank('spike'));
  assert.equal(requiresBackport('hotfix'), true);
  assert.equal(requiresBackport('feature'), false);
});

test('validateCard：kind 缺省 feature、已知值通过、未知值显式拒绝', () => {
  const base = { id: 'lane-x', type: 'docs', files_hint: ['docs/**'], workflows: ['feature-branch'] };
  assert.equal(validateCard({ ...base }).kind, 'feature');
  assert.equal(validateCard({ ...base, kind: 'hotfix' }).kind, 'hotfix');
  assert.equal(validateCard({ ...base, kind: ' CHORE ' }).kind, 'chore');
  assert.throws(() => validateCard({ ...base, kind: 'hotfixes' }), /kind/);
  assert.throws(() => validateCard({ ...base, kind: 5 }), /kind/);
});

test('renderCardDigest：非 feature 车道显示车道，hotfix 标注回合并义务', () => {
  const hot = renderCardDigest({ id: 'x', type: 'bugfix', kind: 'hotfix' }, { acceptance: '- a' });
  assert.match(hot, /车道：hotfix（合并后必须 backport 到生产分支）/);
  const plain = renderCardDigest({ id: 'x', type: 'docs' }, { acceptance: '- a' });
  assert.doesNotMatch(plain, /车道：/);
});

// ---------------------------------------------------------------------------
// 2/3. 真实 git 拓扑
// ---------------------------------------------------------------------------

function gitIn(dir, args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makePort() {
  const port = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-port-'));
  gitIn(port, ['init']);
  gitIn(port, ['symbolic-ref', 'HEAD', 'refs/heads/develop']);
  gitIn(port, ['config', 'user.email', 'lane@local']);
  gitIn(port, ['config', 'user.name', 'lane-test']);
  fs.mkdirSync(path.join(port, '.dockmaster'), { recursive: true });
  fs.cpSync(path.join(REPO, '.dockmaster', 'scripts'), path.join(port, '.dockmaster', 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(port, '.dockmaster', 'workflow.json'),
    JSON.stringify({ baseBranch: 'develop', productionBranch: 'main', testCmd: 'node -e "process.exit(0)"' }),
  );
  fs.writeFileSync(path.join(port, '.gitignore'), '.dockmaster/worktrees/\n.dockmaster/state/\n');
  fs.writeFileSync(path.join(port, 'README.md'), '# lane port\n');
  gitIn(port, ['add', '-A']);
  gitIn(port, ['commit', '-m', 'init']);
  return port;
}

/** 写一张最小任务卡到 pending/（start 只 parse 不 validate，够用）。 */
function writeCard(port, id, kind) {
  const dir = path.join(port, '.dockmaster', 'state', 'queue', 'pending');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${id}.md`),
    `---\nid: ${id}\ntype: docs\ncreated_by: human\nkind: ${kind}\nfiled: test\n---\n\n# 目标\n车道回归测试 ${id}\n`,
  );
}

function runFb(port, args) {
  const r = spawnSync(process.execPath, [path.join(port, '.dockmaster', 'scripts', 'feature-branch.mjs'), ...args], {
    cwd: port,
    encoding: 'utf8',
    env: { ...process.env, FINISH_LOCK_WAIT_SECONDS: '10' },
  });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

/** 在 worktree 内提交一个唯一文件（模拟任务产出）。 */
function commitInWorktree(port, id, fileName) {
  const wt = path.join(port, '.dockmaster', 'worktrees', id);
  fs.writeFileSync(path.join(wt, fileName), `content of ${id}\n`);
  // 只提交产出文件：NOTES.md 保持未跟踪（真实 worker 常 git add -A，那会多出
  // 一条 NOTES 移除提交；这里刻意走干净路径，让回合并欠条的提交数可断言）
  gitIn(wt, ['add', fileName]);
  gitIn(wt, ['commit', '-m', `feat: ${id}`]);
  return wt;
}

function cleanupPort(port) {
  try { fs.rmSync(port, { recursive: true, force: true }); } catch { /* Windows 偶发占用：临时目录由系统回收 */ }
}

test('hotfix 车道：start 建 hotfix/ 分支，finish 落回合并欠条，backport 拣选到生产分支', () => {
  const port = makePort();
  try {
    const id = 'fix-live-bug';
    writeCard(port, id, 'hotfix');
    const baseSha = gitIn(port, ['rev-parse', 'develop']);

    const start = runFb(port, ['start', id]);
    assert.equal(start.status, 0, start.out);
    assert.match(start.out, /lane:\s+hotfix/);
    assert.equal(gitIn(port, ['branch', '--list', `hotfix/${id}`]).trim() !== '', true);

    const wt = commitInWorktree(port, id, 'fix.txt');
    assert.match(fs.readFileSync(path.join(wt, 'NOTES.md'), 'utf8'), /\*\*车道\*\*: hotfix/);

    const finish = runFb(port, ['finish', id]);
    assert.equal(finish.status, 0, finish.out);
    assert.match(finish.out, /回合并欠条已落/);
    assert.equal(gitIn(port, ['branch', '--list', `hotfix/${id}`]).trim(), '', '合并后分支应被删除');
    assert.equal(fs.existsSync(wt), false, '合并后 worktree 应被清理');

    const obFile = path.join(port, '.dockmaster', 'state', 'backports', `${id}.json`);
    assert.equal(fs.existsSync(obFile), true, 'hotfix finish 必须落回合并欠条');
    const ob = JSON.parse(fs.readFileSync(obFile, 'utf8'));
    assert.equal(ob.status, 'pending');
    assert.equal(ob.production, 'main');
    assert.equal(ob.commits.length, 1, '欠条记录本批提交清单');

    // 生产分支停在修复之前的提交上（尚未拣选）
    gitIn(port, ['branch', 'main', baseSha]);
    assert.throws(() => gitIn(port, ['show', `main:fix.txt`]), /fatal|unknown revision|exists on disk/i);

    const bp = runFb(port, ['backport', id]);
    assert.equal(bp.status, 0, bp.out);
    assert.equal(gitIn(port, ['show', 'main:fix.txt']).trim(), `content of ${id}`.trim());
    assert.equal(gitIn(port, ['rev-parse', '--abbrev-ref', 'HEAD']), 'develop', 'backport 后应切回原分支');

    const done = JSON.parse(fs.readFileSync(obFile, 'utf8'));
    assert.equal(done.status, 'done');
    assert.equal(typeof done.production_head, 'string');

    // 幂等重跑：已 done 的欠条不再动作
    const again = runFb(port, ['backport', id]);
    assert.equal(again.status, 0, again.out);
    assert.match(again.out, /已回合并/);
  } finally {
    cleanupPort(port);
  }
});

test('合并队列：两张卡一批、一次门禁、全部落位', () => {
  const port = makePort();
  try {
    const a = 'chore-a';
    const b = 'feat-b';
    writeCard(port, a, 'chore');
    writeCard(port, b, 'feature');
    assert.equal(runFb(port, ['start', a]).status, 0);
    assert.equal(runFb(port, ['start', b]).status, 0);
    commitInWorktree(port, a, 'a.txt');
    commitInWorktree(port, b, 'b.txt');

    const dry = runFb(port, ['queue', '--dry-run']);
    assert.equal(dry.status, 0, dry.out);
    assert.match(dry.out, /2 个候选/);

    const q = runFb(port, ['queue']);
    assert.equal(q.status, 0, q.out);
    assert.match(q.out, /合并 2 个/);

    assert.equal(fs.existsSync(path.join(port, 'a.txt')), true);
    assert.equal(fs.existsSync(path.join(port, 'b.txt')), true);
    assert.equal(gitIn(port, ['branch', '--list', `chore/${a}`]).trim(), '');
    assert.equal(gitIn(port, ['branch', '--list', `feature/${b}`]).trim(), '');

    for (const id of [a, b]) {
      const events = fs.readFileSync(path.join(port, '.dockmaster', 'state', 'logs', id, 'events.jsonl'), 'utf8');
      assert.match(events, /merge_queue_merged/, `${id} 应留 merge_queue_merged 事件`);
      assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', id)), false);
    }
    // 队列临时集成分支/工作树不残留
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', '.merge-queue')), false);
  } finally {
    cleanupPort(port);
  }
});

test('backport 拒绝面：无欠条 / 生产分支与基准分支相同', () => {
  const port = makePort();
  try {
    const missing = runFb(port, ['backport', 'no-such-task']);
    assert.notEqual(missing.status, 0);
    assert.match(missing.out, /回合并欠条/);

    // 构造一张欠条，但把 productionBranch 指成与 baseBranch 相同
    const id = 'same-branch';
    const dir = path.join(port, '.dockmaster', 'state', 'backports');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ task: id, base: 'develop', production: 'develop', commits: ['deadbeef'], status: 'pending' }));
    const same = runFb(port, ['backport', id]);
    assert.notEqual(same.status, 0);
    assert.match(same.out, /不需要 backport/);
  } finally {
    cleanupPort(port);
  }
});
