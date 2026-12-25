#!/usr/bin/env node
// feature-branch.mjs — per-task git worktree workflow for parallel AI agents.
//
// Usage:
//   node .dockmaster/scripts/feature-branch.mjs start <task-id>            create worktree + feature/<task-id> branch off the configured
//                                                                      base branch (workflow.json baseBranch; default develop,
//                                                                      auto-created from main/master when missing),
//                                                                      then run setupCmd from workflow.json inside it (deps install etc.)
//   node .dockmaster/scripts/feature-branch.mjs finish <task-id> [--skip-test] [--message "msg"]
//                                                              [--abort-on-conflict] [--capture-output]
//                                                              rebase onto the configured base branch, run tests (lock-free),
//                                                              then merge --no-ff + cleanup under the lock, cleanup
//   node .dockmaster/scripts/feature-branch.mjs list                       list active task worktrees
//
// Worktrees live under .dockmaster/worktrees/<task-id> (gitignored). Each agent
// edits only inside its own worktree, so parallel agents never clobber each
// other's files. Integration happens on the shared primary checkout, so the
// landing step serializes on a lock file (.finish.lock): a later finish
// bounded-waits for a live holder (FINISH_LOCK_WAIT_SECONDS, default 1500s;
// 0 = legacy fail-fast) instead of colliding on git's index.lock. Stale locks
// (holder dead) are taken over automatically.
//
// 整合三段式（2026-12-12 整合重构；finish / queue / train 共用，见 integrateTask）：
//   ① 锁外同步——rebase 到当前基准 tip（冲突走下方「结构化出口」）；
//   ② 锁外验证——testCmd 在 worktree 内跑（各卡各在自己的 worktree，互不干扰）；
//   ③ 锁内落钩——复查基准 tip 未变才 merge --no-ff + 清理（秒级）。
// ②之后 ③之前基准被别的 finish 推进 = 验证结论作废（合入的必须是针对确切基准 tip
// 验证过的那棵树）→ 放锁回到 ①；连续失效回落锁内全量保证收敛。锁不再被一轮门禁
// 长占（宿主仓 5–9 分钟），并发 finish 从「排队等一整轮门禁」变成「并行验证、秒级落钩」。
//
// 冲突的结构化出口：rebase 冲突时 finish 以退出码 3 退出，并把冲突文件清单落到
// .dockmaster/state/merge-conflicts/<task-id>.json——编排器据此把卡打回 worker 解决
// （有界重试），人工路径照旧在 worktree 内解决后重跑。--abort-on-conflict 还原分支
// （编排器路径：冲突由 worker 在自己的会话里 rebase 解决）；不带该标志时 rebase 现场
// 原样保留，供人在 worktree 内续解。
//
// approve（orchestrator）路径的门禁快捷方式：finish 接收 --skip-test +
// ORCHESTRATOR_GATE_HEAD 时，仅当「基准分支未前进 且 worktree HEAD 与 gate 记录
// 一致」才真的跳过全量测试，否则打印原因回落全量——gate 验证过哪棵树，合并的
// 就是哪棵树；人工 --skip-test（纯文档改动）不带该环境变量，语义不变。
//
// 任务卡认领（claim-before-execute）：队列里存在同 id 任务卡时，start 即把卡迁出
// pending/（抢任务锁 + running/ + 事件留痕），finish 成功后落 merged/——人工 agent
// 与 orchestrator 闭环共享卡状态，双 agent 撞同一张卡从机制上收口。编排器自身拉起
// 的 start/finish（ensureWorktree / doApprove）分别带 ORCHESTRATOR_CLOSURE /
// ORCHESTRATOR_GATE_HEAD 标记，认领与落卡整体跳过，卡的归属权留在闭环状态机。
//
// finish × 编排器撞窗防护（AGENTS_ALLOW_COLLISION_WINDOW=1 全局豁免）：编排器在
// 套件窗口内做卡片流转/worktree 清理会撞 host-guard 哨兵（fail-closed 必红）。finish
// 门禁开跑前预检活跃任务锁（快失败）；门禁红时若 host-guard 落了撞窗签名 marker
// （worktree 编排器运行态目录的 .orch-collision.flag），等编排器静默后自动重跑门禁一次。

import { execFileSync, spawnSync } from 'node:child_process';

// Plain-LF newline for console output (messages are printed as-is on every platform).
const CRLF_N = '\n';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 任务卡认领（claim-before-execute）：start 即把队列里同 id 的卡迁出 pending/，
// 人工指派的 agent 与 orchestrator 闭环共享同一份卡状态（双 agent 撞同一张卡的
// 机制性收口）。三个子模块均为纯定义无顶层副作用；项目没跑 orchestrator 时
// queueRoot 目录不存在，认领逻辑整体跳过（可移植性不破）。
import { appendEvent, logDir, readEvents } from './orchestrator/events.mjs';
import { ensureQueue, findCard, mergeReadyDecision, moveCard, parseCard, queueRoot } from './orchestrator/queue.mjs';
// 退出码 / 复查次数与编排器侧（gate.mjs / merge-train.mjs）共用一份——那边不能 import 这边，见模块头
import { EXIT_CONFLICT, EXIT_VERIFY_FAILED, INTEGRATE_CAS_ATTEMPTS, QUIET_WAIT_MAX_MS, lockWaitCapMs, verifyCmdTimeoutMs } from './orchestrator/integration.mjs';
import { acquireTaskLock, readTaskLock, releaseTaskLock, taskLockLooksLive } from './orchestrator/task-lock.mjs';
import { readLockJson, writeLockAtomic, sleepSyncMs } from './orchestrator/lockio.mjs';
import { continueRerereRebase, mergeCommitOfBranch, rebaseInProgress, rerereResolvedAll, unmergedFiles } from './orchestrator/rebase.mjs';
import { runCmd } from './orchestrator/gates.mjs';
import { stateRoot, statePath, externalContractPath } from './orchestrator/paths.mjs';
import {
  DEFAULT_LANE,
  LANES,
  branchForLane,
  laneRank,
  normalizeLane,
  parseTaskBranch,
  requiresBackport,
} from './orchestrator/lanes.mjs';
// 配置唯一事实来源（2026-12-07 架构审查：删除本文件自带的第二套 loader）
import { loadWorkflowConfig as loadSharedWorkflowConfig } from './workflow-config.mjs';
// 集成分支不变量（develop 缺失自动创建）：基准分支解析与守卫共用一份口径
import { ensureDevelopBranch, INTEGRATION_BRANCH } from './lib/branches.mjs';

// Repo root: ask git for the COMMON .git dir first — `git rev-parse --git-common-dir`
// points at the main repo's .git even when this script is invoked from inside a linked
// worktree (where a naive ".git exists here?" walk-up would wrongly stop at the
// worktree's own .git file and nest worktree paths inside it). Fall back to walking up
// from this script's directory when git itself is unavailable.
function findRepoRoot() {
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (common) {
      const dotGit = path.resolve(process.cwd(), common);
      if (fs.existsSync(dotGit)) return path.dirname(dotGit);
    }
  } catch { /* not inside a repo (or git missing) — fall through to the walk-up */ }
  const startDir = path.dirname(fileURLToPath(import.meta.url));
  let dir = startDir;
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) die(`could not locate repo root (no .git found above ${startDir})`);
    dir = parent;
  }
}
const REPO_ROOT = findRepoRoot();
// "Return" out of any task worktree before doing anything: when this script is
// invoked with cwd inside a worktree, the node process itself would pin that
// directory (Windows cannot delete a directory held as a process cwd) and
// `git worktree remove` would leave an empty shell behind. Every git call below
// uses an explicit cwd, so moving to the repo root up front is always safe.
const INVOCATION_CWD = process.cwd();
process.chdir(REPO_ROOT);
const WORKTREES_DIR = path.join(REPO_ROOT, '.dockmaster', 'worktrees');

function git(args, opts = {}) {
  return execFileSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  }).trim();
}

function gitInDir(dir, args) {
  return git(args, { cwd: dir });
}

// Tree equality excluding NOTES.md. exit 0 = identical; anything else (1 = differs,
// 128 = bad ref etc.) counts as changed — declining the skip is the safe side.
function treeSameExceptNotes(fromSha, toSha) {
  const r = spawnSync('git', ['diff', '--quiet', fromSha, toSha, '--', '.', ':(exclude)NOTES.md'], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return r.status === 0;
}

function die(msg, code = 1) {
  console.error(`ERROR: ${msg}`);
  process.exit(code);
}

// —— 冲突与合并的 git 辅助（整合核心与 start 共用）——

/** Git 版本号 [major, minor]；取不到返回 null。 */
function gitVersion() {
  try {
    const m = /^git version (\d+)\.(\d+)/.exec(git(['--version']));
    return m ? [Number(m[1]), Number(m[2])] : null;
  } catch {
    return null;
  }
}

/**
 * 合并友好配置（冲突自愈）：仓库级 config（各 worktree 共享），只在宿主未显式设置时
 * 写入——任何作用域显式设过（含 false）一律尊重。rerere 记录并复用已解决过的冲突：
 * 同一处冲突再次出现时自动套用上次解法，整合流程据此自动续跑 rebase，不必再回炉；
 * zdiff3 让冲突标记带上共同祖先，解冲突的人/模型能看到「原来是什么」。zdiff3 需
 * Git ≥ 2.35（旧版不认该取值，写入会让 merge 直接报错）——版本不够跳过。
 */
function tuneMergeConfig() {
  const setIfUnset = (key, value) => {
    try {
      const cur = spawnSync('git', ['config', '--get', key], { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      if (cur.status === 0 && cur.stdout.trim() !== '') return;
      git(['config', key, value]);
    } catch { /* 配置写入失败不影响建 worktree */ }
  };
  setIfUnset('rerere.enabled', 'true');
  const v = gitVersion();
  if (v && (v[0] > 2 || (v[0] === 2 && v[1] >= 35))) setIfUnset('merge.conflictstyle', 'zdiff3');
}

// Path of MERGE_HEAD in the MAIN checkout's git dir. Its mere existence means an
// unfinished merge is pending there (a conflicted `git pull`/merge left dangling).
// --git-path resolves every git layout (linked worktrees, .git-file checkouts) with
// cwd pinned to REPO_ROOT; the fallback covers git being unusable at all.
function mergeHeadPath() {
  try {
    return path.resolve(REPO_ROOT, git(['rev-parse', '--git-path', 'MERGE_HEAD']));
  } catch {
    return path.join(REPO_ROOT, '.git', 'MERGE_HEAD');
  }
}

// start/finish must not run on top of a pending merge on the main checkout: finish
// merges the task branch INTO the main checkout (it would entangle with the pending
// merge, or die mid-merge with misleading advice), and start reads the main checkout
// as the base. Fail fast with the two ways out instead of carrying the wound
// (2026-10-30: a merge-style pull hung the main checkout in merge state and every
// start/finish then crashed on top of it).
function dieIfMidMerge(action) {
  if (!fs.existsSync(mergeHeadPath())) return;
  die(`main checkout is mid-merge (MERGE_HEAD exists) — ${action} would run on top of a pending merge. Deal with the pending merge first:
  complete it:  resolve the conflicts, then git commit
  abandon it:   git merge --abort
then re-run: node .dockmaster/scripts/feature-branch.mjs ${action}`);
}

// Finish is the only step that mutates the base branch (the merge runs on the main
// checkout), so two agents finishing at once would collide on git's index.lock. An
// exclusive lock file serializes them. Liveness is decided by a heartbeat (the owner
// rewrites `beat` every 15s): a lock whose beat went quiet is taken over automatically;
// a fresh one is bounded-waited for (poll 2.5s, progress line every 30s, cap
// FINISH_LOCK_WAIT_SECONDS default 1500s, 0 = legacy fail-fast die) so concurrent
// auto-merges queue instead of dying and leaving their task cards stuck in
// awaiting-human/ for a manual re-run. 默认上限 1500s 而非 300s（2026-12-11 业界口径对齐）：
// 全量门禁单轮就要 5–9 分钟，300s 的上限小于一次持锁时长——第二个并发 finish 几乎必超时
// die，"有界等待排队"退化成 fail-fast（merge queue 组批因此无法自然排队）。1500s ≥ 最坏
// 持锁时长（rebase + 门禁 9min + merge），并发 finish 在默认参数下真正变成"排队等合并"。 The owner pid is recorded for diagnostics only —
// pid-based liveness (process.kill(pid, 0)) misreads recycled pids on Windows as alive
// (2026-10-30 实证：属主早已退出，pid 被新进程顶掉，排队者永远拿不到锁), and a zombie
// finish (main() done but event loop pinned by a leaked handle) kept its lock forever.
const FINISH_LOCK = path.join(WORKTREES_DIR, '.finish.lock');
const FINISH_LOCK_BEAT_MS = 15_000; // 持有期间心跳间隔
const FINISH_LOCK_STALE_MS = 60_000; // 连续 ~3 个心跳未续 = 陈锁（留足 GC/磁盘卡顿余量）
const FINISH_LOCK_POLL_MS = 2500;
const FINISH_LOCK_PROGRESS_MS = 30_000;

// 整合侧的文件锁（同一套机制，各锁独立的进程内状态）：仅持锁期间才有心跳定时器；release 停心跳
// 并只删自己的锁文件。整合三段式里「锁外验证 → 锁内落钩」要反复拿放锁（基准 tip 复查失效时
// 放锁重来），靠它成对释放——此前锁只在进程退出时清，等于整个 finish 生命周期独占。
//   .finish.lock  罩「复查 → merge」与主检出相关的一切写动作（单卡三段式的落钩、批量回放）；
//   .batch.lock   罩批验现场（.merge-queue）：现场是固定路径，建链与验证又在整合锁之外进行，
//                 同一时间只许一个批量整合动它——否则后来的会先拆掉前一个正在验证的现场。
// 两把锁的拿取顺序固定为 batch → finish，没有反向路径，故无死锁。
function createWorktreeLock(file, texts) {
  let beatTimer = null;
  let held = false;
  const release = () => {
    if (beatTimer) {
      clearInterval(beatTimer);
      beatTimer = null;
    }
    if (!held) return;
    held = false;
    try {
      // 只清自己的锁：陈旧僵尸进程迟到退出时，不得删掉接管者的新锁
      const info = readLockJson(file);
      if (info?.pid === process.pid) fs.rmSync(file, { force: true });
    } catch { /* 锁已不在：无需清理 */ }
  };
  const acquire = (owner) => {
    fs.mkdirSync(WORKTREES_DIR, { recursive: true });
    const capSeconds = finishLockWaitCapSeconds();
    let waitStartMs = null;
    let lastProgressMs = 0;
    let takeovers = 0; // counts stale-lock removal attempts only — waiting on a live holder must not consume them
    for (;;) {
      try {
        fs.writeFileSync(file, JSON.stringify({ pid: process.pid, task: owner, time: new Date().toISOString(), beat: Date.now() }), { flag: 'wx' });
      } catch (e) {
        if (e.code !== 'EEXIST') die(`could not create lock ${file}: ${e.message}`);
        // 坏 JSON（写窗口撞上的半个 JSON）先退避重读一次再定：直接按损坏判陈锁会在
        // 毫秒级窗口里误接管活锁 → 双 finish 同撞 git index.lock（lockio.mjs 双保险）
        const info = readLockJson(file);
        if (lockLooksLive(info)) {
          const who = `pid ${info?.pid}${info?.task ? `, task "${info.task}"` : ''}${info?.time ? `, started ${info.time}` : ''}`;
          if (capSeconds === 0) die(texts.busy(who, owner));
          const now = Date.now();
          if (waitStartMs === null) {
            waitStartMs = now;
            lastProgressMs = now;
            console.log(texts.waiting(who, capSeconds));
          }
          const elapsedS = Math.floor((now - waitStartMs) / 1000);
          if (elapsedS >= capSeconds) die(texts.timeout(who, elapsedS, owner));
          if (now - lastProgressMs >= FINISH_LOCK_PROGRESS_MS) {
            lastProgressMs = now;
            console.log(`  [${texts.tag}] still waiting (${who}) — elapsed ${elapsedS}s / cap ${capSeconds}s`);
          }
          sleepSyncMs(FINISH_LOCK_POLL_MS);
          continue;
        }
        if (takeovers >= 2) die(`${texts.name} lock ${file} is stale but could not be removed. Delete it manually and re-run.`);
        takeovers += 1;
        try { fs.rmSync(file, { force: true }); } catch { /* next iteration re-checks */ }
        continue;
      }
      held = true;
      // 心跳：持有期间每 15s 续写 beat（写前校验属主仍是自己，防覆盖接管者的新锁）。
      // 续写走 tmp+rename 原子落盘（lockio.mjs）——原地截断重写会让并发读方在毫秒级
      // 窗口读到半个 JSON、误判陈锁接管 → 双 finish；写失败静默丢拍（尽力而为）。
      // unref：不拖住进程退出——主流程结束后若事件循环被泄漏句柄钉住（实测有此形态），
      // 心跳停更，下一位等待者 60s 内即可安全接管，而不是等到僵尸进程自然消亡。
      beatTimer = setInterval(() => {
        try {
          const info = readLockJson(file);
          if (info?.pid !== process.pid) { // 锁已易主（持锁期间长阻塞超陈锁阈值被接管）
            clearInterval(beatTimer);
            beatTimer = null;
            return;
          }
          writeLockAtomic(file, JSON.stringify({ ...info, beat: Date.now() }));
        } catch { /* 下一个 tick 重试 */ }
      }, FINISH_LOCK_BEAT_MS);
      beatTimer.unref();
      // waitMs：排队等锁耗时（integration_verify 事件的 lock_wait_ms）
      return { waitMs: waitStartMs === null ? 0 : Date.now() - waitStartMs };
    }
  };
  return {
    file,
    acquire,
    release,
    owned: () => {
      try {
        return readLockJson(file)?.pid === process.pid;
      } catch {
        return false;
      }
    },
  };
}

const finishLock = createWorktreeLock(FINISH_LOCK, {
  tag: 'finish-lock',
  name: 'finish',
  busy: (who, taskId) => `another finish is already running (${who}).` + CRLF_N +
    `  Wait for it to complete, then re-run: node .dockmaster/scripts/feature-branch.mjs finish ${taskId}` + CRLF_N +
    `  If you are certain no finish is in progress (stale lock), it is taken over automatically once the heartbeat goes quiet (${FINISH_LOCK_STALE_MS / 1000}s).`,
  waiting: (who, capSeconds) => `another finish is running (${who}) — waiting up to ${capSeconds}s for the lock (FINISH_LOCK_WAIT_SECONDS=0 disables waiting).`,
  timeout: (who, elapsedS, taskId) => `another finish is still running after waiting ${elapsedS}s (${who}).` + CRLF_N +
    `  Wait for it to complete, then re-run: node .dockmaster/scripts/feature-branch.mjs finish ${taskId}` + CRLF_N +
    `  多张卡同时改完时改用合并队列（业界 merge queue 口径，N 次门禁压成 1 次）：` + CRLF_N +
    `    node .dockmaster/scripts/feature-branch.mjs queue --dry-run   # 先看候选与顺序` + CRLF_N +
    `    node .dockmaster/scripts/feature-branch.mjs queue            # 一批最多 10 张` + CRLF_N +
    `  If you are certain no finish is in progress (stale lock), it is taken over automatically once the heartbeat goes quiet (${FINISH_LOCK_STALE_MS / 1000}s).`,
});

// 批验现场锁（见 createWorktreeLock 头注）：等锁上限与整合锁同一个旋钮。
const batchLock = createWorktreeLock(path.join(WORKTREES_DIR, '.batch.lock'), {
  tag: 'batch-lock',
  name: 'batch',
  busy: (who) => `another batch integration is already running (${who}).` + CRLF_N +
    `  批验现场同一时间只给一个批量整合用。等它完成后再跑；单张卡不受影响：node .dockmaster/scripts/feature-branch.mjs finish <task-id>`,
  waiting: (who, capSeconds) => `another batch integration is running (${who}) — waiting up to ${capSeconds}s（批验现场同一时间只给一个批量整合用；FINISH_LOCK_WAIT_SECONDS=0 disables waiting）.`,
  timeout: (who, elapsedS) => `another batch integration is still running after waiting ${elapsedS}s (${who}).` + CRLF_N +
    `  等它完成后再跑。单张卡不受影响：node .dockmaster/scripts/feature-branch.mjs finish <task-id>`,
});

const acquireFinishLock = (taskId) => finishLock.acquire(taskId);
const releaseFinishLock = () => finishLock.release();

// 进程退出兜底：die（process.exit）不跑 finally——两把锁由这里清，批验用的临时集成分支也由这里撤
// （否则批验途中超时 / die 会在 worktrees/ 下留一个 detached 检出，直到下次批量整合才被撤）。
process.on('exit', () => {
  releaseFinishLock();
  // 现场不归本进程时不动它（等整合锁期间现场锁被接管后 die 的窄窗口）——它归接管者撤
  try {
    if (queueWorktreeLive && batchLock.owned()) removeQueueWorktree();
  } catch { /* 尽力而为：残留由下次批量整合开头的 removeQueueWorktree 兜底 */ }
  batchLock.release();
});

// —— finish × 编排器撞窗防护（2026-11-22 三连红事故修复）——
// 编排器闭环在 5–9 分钟套件窗口内做卡片流转/worktree 清理，宿主仓快照对账（host-guard
// 哨兵）fail-closed 必红。两道防线（互斥持锁方案已否决：编排器 mutation 散布全 run
// 生命周期，持锁会饿死并发 finish）：
//   ① 预检快失败——门禁开跑前扫活跃任务锁，命中即秒级拒绝，不白烧套件；
//   ② marker 等待重试——host-guard 归因命中时落 marker（worktree 的
//      worktree 编排器运行态目录的 .orch-collision.flag，契约路径与 host-guard.mjs 对接，勿改），
//      finish 门禁红时读到新鲜 marker → 等编排器静默 → 自动重跑门禁一次。
const COLLISION_POLL_MS = 30_000; // 等待静默的轮询间隔
const COLLISION_WAIT_MAX_MIN = QUIET_WAIT_MAX_MS / 60_000; // 等待编排器静默的上限（分钟；数值住 integration.mjs）
const COLLISION_MARKER_MAX_AGE_MS = 15 * 60_000; // marker 新鲜度：超龄 = 上次会话残留，不触发重试

// 等待静默的轮询间隔可经环境收缩（测试等不起生产的一轮 30s）。口径同 FINISH_LOCK_WAIT_SECONDS：
// 未设或非法值回落生产默认。
function collisionPollMs() {
  const raw = process.env.FINISH_COLLISION_POLL_MS;
  if (raw === undefined || raw.trim() === '') return COLLISION_POLL_MS;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : COLLISION_POLL_MS;
}

function finishLockWaitCapSeconds() {
  return Math.round(lockWaitCapMs() / 1000);
}

// 单条验证命令的超时上限（对齐 orchestrator 门禁的 runCmd 20min 口径）。测试可经环境
// 收缩；超时按进程树终止（runCmd：unix detached 进程组 kill(-pid)，win32 taskkill /T /F）
// ——旧实现 spawnSync timeout 只杀 shell 直接子进程，vitest/node 孙进程树全部孤儿化，
// Windows 上锁住 worktree 句柄令随后的清理 rename 报 EBUSY/EPERM（P0 修复，2026-11）。
function finishTestTimeoutMs() {
  return verifyCmdTimeoutMs();
}

// 同线程短睡 sleepSyncMs 从 lockio.mjs 引入（2026-11-15 修复历史病灶：本地旧实现
// Atomics.wait 的零填充缓冲区配 true 期望值恒 "not-equal"，从未真正睡过——finish 锁
// 有界等待实为热转轮询烧 CPU，门禁重试 250ms 退避同样空转）。

function lockLooksLive(info) {
  if (!info || !Number.isInteger(info.pid)) return false; // 损坏锁 = 陈锁，可接管
  return Number.isFinite(info.beat) && Date.now() - info.beat < FINISH_LOCK_STALE_MS;
}

// Per-project workflow config: .dockmaster/workflow.json (commit it into the repo).
//   baseBranch — integration branch feature branches merge back into (default: develop;
//                auto-created from the production branch, main/master, when missing)
//   testCmd    — verification command(s) run by finish inside the worktree (default: none, tests skipped).
//   setupCmd   — one-time environment setup command(s) run by start inside the fresh worktree
//                (dependency install etc.; default: none). Accepted forms for both (all language-agnostic):
//                  "cmd"                          same command on every platform
//                  ["cmd1", "cmd2"]               several commands, run in order
//                  { "win32": ..., "unix": ... }  per-platform; "unix" covers linux+darwin;
//                                                 each value may be a string or an array
// Absent file = defaults (e.g. C++: "cmake --build build && ctest --test-dir build").
//
// 2026-12-07 架构审查：本文件此前**自带一份** loadWorkflowConfig + resolveCmds，与
// workflow-config.mjs 并存——两套 loader 意味着两套口径：自带那份不剥 UTF-8 BOM（BOM'd
// workflow.json 会让 start/finish 崩而 orchestrator 不崩），且只读 3 个键（其余键的拼写
// 错误在这条路径上静默通过）。现已删除，统一走 workflow-config.mjs（唯一事实来源）。
function loadWorkflowConfig() {
  return loadSharedWorkflowConfig(REPO_ROOT);
}

function hasLocalBranch(name) {
  try {
    git(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]);
    return true;
  } catch {
    return false;
  }
}

function currentBranch(dir = REPO_ROOT) {
  const b = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir });
  return b === 'HEAD' ? '(detached)' : b;
}

// 基准分支解析：显式配置一律尊重（escape hatch：特殊仓库自定集成线）；未配置 = 集成分支
// 不变量 develop——不存在就从生产分支（productionBranch → main → master → 当前检出）自动
// 创建并把主检出切过去（lib/branches.mjs）。旧版「回落当前分支」已删：新宿主只有 main 时
// feature 分支会直接落在发布线上、直改生产分支——正是分支不变量要堵的洞。
function baseBranch() {
  const cfg = loadWorkflowConfig();
  if (cfg.baseBranch) return cfg.baseBranch;
  const r = ensureDevelopBranch(REPO_ROOT, { productionBranch: cfg.productionBranch });
  if (!r.ok) {
    console.warn(`WARNING: 集成分支 ${INTEGRATION_BRANCH} 未能自动创建（${r.reason}）——继续按 ${INTEGRATION_BRANCH} 解析，动基准的 git 操作会失败。`);
  } else if (r.created) {
    console.log(`集成分支 ${INTEGRATION_BRANCH} 不存在——已自 ${r.source} 创建${r.switched ? `，主检出已切到 ${INTEGRATION_BRANCH}` : `（主检出未切换，finish 前请 git checkout ${INTEGRATION_BRANCH}）`}。`);
  }
  return INTEGRATION_BRANCH;
}

/** 基准分支就位校验（start/finish/queue/train/backport 入口共用）：缺失即结构化报错，不留裸 git 堆栈。 */
function dieIfBaseMissing(base) {
  if (hasLocalBranch(base)) return;
  const cfgBase = loadWorkflowConfig().baseBranch;
  die(`基准分支 ${base} 不存在${cfgBase ? `（workflow.json baseBranch = "${cfgBase}"）` : '（空仓库？先做首次提交）'}——修正 baseBranch 或先建分支再重跑。`);
}

function sanitizeTaskId(raw) {
  const id = String(raw || '').trim();
  // 小写字母/数字/短横线（与 spec id 同规则）：点会产生 git 非法分支名（a..b、x.lock）；
  // 大写在大小写不敏感文件系统上会让不同 id 落进同一 worktree 目录互撞。
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    die(`invalid task-id "${id}". Use a short slug: lowercase letters/digits/dash, e.g. fix-presets-merge`);
  }
  return id;
}

function listWorktrees() {
  // porcelain v1: blocks separated by blank lines, "worktree <path>" per block
  const out = git(['worktree', 'list', '--porcelain']);
  const trees = [];
  let cur = {};
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) cur.path = line.slice('worktree '.length);
    else if (line.startsWith('branch ')) cur.branch = line.slice('branch '.length).replace('refs/heads/', '');
    else if (line === '' && cur.path) { trees.push(cur); cur = {}; }
  }
  if (cur.path) trees.push(cur);
  return trees;
}

// NOTES.md：worktree 本地的任务交接文档（gitignore 之外、永不合并，finish 时清除）。
// 未完成的任务靠它向接手的 agent 交代目标/进度/剩余步骤（见 .dockmaster/workflows/feature-branch.md）。
function notesPathFor(wtPath) {
  return path.join(wtPath, 'NOTES.md');
}

// git worktree remove can leave an empty directory shell on Windows: a live process
// holding the dir as cwd (or any open handle) makes the final rmdir fail while git
// still deregisters the worktree — the shell is then invisible to every git command.
// Sweep it best-effort; return an error message on failure, null on success.
// On Windows a directory held as some process's cwd cannot be deleted — the most
// common offender is the caller's own terminal/agent shell still sitting inside
// the worktree. Detect that case so the advice can be concrete.
function lockHint(wtPath) {
  const inWorktree = INVOCATION_CWD === wtPath ||
    INVOCATION_CWD.startsWith(wtPath + path.sep);
  return inWorktree
    ? `your shell's working directory is still inside ${wtPath} — cd out of it first, then re-run finish`
    : `another process may hold a handle on ${wtPath} — close it, then re-run finish`;
}

function removeWorktreeDir(wtPath) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (!fs.existsSync(wtPath)) return null;
    try {
      fs.rmSync(wtPath, { recursive: true, force: true });
      return null;
    } catch (e) {
      // Transient locks (Defender scan, exiting test workers) usually clear in ms.
      if (attempt < 3) sleepSyncMs(250);
      else return String(e.message).trim();
    }
  }
}

/**
 * 合并成功后清理 worktree + 分支；返回失败清单（finish 与 queue 共用同一套清理口径）。
 * force：worktree 里可能只剩未跟踪的 NOTES.md（队列不做 finish 的 NOTES 预处理），
 * 不带 --force 时 git 会拒绝删除、分支也随之残留。finish 保持非 force（它已先清 NOTES
 * 并验过干净，force 只会掩盖真实异常）。
 */
function cleanupTaskWorktree({ branch, wtPath, force = false }) {
  const fails = [];
  try {
    git(force ? ['worktree', 'remove', '--force', wtPath] : ['worktree', 'remove', wtPath]);
  } catch (e) {
    fails.push(`git worktree remove failed: ${String(e.message).trim()}`);
  }
  const shellFail = removeWorktreeDir(wtPath);
  if (shellFail) fails.push(`leftover directory could not be removed: ${shellFail}`);
  try {
    git(['branch', '-d', branch]);
  } catch (e) {
    fails.push(`git branch -d failed: ${String(e.message).trim()}`);
  }
  return fails;
}

function writeNotesStub(taskId, wtPath, lane = DEFAULT_LANE) {
  fs.writeFileSync(notesPathFor(wtPath), `# 任务交接 NOTES — ${taskId}

> 本文件是 worktree 本地的交接文档，**不会被合并进主干**（finish 时自动清除）。
> 任务中断、换会话或换 agent 时务必保持本文件最新——接手者从这里续起。

## 交接班（值班交接四要素，中断/交接前必须更新）
- 船位（已完成）：
- 航向（当前步骤）：
- 天气（阻塞点）：
- 油量（预算余量）：

- **状态**: 进行中
- **车道**: ${lane}${lane === 'hotfix' ? '（finish 后必须 backport 到生产分支，别忘）' : ''}
- **目标**: <一句话说明本任务要达成什么>
- **计划步骤**:
  - [ ] <步骤 1>
- **已完成**: 无
- **剩余步骤**: 全部
- **如何验证**: <测试命令 / 具体手测路径>
- **接手者需要知道的坑**: 无
`);
}

// —— 任务卡认领（claim-before-execute）——
// 队列里存在同 id 任务卡时，start 即认领：抢任务锁 + 卡 pending→running + 事件留痕。
// 持久的认领记录 = 卡在 running/（锁随 start 进程退出由 exit handler 自动释放，
// 只守「两个 start 并发认领」的窄窗口）；持久防双写 = 分支/worktree 存在性检查。
// 编排器闭环自己已持锁并迁移过卡（cmdRun），它拉起的 start 见 ORCHESTRATOR_CLOSURE
// 即整体跳过——否则闭环会被自己的 start 拒在门外。
function queueCardOf(taskId) {
  const qRoot = queueRoot(REPO_ROOT);
  if (!fs.existsSync(qRoot)) return null; // 项目未启用 orchestrator 队列：纯 feature 工作流，零假设不破
  return findCard(qRoot, taskId);
}

// —— 任务车道（lane）与回合并欠条 ——
// kind 是卡面字段（queue.mjs validateCard 校验），决定分支前缀、合并队列顺序与回合并
// 义务（语义见 orchestrator/lanes.mjs 头注）。分支是运行期权威：finish/list/queue 一律
// 从 worktree 的分支名反推车道，不回头赌卡面（卡可能被人工改过或不在队列里）。

/** 读卡定车道：无卡 / 坏卡一律回落缺省车道，绝不阻断 start（纯 feature 工作流不破）。 */
function cardLaneOf(taskId) {
  try {
    const card = queueCardOf(taskId);
    if (!card) return DEFAULT_LANE;
    const { meta } = parseCard(fs.readFileSync(card.path, 'utf8'), `${taskId}.md`);
    return normalizeLane(meta.kind);
  } catch {
    return DEFAULT_LANE;
  }
}

/**
 * 路径同一性：Windows 上 `git worktree list` 输出长路径（C:\Users\name\...），而调用方
 * 可能拿到 8.3 短路径（C:\Users\name~1\...，os.tmpdir() 常见）——字符串比较会假阴性，
 * 表现为「worktree 明明在却报 no worktree」。统一 realpath 后再比（失败回落原串）。
 */
function samePath(a, b) {
  const norm = (p) => {
    try { return normalizeWorktreePath(fs.realpathSync(p)); } catch { return normalizeWorktreePath(p); }
  };
  return norm(a) === norm(b);
}

/** 任务分支：worktree 现实优先（按分支反解，不靠路径字符串）；无 worktree 时按车道探测残留分支。 */
function taskBranchFor(taskId) {
  const wt = listWorktrees().find((t) => parseTaskBranch(t.branch)?.taskId === taskId);
  if (wt?.branch) return wt.branch;
  for (const lane of LANES) {
    const b = branchForLane(lane, taskId);
    if (hasLocalBranch(b)) return b;
  }
  return null;
}

/** 回合并欠条路径：state/backports/<task>.json（运行态，不入库）。 */
function backportObligationPath(taskId) {
  return statePath(REPO_ROOT, 'backports', `${taskId}.json`);
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/**
 * 记录回合并义务（仅 hotfix 车道）。TBD 纪律：修复先落主干、再拣选到发布线——这条
 * 记录就是「欠生产分支一笔」的机器可读欠条：backport 消费它，事后可查，忘记不再静默。
 * merge_sha 供审计，commits 供 cherry-pick（finish 之后分支即删，事后无法反推）。
 */
function recordBackportObligation({ taskId, lane, base, production, mergeSha, commits }) {
  const file = backportObligationPath(taskId);
  const now = new Date().toISOString();
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 首次 */ }
  writeJsonAtomic(file, {
    task: taskId,
    lane,
    base,
    production,
    merge_sha: mergeSha,
    commits,
    created_at: prev?.created_at ?? now,
    updated_at: now,
    status: 'pending',
    attempts: Array.isArray(prev?.attempts) ? prev.attempts : [],
  });
  try { appendEvent(logDir(REPO_ROOT, taskId), 'backport_required', { base, production, merge_sha: mergeSha, commits: commits.length }); } catch { /* 留痕尽力而为 */ }
  console.log(`\n回合并欠条已落：${file}`);
  console.log(`  修复已在 ${base}，生产分支 ${production} 尚未包含。补丁发布前跑：`);
  console.log(`  node .dockmaster/scripts/feature-branch.mjs backport ${taskId}`);
}

// start 被拒（分支/worktree 已存在）时附上队列卡状态：接手者一眼分清
// 「历史残留」还是「另一个 agent 正在做同一张卡」。
/**
 * hotfix 车道：修复已落主干，生产分支还没有——合并后落一张回合并欠条（TBD 主干先行纪律）。
 * 只记账 + 打印命令，绝不自动改生产分支：补丁发布仍是人工动作。commits 为该任务相对合并前
 * 基准 tip 的提交（合并前取——合并后再数会把别的任务的提交算进来）。单卡整合与批量回放共用。
 */
function recordBackportAfterMerge(taskId, lane, base, mergeCommit, commits) {
  if (!requiresBackport(lane)) return;
  if (!commits.length) {
    console.warn(`WARNING: hotfix ${taskId} 合并后没有可回合并的提交——回合并欠条未生成，请人工核对。`);
    return;
  }
  recordBackportObligation({ taskId, lane, base, production: loadWorkflowConfig().productionBranch || 'main', mergeSha: mergeCommit, commits });
}

function claimHintFor(taskId) {
  try {
    const card = queueCardOf(taskId);
    if (!card) return '';
    if (card.state === 'running') {
      const lock = readTaskLock(REPO_ROOT, taskId);
      const who = lock?.pid ? ` (lock holder pid ${lock.pid}${lock.cmd ? `, ${lock.cmd}` : ''})` : '';
      return `${CRLF_N}  queue card "${taskId}" is in running/ — likely being worked by another agent${who}.`;
    }
    return `${CRLF_N}  queue card "${taskId}" is in ${card.state}/.`;
  } catch { return ''; }
}

// 返回认领结果：'closure-skip'（编排器上下文）| 'no-card' | 'claimed' |
// 'already-running'（卡已被认领，不重复认领）| 'other-state'（非 pending 卡不动）。
function claimCardFor(taskId) {
  if (process.env.ORCHESTRATOR_CLOSURE === '1') return 'closure-skip';
  const card = queueCardOf(taskId);
  if (!card) return 'no-card';
  if (card.state === 'running') {
    console.log(`Queue card "${taskId}" is already in running/ — someone claimed it; proceeding (branch/worktree checks below still guard double execution).`);
    return 'already-running';
  }
  if (card.state !== 'pending') {
    console.warn(`WARNING: queue card "${taskId}" is in ${card.state}/ — claim skipped. Use orchestrator resume/abandon for non-pending cards.`);
    return 'other-state';
  }
  const lock = acquireTaskLock(REPO_ROOT, taskId, `feature-branch start ${taskId}`);
  if (!lock.held) {
    const owner = lock.owner ?? {};
    die(`task "${taskId}" is already claimed (lock holder pid ${owner.pid}${owner.cmd ? `, ${owner.cmd}` : ''}${owner.acquired_at ? `, since ${owner.acquired_at}` : ''}) — two agents must not drive the same task.${CRLF_N}  Wait for the holder to finish; a stale lock (holder dead or heartbeat quiet for 60s) is taken over automatically — no manual cleanup needed.`); // 锁判活带心跳/属主校验，不提供「终止 pid X」的误杀指引
  }
  try {
    ensureQueue(queueRoot(REPO_ROOT)); // moveCard 的 rename 需要目标状态目录存在（临时仓库/手建队列常缺 running/）
    moveCard(queueRoot(REPO_ROOT), taskId, 'pending', 'running');
  } catch (e) {
    releaseTaskLock(REPO_ROOT, taskId);
    die(`claim failed: could not move queue card "${taskId}" pending → running: ${String(e.message).trim()}`);
  }
  try {
    appendEvent(logDir(REPO_ROOT, taskId), 'manual_claimed', { pid: process.pid, cmd: `feature-branch start ${taskId}` });
  } catch { /* 事件留痕尽力而为 */ }
  console.log(`Queue card "${taskId}" claimed: pending → running. Other agents and orchestrator drains will skip it.`);
  return 'claimed';
}

// worktree add 失败时的认领回滚：卡回 pending/、锁释放（start 进程仍存活，
// releaseTaskLock 按 pid 匹配放行）。回滚失败只告警不掩盖原始错误。
function rollbackClaim(taskId) {
  try {
    moveCard(queueRoot(REPO_ROOT), taskId, 'running', 'pending');
    releaseTaskLock(REPO_ROOT, taskId);
    console.warn(`Claim rolled back: queue card "${taskId}" returned to pending/, task lock released.`);
  } catch (e) {
    console.warn(`WARNING: claim rollback failed — card "${taskId}" may be left in running/ (move it back manually, or just re-run start): ${String(e.message).trim()}`);
  }
}

function cmdStart(taskId) {
  dieIfMidMerge(`start ${taskId}`);
  // 车道来自卡面（kind，缺省 feature）：hotfix/chore/spike 走各自分支前缀——
  // 分支类型不再只有一种，队列与回合并义务据此可判定。
  const lane = cardLaneOf(taskId);
  const branch = branchForLane(lane, taskId);
  const wtPath = path.join(WORKTREES_DIR, taskId);

  if (hasLocalBranch(branch)) {
    die(`branch ${branch} already exists. Pick another task-id, or run "finish ${taskId}" to merge & clean it up.${claimHintFor(taskId)}`);
  }
  if (listWorktrees().some((t) => path.resolve(t.path) === path.resolve(wtPath))) {
    die(`worktree ${wtPath} already registered. Pick another task-id or clean up first.${claimHintFor(taskId)}`);
  }

  const claimed = claimCardFor(taskId) === 'claimed';
  const base = baseBranch();
  dieIfBaseMissing(base);
  tuneMergeConfig();
  try {
    git(['worktree', 'add', wtPath, '-b', branch, base]);
  } catch (e) {
    if (claimed) rollbackClaim(taskId);
    die(`git worktree add failed (${wtPath}):${CRLF_N}  ${String(e.message).trim()}`);
  }
  writeNotesStub(taskId, wtPath, lane);

  // One-time environment setup (e.g. dependency install) so the worktree is immediately
  // testable — the top friction point for parallel agents: a fresh worktree has no
  // node_modules and every agent would otherwise discover and run the install by hand.
  // Failure is a warning, not an abort: the worktree itself is fine and the command can
  // be re-run manually (a failed install is often transient — network, lock contention).
  const setupCmds = loadWorkflowConfig().setupCmd;
  let setupFailed = false;
  for (const cmd of setupCmds || []) {
    console.log(`Running setup inside the worktree: ${cmd}`);
    const s = spawnSync(cmd, { cwd: wtPath, stdio: 'inherit', shell: true });
    if (s.status !== 0) {
      setupFailed = true;
      console.warn(`WARNING: setup failed (exit ${s.status}). The worktree is ready, but run the setup manually before testing:` + CRLF_N +
        `  cd "${wtPath}" && ${cmd}`);
    }
  }
  const setupNote = !setupCmds || setupCmds.length === 0
    ? ''
    : setupFailed
      ? '\n  setup:  FAILED — re-run the setup command manually inside the worktree before testing.'
      : '\n  setup:  done.';

  console.log(`Worktree ready:
  path:   ${wtPath}
  branch: ${branch} (based on ${base})
  lane:   ${lane}${lane === 'hotfix' ? ' (finish 后必须 backport 到生产分支)' : ''}${setupNote}

Next steps:
  0. Fill in NOTES.md (handoff doc) in the worktree — goals/plan first, keep it updated; if the task is left unfinished, the next agent continues from it.
  1. Edit files ONLY inside the worktree path above (use absolute paths).
  2. Commit inside the worktree: git -C "${wtPath}" add -A && git -C "${wtPath}" commit -m "..."
  3. Self-test inside the worktree: run the testCmd from .dockmaster/workflow.json (cwd = worktree path).
  4. Integrate back: node .dockmaster/scripts/feature-branch.mjs finish ${taskId}`);
}

// finish 成功后的卡归位（仅人工路径）：认领产生的 running/ 卡直接落 merged/——
// 工作已合并进主干，与编排器闭环的 awaiting-human→merged 同一终态。
// 编排器路径绝不在此动卡（approve 的 finish 带 ORCHESTRATOR_GATE_HEAD；闭环
// 状态机 running→reviewing→awaiting-human→merged 才是卡的归属方），否则
// doApprove 之后的 awaiting-human→merged 迁移会因源目录无卡而炸。
function settleCardAfterFinish(taskId) {
  if (process.env.ORCHESTRATOR_GATE_HEAD || process.env.ORCHESTRATOR_CLOSURE === '1') return;
  let card;
  try {
    card = queueCardOf(taskId);
  } catch { return; }
  if (!card) return;
  if (card.state !== 'running') {
    console.log(`Queue card "${taskId}" is in ${card.state}/ — left for the orchestrator state machine.`);
    return;
  }
  try {
    ensureQueue(queueRoot(REPO_ROOT)); // rename 目标目录 merged/ 可能尚未建（同认领路径）
    moveCard(queueRoot(REPO_ROOT), taskId, 'running', 'merged');
    try { appendEvent(logDir(REPO_ROOT, taskId), 'manual_merged', { pid: process.pid }); } catch { /* 尽力而为 */ }
    console.log(`Queue card "${taskId}" settled: running → merged.`);
  } catch (e) {
    console.warn(`WARNING: could not settle queue card "${taskId}" (running → merged) — move it manually: ${String(e.message).trim()}`);
  }
}

// —— 撞窗防护：活跃任务锁扫描与 marker 契约 ——

// 只读扫描活跃的编排器任务锁（.dockmaster/state/.run-<task-id>.lock）：判活复用
// task-lock.mjs 的 taskLockLooksLive（心跳优先，旧版锁 isAlive+30min 兜底），只探测锁
// 文件本身、不真起/不杀任何进程。调度器级 .scheduler-lock.json 等其他文件名不匹配正则。
// excludeTaskIds：finish 全程持自己的任务锁，须排除；目录不存在（项目未启用 orchestrator）
// 或锁读取失败（坏锁按不活计）一律返回 []。
function scanLiveTaskLocks(repoRoot, { excludeTaskIds = [] } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(stateRoot(repoRoot));
  } catch {
    return [];
  }
  const excluded = new Set(excludeTaskIds);
  const live = [];
  for (const name of entries) {
    const m = /^\.run-(.+)\.lock$/.exec(name);
    if (!m) continue;
    const taskId = m[1];
    if (excluded.has(taskId)) continue;
    let info = null;
    try {
      info = readTaskLock(repoRoot, taskId);
    } catch { /* 坏锁（含非法 id 的路径校验失败）按不活计 */ }
    if (!taskLockLooksLive(info)) continue;
    live.push({
      taskId,
      holder: info?.cmd ?? '',
      pid: info?.pid ?? null,
      beatAgeMs: Number.isFinite(info?.beat) ? Date.now() - info.beat : null,
    });
  }
  return live;
}

function describeCollisionSource(s) {
  const beat = s.beatAgeMs === null ? '旧版锁' : `心跳 ${Math.max(0, Math.round(s.beatAgeMs / 1000))}s 前`;
  return `${s.taskId}（${s.holder || '未知命令'}, pid ${s.pid ?? '?'}, ${beat}）`;
}

// 读撞窗签名 marker（host-guard 归因命中时落盘到 worktree 的编排器运行态目录
// .dockmaster/state/ 下——queue/logs 等簿记面本就不进提交，描述符派生路径不依赖 npm
// 形态）。返回 { at, summary,
// sources }；不存在/损坏 → null；超龄（≥15min）视为上一次会话残留，顺手 unlink 后返回
// null，不误触发等待重试。
function readCollisionMarker(markerPath) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch {
    return null;
  }
  const stale = !Number.isFinite(data?.at) || Date.now() - data.at >= COLLISION_MARKER_MAX_AGE_MS;
  if (stale) {
    try { fs.rmSync(markerPath, { force: true }); } catch { /* 尽力而为 */ }
    return null;
  }
  return data;
}

// 持锁期间每次让出事件循环 / 同步长阻塞之后、继续动基准分支之前复查：锁仍是自己的，否则 die。
// 醒来时锁已易主 = 另一个 finish 正在自己的 rebase/merge，本进程再往下走就是双 finish 同撞 git。
/** rerun：接管者完成后该怎么重跑（feature-branch.mjs 之后的子命令与参数）。 */
function dieUnlessFinishLockOwned(stage, rerun) {
  const info = readLockJson(FINISH_LOCK);
  if (info?.pid === process.pid) return;
  const owner = info ? `现属 pid ${info.pid ?? '?'}${info.task ? `（task "${info.task}"）` : ''}` : '锁文件已不存在';
  die(`finish 锁已易主（${stage}期间，${owner}），本进程（pid ${process.pid}）不再继续，以免与接管者同时 rebase/merge。` + CRLF_N +
    `  等接管者完成后重跑：node .dockmaster/scripts/feature-branch.mjs ${rerun}`);
}

// 等编排器静默（活跃任务锁清空）：每 30s 复扫，每轮打印一句提示让人知道 finish 没挂死；
// 上限 10min——超时 die（编排器长跑不退，硬重跑大概率再撞，不假装成功）。
// 必须异步等待：本进程此时持着 .finish.lock，靠 setInterval 心跳续 beat，只有让出事件循环
// 心跳才走得动。同步睡眠（sleepSyncMs）会冻结事件循环，beat 停更超 60s 即被判陈锁——排队的
// 下一个 finish 删锁接管、开始自己的 rebase/merge（DM-04）。醒来后由调用方复查锁归属。
async function waitForOrchestratorQuiet(taskId, excludeTaskIds = null) {
  const waitStartMs = Date.now();
  for (;;) {
    const live = scanLiveTaskLocks(REPO_ROOT, { excludeTaskIds: excludeTaskIds ?? [taskId] });
    if (live.length === 0) return;
    const elapsedS = Math.floor((Date.now() - waitStartMs) / 1000);
    if (Date.now() - waitStartMs >= QUIET_WAIT_MAX_MS) {
      // 批验（taskId='merge-batch'）没有「跳过验证」这条出路：批量合并跳过门禁不是可选项
      const skipWay = taskId === 'merge-batch'
        ? ''
        : `${CRLF_N}  ② 确属纯文档改动可跳过验证：node .dockmaster/scripts/feature-branch.mjs finish ${taskId} --skip-test`;
      die(`等待编排器静默超时（已等 ${elapsedS}s / 上限 ${COLLISION_WAIT_MAX_MIN}min），仍有活跃任务锁：` + CRLF_N +
        live.map((s) => `  - ${describeCollisionSource(s)}`).join(CRLF_N) + CRLF_N +
        `  编排器长时间不退，${skipWay ? '三条' : '两条'}出路：${CRLF_N}  ① 等它收工后重跑 finish；` + skipWay + CRLF_N +
        `  ${skipWay ? '③' : '②'} 确需强行可设 AGENTS_ALLOW_COLLISION_WINDOW=1（自担 host-guard 对账红风险）。`);
    }
    console.log(`检测到活跃编排器任务锁 ${live.map((s) => s.taskId).join(', ')}，等待静默…（已等 ${elapsedS}s / 上限 ${COLLISION_WAIT_MAX_MIN}min）`);
    await new Promise((resolve) => setTimeout(resolve, collisionPollMs()));
  }
}

// ---------------------------------------------------------------------------
// 整合核心（finish / 合并队列 queue / 合并列车 train 共用）
// ---------------------------------------------------------------------------

/** 撞窗静默判定要排除的任务 id（合并列车把本批各卡的任务锁握在整合方手里——那是自己，不是活跃 worker）。 */
let integrationQuietExcludeIds = [];

// 整合测试窗口不得与编排器活跃期重叠（宿主仓 host-guard 快照对账 fail-closed 必红）。
// 此前预检命中即 die（2026-11-22）：并发 drain 的兄弟任务还在跑时，落后于基准的卡
// 永远整合不了，交互 agent 的 finish 也立刻被拒。改为有界等待——等活跃任务锁清空再
// 开测（上限同 marker 重试的 10 分钟），超时才 die 并给出路。等待在锁外进行，不占
// .finish.lock。豁免键 AGENTS_ALLOW_COLLISION_WINDOW=1 跳过等待（自担对账红风险）。
async function ensureOrchestratorQuiet(taskId) {
  if (process.env.AGENTS_ALLOW_COLLISION_WINDOW === '1') return;
  const excludeTaskIds = [taskId, ...integrationQuietExcludeIds];
  const colliding = scanLiveTaskLocks(REPO_ROOT, { excludeTaskIds });
  if (!colliding.length) return;
  console.log(`检测到活跃编排器任务锁 ${colliding.map((s) => s.taskId).join(', ')}——整合测试须等编排器静默后开跑（上限 ${COLLISION_WAIT_MAX_MIN} 分钟）…`);
  await waitForOrchestratorQuiet(taskId, excludeTaskIds);
}

/**
 * 整合验证：在给定 worktree 内跑 testCmd（锁外）。撞窗两道防线不变——预检等静默
 * （ensureOrchestratorQuiet）+ host-guard 归因 marker 落盘时等静默自动重跑一次。
 * capture=true（编排器路径）捕获输出随结果返回（返工 prompt 的原料）并回放到 stdout；
 * 缺省 stdio 直通保持 live 输出（人工 finish 可见进度），此时 output 为空。
 * 返回 { ok: true, attempts, verifyMs, quietWaitMs } 或 { ok: false, failedCmd, timedOut, output, … }。
 */
async function runVerification(taskId, wtPath, { capture = false } = {}) {
  const testCmds = loadWorkflowConfig().testCmd ?? [];
  if (!testCmds.length) return { ok: true, attempts: 0, verifyMs: 0, quietWaitMs: 0 };
  const markerPath = externalContractPath(wtPath, 'collisionMarker', path.join('.dockmaster', 'orchestrator', '.orch-collision.flag'));
  const startedMs = Date.now();
  let quietWaitMs = 0;
  for (let attempt = 1; ; attempt++) {
    const quietFrom = Date.now();
    await ensureOrchestratorQuiet(taskId);
    quietWaitMs += Date.now() - quietFrom;
    let failedCmd = null;
    let failedTimedOut = false;
    let output = '';
    for (const cmd of testCmds) {
      console.log(`Running verification inside the worktree: ${cmd}`);
      // 超时必须有且按进程树收割（runCmd：unix 进程组 kill / win32 taskkill /T /F）——旧实现
      // spawnSync timeout 只杀 shell 直接子进程，测试框架孙进程全部孤儿化，Windows 上锁住
      // worktree 句柄令清理 rename 报 EBUSY/EPERM。
      const t = await runCmd(cmd, wtPath, finishTestTimeoutMs(), { inherit: !capture });
      if (capture && t.output) process.stdout.write(`${t.output}\n`);
      if (!t.ok) {
        failedCmd = cmd;
        failedTimedOut = t.timedOut === true;
        output = t.output ?? '';
        break;
      }
    }
    const spent = { attempts: attempt, verifyMs: Date.now() - startedMs, quietWaitMs };
    if (!failedCmd) return { ok: true, ...spent }; // 全绿
    const failed = { ok: false, ...spent, failedCmd, timedOut: failedTimedOut, output };
    if (attempt >= 2) {
      // 重跑仍红：marker 再现 → 带第二次归因摘要 die（不再自动重试）；否则真失败
      const again = readCollisionMarker(markerPath);
      if (again) {
        die(`重跑验证仍失败（"${failedCmd}"）且撞窗签名再现——不再自动重试。第二次归因摘要：${again.summary}；sources: ${JSON.stringify(again.sources)}` + CRLF_N +
          `  编排器仍在并发跑：等它静默后重试，或确需强行可设 AGENTS_ALLOW_COLLISION_WINDOW=1。`);
      }
      return failed;
    }
    if (process.env.AGENTS_ALLOW_COLLISION_WINDOW === '1') return failed; // 豁免键：跳过 marker 等待重试
    const marker = readCollisionMarker(markerPath);
    if (!marker) return failed; // 无签名 / 陈旧签名（已顺手 unlink）→ 真失败
    // 新鲜签名：读后立即删除（防同 marker 二次触发），等编排器静默后自动重跑一次
    try { fs.rmSync(markerPath, { force: true }); } catch { /* 尽力而为 */ }
    console.log(`检测到撞窗签名（${Math.max(0, Math.round((Date.now() - marker.at) / 1000))}s 前，summary: ${marker.summary}）——等待编排器静默后自动重跑验证（至多一次）。`);
    await waitForOrchestratorQuiet(taskId, [taskId, ...integrationQuietExcludeIds]);
    console.log('编排器已静默，重跑验证…');
  }
}

/** 整合前置检查（不改分支）：定位 worktree、车道校验、NOTES.md 摘除、干净度。
 *  status='gone'：worktree 已不在——上次 finish 合并后清理失败的残留，finish 负责补完清理。 */
function prepareTaskForIntegration(taskId, action = 'finish') {
  dieIfMidMerge(`${action} ${taskId}`);
  let wtPath = path.join(WORKTREES_DIR, taskId); // 命中 worktree 后改用 git 给的规范路径
  const trees = listWorktrees();
  const wt = trees.find((t) => samePath(t.path, wtPath) || parseTaskBranch(t.branch)?.taskId === taskId);
  if (wt) wtPath = wt.path; // 统一用 git 的规范路径（短/长路径混用会让 worktree remove 失配）
  if (!wt) return { status: 'gone', wtPath };

  // 车道从 worktree 的分支名反推（分支是运行期权威）：feature/ hotfix/ chore/ spike/ 都认，
  // 其余分支拒绝——避免把一个手工分支当任务卡收尾。
  const laneBranch = parseTaskBranch(wt.branch);
  if (!laneBranch || laneBranch.taskId !== taskId) {
    die(`worktree ${wtPath} is on branch "${wt.branch}", which is not a task lane branch for "${taskId}" (expected ${LANES.map((l) => `${l}/${taskId}`).join(' | ')}). Aborting.`);
  }

  // Soft gate (non-blocking): a NOTES.md still carrying the start template's placeholder
  // means the handoff doc was never filled in — if this session dies mid-task, the next
  // agent can only reverse-engineer the intent from the diff. Warn loudly but never
  // block: NOTES.md never merges into the mainline, so it is not a code risk.
  let notesStillTemplate = false;
  try {
    notesStillTemplate = fs.readFileSync(notesPathFor(wtPath), 'utf8').includes('<一句话说明本任务要达成什么>');
  } catch { /* no NOTES.md (or unreadable) — nothing to warn about */ }
  if (notesStillTemplate) {
    // 软提示走 stdout，不走 stderr：脚本化调用方（CI / 编排器 / PowerShell 管道）常把
    // stderr 当失败信号，成功路径上的建议会把「成功」染成红色（2026-12 实证：finish 已
    // 打印 Merged + Cleaned up，外层却因这条 stderr 判 exit 1）。stderr 只留给真失败。
    console.log(`NOTE: NOTES.md is still the unfilled start template — if this task is interrupted, the next agent can only reverse-engineer the handoff from the diff. Fill it in (goals/plan now, progress as you go): ${notesPathFor(wtPath)}`);
  }

  // NOTES.md is a worktree-local handoff doc — never merged into the branch. Drop the
  // file, and if an earlier `git add -A` committed it, remove it from the branch with a
  // dedicated commit BEFORE the dirty check (deleting a tracked file is itself dirty).
  const notesPath = notesPathFor(wtPath);
  if (fs.existsSync(notesPath)) fs.rmSync(notesPath);
  if (gitInDir(wtPath, ['ls-files', '--', 'NOTES.md']).trim()) {
    gitInDir(wtPath, ['rm', '--quiet', '--', 'NOTES.md']);
    gitInDir(wtPath, ['commit', '--no-verify', '-m', 'chore: remove worktree-local NOTES.md (never merged into mainline)']);
    console.log('NOTES.md had been committed to the branch; removed it automatically (never merged).');
  }

  // worktree must be committed/clean before we touch it
  const dirty = gitInDir(wtPath, ['status', '--porcelain']);
  if (dirty) {
    die(`worktree has uncommitted changes. Commit (or stash) inside ${wtPath} first:\n  git -C "${wtPath}" status --short`);
  }
  return { status: 'ready', wtPath, branch: wt.branch, lane: laneBranch.kind };
}

function zeroCommitMessage(taskId, branch, base, wtPath) {
  return `${branch} has no commits relative to ${base} — usually the worker made changes but never committed them. Nothing was merged; the worktree is kept at ${wtPath} for manual review.
  cd "${wtPath}"   # inspect what the worker left behind
  git -C "${wtPath}" status --short
  git -C "${wtPath}" add -A && git -C "${wtPath}" commit -m "..."
then re-run: node .dockmaster/scripts/feature-branch.mjs finish ${taskId}
If the task truly has no deliverable, clean up manually: git worktree remove "${wtPath}" && git branch -d ${branch}`;
}

function verificationFailedMessage(r) {
  return `verification failed on ${r.branch} ("${r.failedCmd}")${r.timedOut ? ` —— 超时（${Math.round(finishTestTimeoutMs() / 60000)}min）被终止，已按进程树收割（含孙进程孤儿），检查是否有挂死的测试进程` : ''}. Fix inside ${r.wtPath}, commit, then re-run finish. ` +
    `(Use --skip-test only for changes that cannot affect behavior, e.g. pure docs.)`;
}

/** 冲突清单路径：state/merge-conflicts/<task>.json（运行态，不入库）。 */
function conflictRecordPath(taskId) {
  return statePath(REPO_ROOT, 'merge-conflicts', `${taskId}.json`);
}

/**
 * 冲突清单落盘（编排器读它取冲突文件——回炉 prompt 的原料）+ merge_conflict 事件留痕。
 * 事件只在这里写一次（stage=finish，files 为数组）：调用方（gate.mjs doApprove）只读清单，
 * 不再另记——同一处冲突两条账会让 stats 的冲突计数翻倍。
 */
function writeConflictRecord({ taskId, stage, files, base, branch, behind }) {
  const file = conflictRecordPath(taskId);
  writeJsonAtomic(file, { task: taskId, stage, base, branch, behind_commits: behind, files, at: new Date().toISOString() });
  try { appendEvent(logDir(REPO_ROOT, taskId), 'merge_conflict', { stage, files, behind_commits: behind }); } catch { /* 留痕尽力而为 */ }
  return file;
}

function conflictMessage(taskId, r, record) {
  const list = r.files.length
    ? r.files.map((f) => `  - ${f}`).join(CRLF_N)
    : '  （未取到冲突文件清单：在 worktree 内 git status 查看）';
  const head = `rebase of ${r.branch} onto ${r.base} has conflicts (${r.files.length} file(s)):${CRLF_N}${list}${CRLF_N}  冲突清单已落：${record}`;
  if (r.abortOnConflict) {
    return `${head}${CRLF_N}  分支已还原到 rebase 前（--abort-on-conflict）。回到 worktree 自己 rebase 并解决：${CRLF_N}` +
      `  cd "${r.wtPath}" && git rebase ${r.base}   # 解决冲突后 git add -A && git rebase --continue${CRLF_N}` +
      `then re-run: node .dockmaster/scripts/feature-branch.mjs finish ${taskId}`;
  }
  return `${head}${CRLF_N}  Resolve them inside ${r.wtPath}:${CRLF_N}` +
    `  cd "${r.wtPath}"   # fix conflicted files${CRLF_N}` +
    `  git -C "${r.wtPath}" add -A && git -C "${r.wtPath}" rebase --continue${CRLF_N}` +
    `then re-run: node .dockmaster/scripts/feature-branch.mjs finish ${taskId}`;
}

/** 整合度量事件（integration_verify，stats 消费）：本次整合的验证形态与耗时。留痕尽力而为。 */
function recordIntegrationVerify(taskId, fields) {
  try { appendEvent(logDir(REPO_ROOT, taskId), 'integration_verify', fields); } catch { /* 留痕尽力而为 */ }
}

/**
 * 单卡整合（finish / 合并队列 / 合并列车共用）：锁外同步 → 锁外验证 → 锁内复查基准 tip
 * 后落钩。返回结构化结果，不直接 die（CLI 的 finish 负责把失败翻译成退出码）：
 *   merged               { mergeCommit, verify, attempts, lockWaitMs, cleanupFailed }
 *   gone                 worktree 已不在（残留分支由 finish 补清理）
 *   conflict             { files, base, branch, behind }——abortOnConflict 时分支已还原
 *   rebase_failed        rebase 因非冲突原因中止（现场保留）
 *   verification_failed  { failedCmd, timedOut, output }
 *   deferred             仅 requireFastPath：门禁结论已失效（需重测）而调用方不许此刻测试
 * 调用方前置条件：本任务的任务锁已由调用方持有或确认无人在驱动该 worktree。
 */
/**
 * 本任务事件账里最近一次通过的 npm_test 门禁记录的分支 head（没有返回 null）——与
 * orchestrator/gate.mjs 的 gateVerifiedHead 同口径。门禁快捷路径只认这份落盘记录。
 */
function gateRecordedHead(taskId) {
  const evts = readEvents(logDir(REPO_ROOT, taskId));
  for (let i = evts.length - 1; i >= 0; i--) {
    const e = evts[i];
    if (e.type === 'gate_result' && e.gate === 'npm_test' && e.result === 'pass' && typeof e.head === 'string' && e.head) return e.head;
  }
  return null;
}

async function integrateTask(taskId, { skipTest = false, gateHead = null, abortOnConflict = false, capture = false, requireFastPath = false, mergeMsg } = {}) {
  const prep = prepareTaskForIntegration(taskId);
  if (prep.status === 'gone') return prep;
  const { wtPath, branch, lane } = prep;
  const base = baseBranch();
  dieIfBaseMissing(base);
  const ctx = { taskId, wtPath, branch, lane, base, abortOnConflict };
  const commitsAhead = () => Number(git(['rev-list', '--count', `${base}..${branch}`])) || 0;
  let lockWaitMs = 0;
  for (let attempt = 1; ; attempt++) {
    // 连续复查失效：回落锁内全量——持锁期间基准不会被其它 finish 推进，必然收敛
    const inLock = attempt > INTEGRATE_CAS_ATTEMPTS;
    if (inLock) lockWaitMs += acquireFinishLock(taskId).waitMs;
    try {
      const baseTip = git(['rev-parse', base]);
      const behind = Number(git(['rev-list', '--count', `${branch}..${base}`])) || 0;

      // nothing to merge? 零提交多为 worker 漏提交：静默删 worktree+分支会把假合并伪装成
      // 成功并销毁现场（闭环路径另有 doApprove 零提交门，这里是人工直跑的残余路径）。
      if (commitsAhead() === 0) {
        const mergedBy = mergeCommitOfBranch(REPO_ROOT, branch, base);
        if (!mergedBy) die(zeroCommitMessage(taskId, branch, base, wtPath));
        // 分支已被别的整合合入（合完分支 / worktree 没清）：没有可合入的东西，补完清理即收尾。
        // 只认「基准上的合并提交的第二父提交就是它」——从没提交过的新分支不算
        console.log(`${branch} 已被别的整合合入 ${base}（合并提交 ${mergedBy.slice(0, 7)}）——补完清理。`);
        recordIntegrationVerify(taskId, { mode: 'none', reason: 'already_merged', attempts: attempt, lock_wait_ms: lockWaitMs, verify_ms: 0, quiet_wait_ms: 0, behind_commits: behind });
        try { fs.rmSync(conflictRecordPath(taskId), { force: true }); } catch { /* 无既往冲突记录 */ }
        const cleanupFails = cleanupTaskWorktree({ branch, wtPath });
        if (cleanupFails.length) {
          console.warn(`WARNING: ${branch} was already merged into ${base}, but cleanup failed:` + CRLF_N + cleanupFails.map((m) => '  - ' + m).join(CRLF_N) + CRLF_N + lockHint(wtPath) + CRLF_N + `Re-run: node .dockmaster/scripts/feature-branch.mjs finish ${taskId}   (idempotent, finishes the cleanup)`);
          process.exitCode = 1;
        } else {
          console.log(`Cleaned up worktree ${wtPath} and branch ${branch}.`);
        }
        return { ...ctx, status: 'merged', mergeCommit: mergedBy, alreadyMerged: true, attempts: attempt, lockWaitMs, cleanupFailed: cleanupFails.length > 0 };
      }

      // Gate 快捷路径（merge-verify-once）：orchestrator 的 npm_test 门禁已对当前树全量
      // 跑过一遍时，approve 调 finish 带 --skip-test + ORCHESTRATOR_GATE_HEAD，不再重跑。
      // 跳过必须三条同时成立，任一不满足打印原因并回落全量（门禁强度不降）：
      //   a) 本任务的事件账里有对应的门禁记录（gate_result：npm_test 通过且 head 一致）——
      //      gateHead 的来源是环境变量 / --gate 参数，谁都能报一个 sha，账上没有就不算验证过
      //      （2026-12-19 审查：此前只信环境变量，agent 自设即走快捷路径）；
      //   b) 基准分支未前进（behind == 0）——合入的树就是 gate 验证过的那棵；
      //   c) worktree HEAD 与 gate 记录一致——gate 到 approve 之间分支上没有新提交。
      // 人工 --skip-test（纯文档改动等既有用途）不带该环境变量，保持原语义原样跳过。
      let skip = skipTest;
      let mode = skipTest ? 'skipped' : 'full';
      let reason = skipTest ? null : 'no_gate';
      if (skipTest && gateHead) {
        const wtHead = gitInDir(wtPath, ['rev-parse', 'HEAD']).trim();
        // HEAD 直接相等是常见情形；不等时排除 NOTES.md 再比一次树——worker 常用 git add -A
        // 把 NOTES.md 一起提交进分支，prepare 又在 gate 之后把它移除（上方专用提交）。
        const sameTree = wtHead === gateHead || treeSameExceptNotes(gateHead, wtHead);
        const recorded = gateRecordedHead(taskId);
        if (recorded !== gateHead) {
          skip = false;
          mode = 'full';
          reason = 'no_gate_record';
          console.log(`--skip-test declined (no passing npm_test gate_result with head ${gateHead.slice(0, 7)} in this task's event ledger — a gate head passed in via environment is not evidence) — running the full verification instead.`);
        } else if (behind === 0 && sameTree) {
          mode = 'fastpath';
          console.log(`Gate already verified this exact tree (head ${gateHead.slice(0, 7)}, ${base} not advanced) — skipping the duplicate full test run.`);
        } else {
          skip = false;
          mode = 'full';
          reason = behind > 0 ? 'base_advanced' : 'head_changed';
          console.log(`--skip-test declined (${behind > 0 ? `${base} advanced by ${behind} commit(s) since the gate run` : `worktree tree changed since the gate run (${gateHead.slice(0, 7)} -> ${wtHead.slice(0, 7)})`}) — running the full verification instead.`);
        }
      }
      // 调用方此刻不许跑测试（编排器仍有任务在途：整合测试窗口要求静默）：门禁结论
      // 已失效的卡原样交回，等静默点再整合；免验证落钩（快捷路径 / 纯文档跳过）不受限。
      if (requireFastPath && mode === 'full') return { ...ctx, status: 'deferred', reason, behind };

      // 1) rebase onto the latest base so integration conflicts surface HERE, not on the base branch
      if (behind > 0) {
        console.log(`Rebasing ${branch} onto ${base} (${behind} new commit(s))...`);
        const r = spawnSync('git', ['rebase', base], { cwd: wtPath, stdio: 'inherit' });
        if (r.status !== 0) {
          // 没有未合并文件却停下 = 非冲突原因（如提交在基准上已被合入、重放后变空）：按冲突
          // 回炉只会给 worker 一份 0 个文件的回炉指令，空转到上限
          const nonConflictStop = () => ({ ...ctx, status: 'rebase_failed', behind });
          const conflicted = unmergedFiles(wtPath).length;
          if (conflicted === 0) return nonConflictStop();
          // rerere 已按既往解法把冲突全部自动解掉：暂存后续跑，不必回炉
          if (!continueRerereRebase(wtPath)) {
            // 续跑失败后现场未必还在最初那个冲突上（前一个提交被 rerere 解掉、停在下一个提交的
            // 冲突；或因非冲突原因停下）——清单以当前现场为准
            const files = unmergedFiles(wtPath);
            if (!rebaseInProgress(wtPath) || files.length === 0) return nonConflictStop();
            if (abortOnConflict) {
              try { gitInDir(wtPath, ['rebase', '--abort']); } catch { /* 还原失败：现场保留 */ }
            }
            return { ...ctx, status: 'conflict', files, behind };
          }
          console.log(`rerere 已按既往解法自动解决 ${conflicted} 个冲突文件，rebase 续跑完成。`);
        }
        // 锁内模式：同步 rebase 期间心跳同样停更（通常秒级，但卡顿超陈锁阈值就会被接管）——
        // 继续跑门禁/合并前先复查锁归属
        if (inLock) dieUnlessFinishLockOwned('git rebase', `finish ${taskId}`);
        // rebase 会丢弃已在上游的提交：复查零提交
        if (commitsAhead() === 0) die(zeroCommitMessage(taskId, branch, base, wtPath));
      } else {
        console.log(`${branch} is up to date with ${base}.`);
      }

      // 2) verification (testCmd from .dockmaster/workflow.json) inside the worktree — all green before delivery
      let verification = { ok: true, attempts: 0, verifyMs: 0, quietWaitMs: 0 };
      if (!skip) {
        if (!loadWorkflowConfig().testCmd) {
          console.log('No testCmd in .dockmaster/workflow.json; skipping the verification step.');
          mode = 'none';
        } else {
          verification = await runVerification(taskId, wtPath, { capture });
          if (!verification.ok) return { ...ctx, status: 'verification_failed', behind, ...verification };
          if (inLock) dieUnlessFinishLockOwned('验证', `finish ${taskId}`);
        }
      }
      const verifiedHead = gitInDir(wtPath, ['rev-parse', 'HEAD']).trim();

      // 3) landing — 持锁只做「复查 → merge → 清理」（秒级）
      if (!inLock) lockWaitMs += acquireFinishLock(taskId).waitMs;
      // 复查①：基准 tip 未变。变了 = ②验证的不是即将落钩的那棵树，结论作废，放锁重来
      if (git(['rev-parse', base]) !== baseTip) {
        if (attempt > INTEGRATE_CAS_ATTEMPTS + 2) {
          die(`${base} 在整合期间被持续外部推进（已重试 ${attempt} 次），无法确认合入的树经过验证——未合并。等基准分支稳定后重跑。`);
        }
        console.log(`${base} 在验证期间被推进（第 ${attempt} 次复查失效）——验证结论作废，重新同步验证…`);
        continue; // finally 放锁
      }
      // 复查②：分支 tip 未变。验证期间 worktree 被推进 = 验证的树不是要合的树
      const nowHead = gitInDir(wtPath, ['rev-parse', 'HEAD']).trim();
      if (nowHead !== verifiedHead) {
        die(`branch ${branch} was advanced during verification (${verifiedHead.slice(0, 7)} -> ${nowHead.slice(0, 7)}) — the verified tree is not the one about to merge. Nothing was merged; make sure nobody else is driving this worktree, then re-run.`);
      }
      dieIfMidMerge(`finish ${taskId}`);
      if (currentBranch() !== base) {
        die(`main repo is on branch "${currentBranch()}", but merge target is "${base}". ` +
          `Switch the main repo first: git checkout ${base} (commit or stash local changes).`);
      }
      // main checkout must be clean too: a dirty base branch makes the merge fail midway
      // (or entangle unrelated local edits in the conflict resolution). 只看已跟踪改动
      //（-uno）：未跟踪文件不参与合并、不会纠缠冲突。
      if (git(['status', '--porcelain', '--untracked-files=no'])) {
        die(`main repo (${base}) has uncommitted changes. Commit or stash them first:\n  git status --short`);
      }
      const message = mergeMsg || `Merge branch '${branch}'`;
      try {
        git(['merge', '--no-ff', branch, '-m', message]);
      } catch (e) {
        // A conflicted merge leaves the main checkout dangling in merging state (MERGE_HEAD):
        // abort to restore the pre-merge commit so the main checkout is clean for the retry,
        // then surface the conflict. Any other failure keeps the raw git error.
        let midMerge = false;
        try {
          midMerge = fs.existsSync(path.resolve(REPO_ROOT, git(['rev-parse', '--git-path', 'MERGE_HEAD'])));
        } catch { /* git unusable — fall through to the raw error below */ }
        if (midMerge) {
          try { git(['merge', '--abort']); } catch { /* 尽力而为：下方提示人工 abort */ }
          die(`merge of ${branch} into ${base} has conflicts (unexpected after a clean rebase — ${base} moved underneath). Re-run: node .dockmaster/scripts/feature-branch.mjs finish ${taskId}`);
        }
        die(`merge of ${branch} into ${base} failed (no merging state left behind — not a conflict):` + CRLF_N +
          `  ${[String(e.message).trim(), String(e.stderr ?? '').trim()].filter(Boolean).join(CRLF_N + '  ')}`);
      }
      const mergeCommit = git(['rev-parse', base]);
      console.log(`Merged ${branch} into ${base} (--no-ff).`);

      // 3b) hotfix 车道：修复已落主干，但生产分支还没有——落一张回合并欠条（TBD 主干先行
      // 纪律）。这里只记账 + 打命令，绝不自动改生产分支：补丁发布仍是人工动作。
      recordBackportAfterMerge(taskId, lane, base, mergeCommit,
        git(['rev-list', '--reverse', `${baseTip}..${verifiedHead}`]).split('\n').map((s) => s.trim()).filter(Boolean));

      const verify = { mode, reason, attempts: attempt, lock_wait_ms: lockWaitMs, verify_ms: verification.verifyMs, quiet_wait_ms: verification.quietWaitMs, behind_commits: behind };
      recordIntegrationVerify(taskId, verify);
      try { fs.rmSync(conflictRecordPath(taskId), { force: true }); } catch { /* 无既往冲突记录 */ }

      // cleanup — the merge already succeeded, so a cleanup failure must be reported as
      // such (not crash with a bare stack) and must be retryable via a plain finish re-run.
      const cleanupFails = cleanupTaskWorktree({ branch, wtPath });
      if (cleanupFails.length) {
        console.warn(`WARNING: merged ${branch} into ${base} successfully, but cleanup failed:` + CRLF_N + cleanupFails.map((m) => '  - ' + m).join(CRLF_N) + CRLF_N + lockHint(wtPath) + CRLF_N + `Re-run: node .dockmaster/scripts/feature-branch.mjs finish ${taskId}   (idempotent, finishes the cleanup)`);
        process.exitCode = 1;
      } else {
        console.log(`Cleaned up worktree ${wtPath} and branch ${branch}.`);
      }
      return { ...ctx, status: 'merged', mergeCommit, verify, attempts: attempt, lockWaitMs, cleanupFailed: cleanupFails.length > 0 };
    } finally {
      releaseFinishLock();
    }
  }
}

async function cmdFinish(taskId, args) {
  const skipTest = args.includes('--skip-test');
  // 编排器路径：冲突时还原分支（worker 在自己的会话里 rebase 解决）+ 捕获验证输出（返工 prompt 原料）
  const abortOnConflict = args.includes('--abort-on-conflict');
  const capture = args.includes('--capture-output');
  const msgIdx = args.indexOf('--message');
  const mergeMsg = msgIdx >= 0 ? args[msgIdx + 1] : undefined;
  const gateHead = process.env.ORCHESTRATOR_GATE_HEAD?.trim() || null;
  const r = await integrateTask(taskId, { skipTest, gateHead, abortOnConflict, capture, mergeMsg });
  if (r.status === 'gone') {
    // No worktree left but a task branch is still here — a previous finish died during
    // post-merge cleanup. Finish that cleanup instead of failing (idempotent re-run).
    const leftoverBranch = taskBranchFor(taskId);
    if (!leftoverBranch) die(`no worktree for task "${taskId}" (expected ${r.wtPath}). Run "start ${taskId}" first, or check "list".`);
    try {
      git(['branch', '-d', leftoverBranch]); // -d refuses to delete unmerged branches on its own
    } catch (e) {
      die(`no worktree for task "${taskId}", and deleting leftover branch ${leftoverBranch} failed (likely unmerged):` + CRLF_N + `  ${String(e.message).trim()}`);
    }
    const shellFail = removeWorktreeDir(r.wtPath);
    if (shellFail) console.warn(`WARNING: could not remove leftover directory ${r.wtPath}: ${shellFail}`);
    console.log(`Worktree already gone; deleted leftover branch ${leftoverBranch}. Cleanup complete.`);
    return;
  }
  if (r.status === 'conflict' || r.status === 'rebase_failed') {
    const files = r.files ?? [];
    const record = r.status === 'conflict'
      ? writeConflictRecord({ taskId, stage: 'finish', files, base: r.base, branch: r.branch, behind: r.behind })
      : null;
    if (record) die(conflictMessage(taskId, { ...r, files }, record), EXIT_CONFLICT);
    die(`rebase of ${r.branch} onto ${r.base} stopped for a non-conflict reason — the worktree is left as git left it. Inspect inside ${r.wtPath}:\n  git status\n  git rebase --abort   # 放弃本次 rebase还原分支\nthen re-run: node .dockmaster/scripts/feature-branch.mjs finish ${taskId}`);
  }
  if (r.status === 'verification_failed') {
    const tail = String(r.output ?? '').split('\n').slice(-200).join('\n');
    die(verificationFailedMessage(r) + (tail ? `${CRLF_N}  失败输出（尾部 200 行）：${CRLF_N}${tail}` : ''), EXIT_VERIFY_FAILED);
  }
  if (r.status !== 'merged') die(`unexpected integration status "${r.status}" for task "${taskId}".`);
  if (!r.cleanupFailed) settleCardAfterFinish(taskId);
}

// —— 回合并（backport）：hotfix 车道的收尾动作 ——
// 纪律：修复必须已经落在 baseBranch（finish 保证），本命令只把同一批提交拣选到生产分支
// 并复跑门禁。不 push / 不 tag（发布永远人工）。冲突或门禁红一律回滚生产分支，不留半截。
async function cmdBackport(taskId, args) {
  const dryRun = args.includes('--dry-run');
  const skipTest = args.includes('--skip-test');
  const file = backportObligationPath(taskId);
  if (!fs.existsSync(file)) {
    die(`没有 "${taskId}" 的回合并欠条（${file}）。\n  欠条由 kind: hotfix 的卡在 finish 成功后自动生成；先确认卡面 kind，再 finish。普通 feature/chore/spike 车道不需要回合并。`);
  }
  let ob;
  try { ob = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { die(`回合并欠条损坏：${file}：${String(e.message)}`); }
  const cfg = loadWorkflowConfig();
  const production = String(ob.production || cfg.productionBranch || 'main').trim();
  const base = String(ob.base || baseBranch()).trim();
  dieIfBaseMissing(base);
  if (!production || production === base) die(`回合并目标无效：生产分支 "${production}" 与基准分支 "${base}" 相同——本项目不需要 backport（修 workflow.json 的 productionBranch）。`);
  if (!hasLocalBranch(production)) die(`生产分支 "${production}" 不存在（workflow.json 的 productionBranch）。`);
  const commits = Array.isArray(ob.commits) ? ob.commits.filter(Boolean) : [];
  if (!commits.length) die(`回合并欠条没有提交清单（commits 为空）：${file}\n  多为 finish 时分支无独立提交；请人工核对后重做该 hotfix。`);
  if (ob.status === 'done') {
    console.log(`"${taskId}" 已回合并到 ${production}（${ob.applied_at ?? '时间未知'}）。重复执行无动作，如需重发请走新的 hotfix 卡。`);
    return;
  }

  console.log(`回合并计划：${taskId} → ${production}（${commits.length} 个提交）`);
  for (const c of commits) {
    let subject = c;
    try { subject = git(['log', '-1', '--format=%h %s', c]); } catch { /* 提交可能已被回收，原样显示 */ }
    console.log(`  cherry-pick ${subject}`);
  }
  if (dryRun) { console.log('\n（--dry-run：只列计划，未改动任何分支）'); return; }

  // backport 与 finish/queue 同样会变异主检出（切分支 + cherry-pick + 门禁），必须同持
  // .finish.lock 串行化（2026-12-11 TOCTOU 收口）：否则并发 finish 通过分支检查后、
  // merge 执行前的窄窗口里，本命令把 HEAD 切到生产分支，finish 的 merge 会静默落到
  // 错误分支。锁覆盖整个 backport 生命周期，进程退出时由 exit handler 清理（与 finish 同款）。
  acquireFinishLock(`backport-${taskId}`);
  dieIfMidMerge('backport');
  const orig = currentBranch();
  if (git(['status', '--porcelain', '--untracked-files=no'])) {
    die(`主检出不干净（${orig} 有未提交改动）。先提交或 stash，再重跑 backport。`);
  }
  const prodBefore = git(['rev-parse', production]);
  console.log(`\n切到 ${production}（原分支 ${orig}）…`);
  const restore = () => { try { git(['checkout', orig]); } catch { console.warn(`WARNING: 切回 ${orig} 失败，请手动 git checkout ${orig}`); } };
  try {
    git(['checkout', production]);
  } catch (e) {
    die(`切到 ${production} 失败：${String(e.message).trim()}`);
  }

  for (const sha of commits) {
    const r = spawnSync('git', ['cherry-pick', '-x', sha], { cwd: REPO_ROOT, stdio: 'inherit' });
    if (r.status === 0) continue;
    // 空拣选（补丁已在生产分支上 = 幂等重跑）：git 留下 CHERRY_PICK_HEAD 但工作树干净。
    // 不能用 --empty=drop（Windows 发行版 git 2.42 尚未支持该开关，会直接 usage 退出）。
    let midPick = false;
    try { midPick = Boolean(git(['rev-parse', '--verify', '--quiet', 'CHERRY_PICK_HEAD'])); } catch { midPick = false; }
    if (midPick && !git(['status', '--porcelain', '--untracked-files=no'])) {
      console.warn(`提交 ${sha.slice(0, 7)} 的补丁已在 ${production} 上（空拣选），跳过。`);
      try { git(['cherry-pick', '--quit']); } catch { /* 尽力而为 */ }
      continue;
    }
    try { git(['cherry-pick', '--abort']); } catch { /* 无进行中的 pick：尽力而为 */ }
    try { git(['reset', '--hard', prodBefore]); } catch { /* 尽力而为 */ }
    restore();
    die(`cherry-pick ${sha.slice(0, 7)} 到 ${production} 有冲突，已回滚到 ${prodBefore.slice(0, 7)}。\n  处理方式：回到主干把修复做得更小更容易搬（推荐），或人工在 ${production} 上拣选解决后自行发布。`);
  }

  if (!skipTest) {
    const testCmds = loadWorkflowConfig().testCmd ?? [];
    if (!testCmds.length) {
      console.log('（workflow.json 未配置 testCmd：本次只做 cherry-pick，未验证）');
    } else {
      for (const cmd of testCmds) {
        console.log(`在 ${production} 上验证：${cmd}`);
        const t = await runCmd(cmd, REPO_ROOT, finishTestTimeoutMs(), { inherit: true });
        if (!t.ok) {
          try { git(['reset', '--hard', prodBefore]); } catch { /* 尽力而为 */ }
          restore();
          die(`回合并验证失败（"${cmd}"），已把 ${production} 回滚到 ${prodBefore.slice(0, 7)}。修好主干后重跑 backport。`);
        }
      }
    }
  }

  const appliedAt = new Date().toISOString();
  const headAfter = git(['rev-parse', production]);
  writeJsonAtomic(file, {
    ...ob,
    production,
    commits,
    status: 'done',
    applied_at: appliedAt,
    production_head: headAfter,
    attempts: [...(Array.isArray(ob.attempts) ? ob.attempts : []), { at: appliedAt, from: prodBefore, to: headAfter, ok: true }],
  });
  try { appendEvent(logDir(REPO_ROOT, taskId), 'backport_applied', { production, from: prodBefore, to: headAfter, commits: commits.length }); } catch { /* 尽力而为 */ }
  restore();
  console.log(`\n已回合并 ${commits.length} 个提交到 ${production}（${prodBefore.slice(0, 7)} → ${headAfter.slice(0, 7)}），门禁${skipTest ? '已跳过' : '全绿'}。`);
  console.log('发布仍是人工动作（确认后）：');
  console.log(`  git checkout ${production} && git tag -a vX.Y.Z -m "vX.Y.Z"`);
  console.log(`  <envPrefix>_ALLOW_RELEASE=1 git push origin ${production}`);
  console.log(`  <envPrefix>_ALLOW_RELEASE=1 git push origin vX.Y.Z`);
  console.log(`已切回 ${orig}；欠条：${file}`);
}

// —— 批量整合（合并队列 queue / 合并列车 train 共用）——
// 做法不变：临时集成分支上按顺序 --no-ff 合并全部候选 → 跑**一次** testCmd → 全绿才按同一
// 顺序回放到基准分支。2026-12-12 重构两处（此前队头阻塞 + 线性缩批）：
//   · 冲突隔离——第 i 个候选与链冲突时只隔离它，继续验其余。此前缩批到 i 个，i 之后全部
//     落车；下一轮冲突卡排在队首又让整批判无绿退出，后面的卡再也进不了队列。
//   · 红批定位——合并后门禁红则退回**逐张整合**（各自 rebase / 验证 / 落钩），谁在自己
//     即将落钩的树上红谁回炉。此前每次只减一个队尾并重跑全量，最坏 N 轮。
// 验证在锁外进行；回放前持锁复查「基准 tip 与各分支 tip 均未变」（合入的必须是验证过的
// 那棵树），变了整批作废重新组批，连续失效退回逐张。
const QUEUE_WORKTREE = path.join(WORKTREES_DIR, '.merge-queue');
let queueWorktreeLive = false; // 本进程建了批验现场且还没撤（进程退出兜底据此清理）

/** 未提交改动（排除 worktree 本地的 NOTES.md——交接文档永不入库，不算待提交产出）。 */
function dirtyExceptNotes(dir) {
  return gitInDir(dir, ['status', '--porcelain'])
    .split('\n')
    .filter((line) => line.trim() && !/NOTES\.md$/.test(line.trim()))
    .join('\n');
}

/** onlyIds：只收这些任务（合并列车按编排器点名整合）；缺省扫全部任务 worktree（合并队列）。
 *  lockOwnerPid：整合方自己持有的任务锁不算「有 agent 在跑」（合并列车由 drain 父进程持各卡任务锁）。 */
function collectQueueCandidates({ onlyIds = null, lockOwnerPid = null } = {}) {
  const base = baseBranch();
  dieIfBaseMissing(base);
  const candidates = [];
  const skipped = [];
  for (const t of listWorktrees()) {
    if (samePath(t.path, QUEUE_WORKTREE)) continue;
    const parsed = parseTaskBranch(t.branch);
    if (!parsed) continue;
    const id = parsed.taskId;
    if (onlyIds && !onlyIds.has(id)) continue;
    // 等合并列车的卡（最新裁决 merge_ready）归列车整合：队列抢了它，列车下轮回放会撞上已删的分支
    if (!onlyIds && awaitingMergeTrain(id)) { skipped.push({ id, lane: parsed.kind, reason: '等合并列车整合（merge_ready）' }); continue; }
    const taskLock = readTaskLock(REPO_ROOT, id);
    if (taskLockLooksLive(taskLock) && taskLock?.pid !== lockOwnerPid) { skipped.push({ id, lane: parsed.kind, reason: '任务锁存活（疑似有 agent 在跑）' }); continue; }
    // 卡在 running/ 是队列的合法候选态：agent 停工后、合入前，卡一直停在 running/，
    // 由 finish/queue 的合并动作落 merged/——硬跳过会卡死编排器闭环。但任务锁只在
    // 认领窗口持有、开发期不持锁，锁检查查不到在岗 agent，因此只**标注警示**不跳过
    // （与 list 的 [claimed] 同口径），由跑 queue 的人确认在岗 agent 确已停工。
    let claimed = false;
    try { claimed = queueCardOf(id)?.state === 'running'; } catch { claimed = false; }
    if (dirtyExceptNotes(t.path)) { skipped.push({ id, lane: parsed.kind, reason: 'worktree 有未提交改动' }); continue; }
    const ahead = Number(git(['rev-list', '--count', `${base}..${t.branch}`])) || 0;
    const tip = git(['rev-parse', t.branch]);
    // 零提交：多半是 worker 漏提交，跳过留人核对；但分支已被别的整合合入（合完分支 / worktree
    // 没清）的照常入队——没有可合入的东西，走整合入口只是为了补完清理
    if (ahead === 0 && !mergeCommitOfBranch(REPO_ROOT, t.branch, base)) { skipped.push({ id, lane: parsed.kind, reason: '相对基准分支零提交（多半漏提交）' }); continue; }
    candidates.push({ id, lane: parsed.kind, branch: t.branch, wtPath: t.path, ahead, tip, claimed });
  }
  candidates.sort((a, b) => laneRank(a.lane) - laneRank(b.lane) || a.id.localeCompare(b.id));
  return { candidates, skipped, base };
}

/** 撤批验现场并放现场锁。顺序不能反：先放锁再撤现场，撤掉的可能是下一位刚建好的现场。 */
function closeQueueWorktree() {
  if (batchLock.owned()) removeQueueWorktree();
  batchLock.release();
}

function removeQueueWorktree() {
  queueWorktreeLive = false;
  try {
    if (listWorktrees().some((t) => samePath(t.path, QUEUE_WORKTREE))) {
      git(['worktree', 'remove', '--force', QUEUE_WORKTREE]);
    }
  } catch { /* 尽力而为 */ }
  removeWorktreeDir(QUEUE_WORKTREE);
  try { git(['worktree', 'prune']); } catch { /* 尽力而为 */ }
}

/** 分支当前 tip；分支已不在（多半被别处合并并清理）返回 null。 */
function branchTip(branch) {
  const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`], { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** 这张卡是否在等合并列车整合（卡在 awaiting-human/ 且最新裁决是 merge_ready）。 */
function awaitingMergeTrain(taskId) {
  try {
    return queueCardOf(taskId)?.state === 'awaiting-human' && mergeReadyDecision(readEvents(logDir(REPO_ROOT, taskId))) !== null;
  } catch {
    return false;
  }
}

/** 批验现场当前的 HEAD；现场已不在（被撤 / 被重建）返回 null。 */
function scratchTip() {
  const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: QUEUE_WORKTREE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * 建批验用的临时集成分支 worktree（先撤旧现场），并跑一遍 setupCmd——它和 start 新建的 worktree
 * 一样是光秃的检出：宿主要装依赖才跑得起门禁，不装则批验必红（白跑一轮门禁再退回逐张）。
 * 返回 false = setup 没成功（失败或超时）：调用方直接退回逐张（各卡 worktree 在 start 时已装过）。
 * 调用方必须已持有批验现场锁（batchLock）：这里会撤掉现场的上一任。
 */
async function openQueueWorktree(baseTip) {
  removeQueueWorktree();
  git(['worktree', 'add', '--detach', QUEUE_WORKTREE, baseTip]);
  queueWorktreeLive = true;
  const cfg = loadWorkflowConfig();
  if (!cfg.testCmd?.length) return true; // 没有验证命令：批验现场用不上依赖
  for (const cmd of cfg.setupCmd ?? []) {
    console.log(`Running setup inside the batch worktree: ${cmd}`);
    // 有超时、按进程树收割（同验证命令）：批验现场是在 drain 父进程的整合窗口里建的，
    // setup 挂住会让整个并发 drain 停摆到外层预算
    const t = await runCmd(cmd, QUEUE_WORKTREE, finishTestTimeoutMs(), { inherit: true });
    if (!t.ok) {
      console.log(`  批验现场的 setup 未成功${t.timedOut ? '（超时）' : ''}：${cmd}`);
      return false;
    }
  }
  return true;
}

/**
 * 把一张候选回放到基准分支（主检出；调用方持整合锁）。与建链同款：rerere 已按既往解法解掉的
 * 冲突暂存后提交（合并标题取 MERGE_MSG，与干净合并一致）。其余失败先把主检出还原——留在
 * merge 态会让后续 finish / queue 全被「mid-merge」挡住，die 文案给的出路就全走不通了。
 * landedCount：这一张之前已落钩的张数（报错用）。
 */
function replayMergeIntoBase(c, base, landedCount) {
  let error = null;
  try {
    git(['merge', '--no-ff', c.branch, '-m', `Merge branch '${c.branch}'`]);
    return;
  } catch (e) {
    error = e;
  }
  const files = unmergedFiles(REPO_ROOT);
  if (files.length > 0 && rerereResolvedAll(REPO_ROOT)) {
    try {
      git(['add', '--', ...files]);
      git(['commit', '--no-edit']);
      return;
    } catch (e) {
      error = e;
    }
  }
  let restored = false;
  if (fs.existsSync(mergeHeadPath())) {
    try {
      git(['merge', '--abort']);
      restored = true;
    } catch { /* 还原失败：下方 die 留现场交人 */ }
  }
  die(`队列回放合并 ${c.branch} 失败（前 ${landedCount} 个已落 ${base}）：` + CRLF_N +
    `  ${[String(error?.message).trim(), String(error?.stderr ?? '').trim()].filter(Boolean).join(CRLF_N + '  ')}` + CRLF_N +
    (restored ? `  主检出已还原到回放这一张之前（merge --abort）。${CRLF_N}` : '') +
    `  剩余任务留在 worktree 中，逐个 finish 即可。`);
}

/**
 * 批量整合核心：建链 → 一次门禁 → 持锁复查后回放；红则退回逐张。
 * candidates：[{ id, lane, branch, wtPath }]（已排序）；gateHeads：id → 门禁验证过的分支
 * head（逐张整合时判快捷路径）；onResult：每张卡定局即回调（合并列车据此增量落结果文件——
 * 中途 die 时已合并的卡不丢账）。
 * 返回 Map<id, result>：integrateTask 的结果、{ status: 'conflict', stage: 'batch', files }
 * （与基准/前序候选冲突被隔离）、{ status: 'gone' }（分支已不在）。每个候选必有结果。
 * 锁纪律（两把锁，见 createWorktreeLock 头注）：
 *   · 批验现场锁罩「建现场 → 验证 → 回放」全程——现场是固定路径，验证又在整合锁之外进行；
 *     拿着它期间凡是同步的长动作（撤 / 建现场、建链、等整合锁）都会让它的心跳停更，过了陈锁
 *     阈值就会被别的批接管——每段长动作之后都要复查归属，不归自己就不碰现场；
 *   · 整合锁只罩「复查 → 回放合并」（秒级）：逐张回退在放锁之后才跑（逐张整合自己要拿这把
 *     锁，持着批锁去调它会和自己的锁对撞），worktree 清理也挪到放锁之后（删目录可能很慢）。
 */
async function integrateBatch(candidates, { base, gateHeads = new Map(), batchId, capture = false, onResult = null }) {
  const results = new Map();
  const settle = (c, r) => {
    results.set(c.id, { id: c.id, lane: c.lane, base, ...r });
    if (onResult) onResult(results.get(c.id));
  };
  // 合并已成事实、只差清 worktree 的卡：清理在两把锁之外做（先按「已合并、待清理」记账，
  // 中途 die 时已合并的卡不丢账）
  const pendingCleanup = [];
  const finishCleanup = (c) => {
    const cleanupFails = cleanupTaskWorktree({ branch: c.branch, wtPath: c.wtPath, force: true });
    if (!cleanupFails.length) {
      settle(c, { ...results.get(c.id), cleanupPending: false });
      return;
    }
    console.warn(`WARNING: ${c.id} 已合并，但清理失败：` + CRLF_N + cleanupFails.map((m) => `    - ${m}`).join(CRLF_N) + CRLF_N +
      `  手动收尾：git worktree remove --force "${c.wtPath}" && git branch -d ${c.branch}`);
    settle(c, { ...results.get(c.id), cleanupFailed: true, cleanupPending: false, cleanupFails });
  };
  const oneByOne = async (list, why) => {
    console.log(why);
    // 批验现场撤掉、现场锁放掉：逐张整合各自在自己的 worktree 里走三段式（只拿整合锁）
    closeQueueWorktree();
    for (const c of list) {
      console.log(`  → 逐张整合 ${c.id}`);
      settle(c, await integrateTask(c.id, { gateHead: gateHeads.get(c.id) ?? null, abortOnConflict: true, capture }));
    }
  };
  // 现场锁被接管后的善后：先等接管者用完、拿回现场锁（这之前不动现场），再决定重新组批还是退回逐张。
  // 重新组批计入次数上限——每次被接管都要求一段超过陈锁阈值的停顿，但次数仍须有界
  let scratchLosses = 0;
  const requeueAfterLoss = async (list) => {
    batchLock.acquire(batchId);
    if (scratchLosses < INTEGRATE_CAS_ATTEMPTS - 1) {
      scratchLosses += 1;
      return true;
    }
    await oneByOne(list, '  批验现场锁连续被接管——退回逐张整合…');
    return false;
  };
  // 现场是固定路径、建链与验证又都在整合锁之外：先拿现场锁，同一时间只让一个批量整合动它——
  // 否则后到的会先拆掉前一个正在验证的现场，而回放前的复查只比基准与分支 tip，看不出来
  batchLock.acquire(batchId);
  try {
    for (let attempt = 1; ; attempt++) {
      const baseTip = git(['rev-parse', base]);
      const todo = candidates.filter((c) => !results.has(c.id));
      if (!(await openQueueWorktree(baseTip))) {
        await oneByOne(todo, '  ⚠ 批验现场的环境准备（setupCmd）失败——不浪费一轮门禁，直接退回逐张整合');
        return results;
      }
      const chain = [];
      for (const c of todo) {
        const tip = branchTip(c.branch);
        if (tip === null) {
          // 别处已合并并清理（并发的 finish / 合并队列）：不是冲突，也不必回炉
          console.log(`  ✗ ${c.branch} 已不在（多半已被别处合并并清理）——跳过`);
          settle(c, { status: 'gone', reason: '分支已不在（多半已被别处合并并清理）' });
          continue;
        }
        const mergedBy = mergeCommitOfBranch(REPO_ROOT, c.branch, base);
        if (mergedBy) {
          // 别处已合入、分支与 worktree 没清干净：没有可合入的东西，按已合并收尾（清理在放锁之后）
          console.log(`  ○ ${c.branch} 已被别的整合合入 ${base}（合并提交 ${mergedBy.slice(0, 7)}）——按已合并收尾，补完清理`);
          recordIntegrationVerify(c.id, { mode: 'none', reason: 'already_merged', batch: batchId, batch_size: null, position: null, lock_wait_ms: 0, verify_ms: 0, quiet_wait_ms: 0 });
          try { fs.rmSync(conflictRecordPath(c.id), { force: true }); } catch { /* 无既往冲突记录 */ }
          settle(c, { status: 'merged', mergeCommit: mergedBy, alreadyMerged: true, batch: batchId, position: null, cleanupFailed: false, cleanupPending: true });
          pendingCleanup.push(c);
          continue;
        }
        let ok = spawnSync('git', ['merge', '--no-ff', c.branch, '-m', `Merge branch '${c.branch}'`], { cwd: QUEUE_WORKTREE, stdio: ['ignore', 'pipe', 'pipe'] }).status === 0;
        if (!ok) {
          // rerere 已按既往解法自动解掉的冲突：暂存后提交，这一张不必隔离
          const files = unmergedFiles(QUEUE_WORKTREE);
          if (files.length > 0 && rerereResolvedAll(QUEUE_WORKTREE)) {
            try {
              gitInDir(QUEUE_WORKTREE, ['add', '--', ...files]);
              gitInDir(QUEUE_WORKTREE, ['commit', '--no-edit']);
              ok = true;
            } catch { ok = false; }
          }
          if (!ok) {
            const files = unmergedFiles(QUEUE_WORKTREE);
            try { spawnSync('git', ['merge', '--abort'], { cwd: QUEUE_WORKTREE, stdio: 'ignore' }); } catch { /* 尽力而为 */ }
            console.log(`  ✗ ${c.branch} 与基准或前序候选冲突（${files.length} 个文件）——隔离，继续验其余`);
            settle(c, { status: 'conflict', stage: 'batch', files });
            continue;
          }
        }
        // chainCommit / chainTree：这一张并入后批验现场的提交与树——回放时逐张比对树，落到基准上的
        // 必须就是这里验证过的那棵
        chain.push({
          ...c,
          mergedTip: gitInDir(QUEUE_WORKTREE, ['rev-parse', 'HEAD^2']).trim(),
          chainCommit: gitInDir(QUEUE_WORKTREE, ['rev-parse', 'HEAD']).trim(),
          chainTree: gitInDir(QUEUE_WORKTREE, ['rev-parse', 'HEAD^{tree}']).trim(),
        });
      }
      // 撤 / 建现场与建链是同步的（现场锁心跳停更）：建完先确认现场锁还在自己手里，
      // 丢了就不在这个（已归别人的）现场里跑验证
      if (!batchLock.owned()) {
        console.log('  建批验现场期间批验现场锁被接管——本批作废，重新排队。');
        if (await requeueAfterLoss(chain.length ? chain : todo)) continue;
        return results;
      }
      if (!chain.length) return results;
      console.log(`\n验证 ${chain.length} 个候选（合并后跑一次门禁）…`);
      const chainTip = scratchTip(); // 这一批验证的是哪棵树
      const verification = await runVerification('merge-batch', QUEUE_WORKTREE, { capture });
      if (!verification.ok) {
        await oneByOne(chain, `  ✗ 合并后门禁失败（${verification.failedCmd}）——退回逐张整合定位元凶`);
        return results;
      }
      const lock = acquireFinishLock(batchId);
      // 等整合锁是同步等待（事件循环冻结、现场锁心跳停更）：等得超过陈锁阈值，现场锁会被别的批
      // 接管、现场归它用——本批的验证结果作废，且在重新拿到现场锁之前不得再动现场
      const lostScratch = !batchLock.owned();
      let landed = false;
      try {
        if (lostScratch) {
          console.log('  等整合锁期间批验现场锁被接管——本批验证结果作废，重新组批验证…');
        } else {
          // 回放前复查：验证（合并进临时集成分支 + 门禁）与回放（合入基准分支）之间，基准或
          // 候选分支可能被推进——git merge 回放的是当前 tip，不是验证过的那棵树。宁可整批
          // 作废也不合入从未被验证过的提交（业界 merge queue 同款保守口径）。批验现场本身也复查：
          // 验证结束时它必须还是验证的那棵树。
          const stale = branchTip(base) !== baseTip || chain.some((c) => branchTip(c.branch) !== c.mergedTip) || scratchTip() !== chainTip;
          if (stale) {
            if (attempt < INTEGRATE_CAS_ATTEMPTS) {
              console.log(`  基准、候选分支或批验现场在验证期间被改动——本批验证结果作废，重新组批验证（第 ${attempt} 次）…`);
            }
          } else {
            dieIfMidMerge('merge batch');
            if (currentBranch() !== base) {
              die(`main repo is on branch "${currentBranch()}", but merge target is "${base}". Switch the main repo first: git checkout ${base} (commit or stash local changes).`);
            }
            if (git(['status', '--porcelain', '--untracked-files=no'])) {
              die(`main repo (${base}) has uncommitted changes. Commit or stash them first:\n  git status --short`);
            }
            console.log(`\n✓ ${chain.length} 个候选合并后门禁全绿，开始回放合并…`);
            for (let i = 0; i < chain.length; i++) {
              const c = chain[i];
              // 回放逐张进行：前一张若耗时超陈锁阈值，整合锁可能已被等锁者接管——每张落钩前复查归属
              dieUnlessFinishLockOwned('merge batch replay', 'queue   # 剩余任务留在 worktree 中，也可逐张 finish');
              const commits = requiresBackport(c.lane)
                ? git(['rev-list', '--reverse', `${baseTip}..${c.branch}`]).split('\n').map((s) => s.trim()).filter(Boolean)
                : [];
              replayMergeIntoBase(c, base, i);
              const mergeCommit = git(['rev-parse', base]);
              if (git(['rev-parse', 'HEAD^{tree}']) !== c.chainTree) {
                // 合并提交已经落下、无法安全回退（别人可能已在它之上构建）：停在这里并大声报出来
                die(`队列回放合并 ${c.branch} 落到 ${base} 的树与批验验证过的树不一致（前 ${i} 个已落 ${base}；本张合并提交 ${mergeCommit.slice(0, 7)}）。` + CRLF_N +
                  `  合入的树必须是验证过的那棵——立即人工核对：git show --stat ${mergeCommit}` + CRLF_N +
                  `  剩余任务留在 worktree 中，核对清楚前不要继续回放。`);
              }
              recordBackportAfterMerge(c.id, c.lane, base, mergeCommit, commits);
              recordIntegrationVerify(c.id, { mode: 'batch', batch: batchId, batch_size: chain.length, position: i + 1, lock_wait_ms: lock.waitMs, verify_ms: verification.verifyMs, quiet_wait_ms: verification.quietWaitMs });
              try { fs.rmSync(conflictRecordPath(c.id), { force: true }); } catch { /* 无既往冲突记录 */ }
              console.log(`Merged ${c.branch} into ${base} (batch ${i + 1}/${chain.length}, --no-ff).`);
              // 先记账（中途 die 时已合并的卡不丢账），清理结果放锁之后补
              settle(c, { status: 'merged', mergeCommit, batch: batchId, position: i + 1, cleanupFailed: false, cleanupPending: true });
            }
            landed = true;
          }
        }
      } finally {
        releaseFinishLock();
      }
      if (landed) {
        pendingCleanup.push(...chain);
        return results;
      }
      if (lostScratch) {
        if (await requeueAfterLoss(chain)) continue;
        return results;
      }
      if (attempt < INTEGRATE_CAS_ATTEMPTS) continue;
      await oneByOne(chain, '  连续失效——退回逐张整合…');
      return results;
    }
  } finally {
    closeQueueWorktree();
    // 清理在两把锁之外做：删 worktree 可能很慢（装过依赖的目录成千上万个文件）
    for (const c of pendingCleanup) finishCleanup(c);
  }
}

/** 合并队列的落位：合并且清理成功的卡归位（认领卡 running → merged），其余留现场。 */
function settleQueueResults(results, batchId) {
  const merged = [];
  const stuck = [];
  for (const r of results.values()) {
    if (r.status !== 'merged') { stuck.push(r); continue; }
    merged.push(r.id);
    try { appendEvent(logDir(REPO_ROOT, r.id), 'merge_queue_merged', { batch: batchId, position: r.position ?? null, lane: r.lane ?? null, merge_commit: r.mergeCommit }); } catch { /* 尽力而为 */ }
    if (r.cleanupFailed) console.warn(`WARNING: ${r.id} 已合并，但清理失败：` + CRLF_N + (r.cleanupFails ?? []).map((m) => `  - ${m}`).join(CRLF_N));
    else settleCardAfterFinish(r.id);
  }
  console.log(`\n合并队列完成（${batchId}）：合并 ${merged.length} 个${stuck.length ? `，隔离/回炉 ${stuck.length} 个` : ''}。`);
  for (const r of stuck) {
    if (r.status === 'conflict') console.log(`  隔离 ${r.id}（${r.lane ?? 'feature'}）：与基准或前序候选冲突——单独 finish ${r.id} 定位`);
    else if (r.status === 'gone') console.log(`  已不在 ${r.id}（${r.lane ?? 'feature'}）：${r.reason ?? 'worktree / 分支已不在'}——卡位若还停在 running/，核对：node .dockmaster/scripts/orchestrator.mjs reconcile --fix-states`);
    else console.log(`  回炉 ${r.id}（${r.lane ?? 'feature'}）：整合验证未通过（${r.status}）——回 worktree 修复后单独 finish ${r.id}`);
  }
  return { merged, stuck };
}

async function cmdQueue(args) {
  const dryRun = args.includes('--dry-run');
  const limitIdx = args.indexOf('--limit');
  const limit = limitIdx >= 0 ? Math.max(1, Number.parseInt(args[limitIdx + 1], 10) || 10) : 10;
  const { candidates: all, skipped, base } = collectQueueCandidates();
  const candidates = all.slice(0, limit);
  if (!candidates.length) {
    console.log('没有可合并的任务（在跑 / 有未提交改动 / 零提交）。');
    for (const s of skipped) console.log(`  跳过 ${s.id}（${s.lane}）：${s.reason}`);
    return;
  }
  console.log(`合并队列（基于 ${base}）：${candidates.length} 个候选`);
  candidates.forEach((c, i) => console.log(`  ${i + 1}. ${c.id}（${c.lane}，${c.ahead} 个提交${c.claimed ? '，卡 running/·确认在岗 agent 已停工' : ''}）-> ${c.branch}`));
  for (const s of skipped) console.log(`  - 跳过 ${s.id}（${s.lane}）：${s.reason}`);
  if (dryRun) { console.log('\n（--dry-run：只列计划，未合并）'); return; }

  dieIfMidMerge('queue');
  if (currentBranch() !== base) die(`主检出不在 "${base}"（当前 ${currentBranch()}）——合并队列要求主检出停在基准分支。`);
  if (git(['status', '--porcelain', '--untracked-files=no'])) die('主检出不干净（有未提交改动）——合并队列要求干净工作树。');
  // 2026-12-12：不再因「存在活跃编排器任务锁」拒绝启动——验证在锁外、撞窗由
  // runVerification 等静默处理（此前整条队列直接退出，编排器一跑人工侧就合不了）。
  const batchId = `mq-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`;
  const results = candidates.length === 1
    ? new Map([[candidates[0].id, { lane: candidates[0].lane, base, ...await integrateTask(candidates[0].id, { abortOnConflict: true }) }]])
    : await integrateBatch(candidates, { base, batchId });
  settleQueueResults(results, batchId);
}

/**
 * 合并列车（编排器 drain 父进程的整合入口）：整合点名的任务卡，结果写 JSON 文件；**不动卡**
 * （卡的落位归编排器状态机）。单张走 integrateTask（门禁结论仍有效时免验证落钩）；多张走
 * integrateBatch（一次门禁验一批）。逐卡结果一定局就落盘——中途 die 时已定局的卡不丢账；
 * 一张都没定局就 die 时不产生文件，调用方按「未取得结果」处理（卡仍是就绪态）。
 *   node .dockmaster/scripts/feature-branch.mjs train --result <file> [--gate <id>=<sha>]...
 *        [--fast-path-only] [--lock-owner-pid <pid>] <task-id>...
 * --fast-path-only：调用方仍有任务在途（整合测试要求编排器静默）——门禁结论已失效、
 * 需要重测的卡原样交回（deferred），只做免验证落钩。
 * --lock-owner-pid：调用方持有本批各卡任务锁的进程 pid——这些锁不算「有 agent 在跑」。
 */
async function cmdTrain(args) {
  const ids = [];
  const gateHeads = new Map();
  let resultFile = null;
  let fastPathOnly = false;
  let lockOwnerPid = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--result') resultFile = args[++i];
    else if (a === '--fast-path-only') fastPathOnly = true;
    else if (a === '--lock-owner-pid') lockOwnerPid = Number.parseInt(args[++i], 10) || null;
    else if (a === '--gate') {
      const eq = String(args[++i] ?? '').indexOf('=');
      if (eq > 0) gateHeads.set(String(args[i]).slice(0, eq), String(args[i]).slice(eq + 1));
    } else if (a) ids.push(sanitizeTaskId(a));
  }
  if (!resultFile || !ids.length) die('用法：node .dockmaster/scripts/feature-branch.mjs train --result <file> [--gate <id>=<sha>]... [--fast-path-only] <task-id>...');
  const base = baseBranch();
  dieIfBaseMissing(base);
  const out = { batch: `mq-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`, base, fast_path_only: fastPathOnly, results: [] };
  const record = (r) => {
    const tail = String(r.output ?? '').split('\n').slice(-200).join('\n');
    const row = {
      id: r.id,
      status: r.status,
      lane: r.lane ?? null,
      reason: r.reason ?? null,
      merge_commit: r.mergeCommit ?? null,
      behind_commits: r.behind ?? null,
      failed_cmd: r.failedCmd ?? null,
      files: r.files ?? [],
      batch: r.batch ?? null,
      position: r.position ?? null,
      cleanup_failed: r.cleanupFailed === true,
      cleanup_pending: r.cleanupPending === true,
      already_merged: r.alreadyMerged === true,
      output_tail: tail || null,
    };
    // 同一张卡可能记两次（批量回放先记「已合并、待清理」，清理结果在放锁之后补）：按 id 覆盖，
    // 结果文件里一张卡一行、永远是最新状态
    const at = out.results.findIndex((x) => x.id === r.id);
    if (at >= 0) out.results[at] = row;
    else out.results.push(row);
    writeJsonAtomic(resultFile, out);
  };
  const { candidates, skipped } = collectQueueCandidates({ onlyIds: new Set(ids), lockOwnerPid });
  for (const s of skipped) record({ id: s.id, status: 'skipped', lane: s.lane, reason: s.reason });
  // 本批各卡的任务锁由调用方（drain 父进程）持有：撞窗静默判定必须排除它们，否则整合测试
  // 会等自己的锁「静默」直到超时
  integrationQuietExcludeIds = candidates.map((c) => c.id);
  for (const id of ids) {
    if (!candidates.some((c) => c.id === id) && !skipped.some((s) => s.id === id)) record({ id, status: 'skipped', reason: '不是任务 worktree' });
  }
  if (!candidates.length) return;
  dieIfMidMerge('train');
  if (currentBranch() !== base) die(`main repo is on branch "${currentBranch()}", but merge target is "${base}". Switch the main repo first: git checkout ${base} (commit or stash local changes).`);
  if (git(['status', '--porcelain', '--untracked-files=no'])) die(`main repo (${base}) has uncommitted changes. Commit or stash them first:\n  git status --short`);
  if (fastPathOnly || candidates.length === 1) {
    // fast-path-only 一律逐张（批验要跑门禁，与「此刻不许测试」矛盾）。带门禁 head = 门禁已对
    // 这棵树全量跑过：快捷路径成立才免验证，失效则按常规回落全量（fast-path-only 下原样交回）
    for (const c of candidates) {
      const gateHead = gateHeads.get(c.id) ?? null;
      record({ id: c.id, lane: c.lane, base, ...await integrateTask(c.id, { skipTest: Boolean(gateHead), gateHead, abortOnConflict: true, capture: true, requireFastPath: fastPathOnly }) });
    }
    return;
  }
  await integrateBatch(candidates, { base, gateHeads, batchId: out.batch, capture: true, onResult: record });
}

// list 行附队列卡状态：claimed（卡在 running/）= 有 agent 在岗，勿接手；
// card:<state> = 其他状态（blocked 等需 orchestrator resume/abandon 处理）。
function cardFlagFor(branchName) {
  const m = parseTaskBranch(branchName);
  if (!m) return null;
  try {
    const card = queueCardOf(m.taskId);
    return card ? (card.state === 'running' ? 'claimed' : `card:${card.state}`) : null;
  } catch { return null; }
}

// —— 残留目录检测（只读）——
// Windows 上 finish 的清理可能半途而废：目录被占用（EPERM/EBUSY）时 git 已注销
// worktree，目录壳却删不掉留在 .dockmaster/worktrees/ 下——git worktree list 与上面的
// 活跃任务列表都看不见它，无人发现（2026-11 实证：25-fix-tray-modelitem-hidden 壳
// 目录）。这里对账目录现实与 git worktree list 的登记，把壳目录点名并给手工清理
// 指引；只读不自动删（壳里可能有未合并的工作，删前必须人工确认）。

function normalizeWorktreePath(p) {
  const abs = path.resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function leftoverWorktreeDirs() {
  let entries;
  try {
    entries = fs.readdirSync(WORKTREES_DIR, { withFileTypes: true });
  } catch {
    return []; // .dockmaster/worktrees 不存在（从未 start 过）——无残留
  }
  const registered = new Set(listWorktrees().map((t) => normalizeWorktreePath(t.path)));
  const leftovers = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue; // .finish.lock 等锁/标记文件不是目录
    const dir = path.join(WORKTREES_DIR, e.name);
    if (registered.has(normalizeWorktreePath(dir))) continue;
    leftovers.push(dir);
  }
  return leftovers;
}

function warnLeftoverWorktreeDirs() {
  const leftovers = leftoverWorktreeDirs();
  if (!leftovers.length) return;
  console.warn(`\nWARNING: ${leftovers.length} 个残留目录：.dockmaster/worktrees/ 下存在、但已不在 git worktree list（多为 Windows 清理失败留下的壳目录，无对应活跃任务）：`);
  for (const d of leftovers) console.warn(`  - ${d}`);
  console.warn('  手工清理（先确认壳内无未合并工作）：git worktree prune && rm -rf "<上面的目录>"。本检测只读，不自动删。');
}

function cmdList() {
  const trees = listWorktrees().filter((t) => t.path.includes('.dockmaster' + path.sep + 'worktrees') || t.path.includes('.dockmaster/worktrees'));
  if (trees.length === 0) {
    console.log('No active task worktrees. Start one: node .dockmaster/scripts/feature-branch.mjs start <task-id>');
  } else {
    for (const t of trees) {
      const flags = [];
      if (fs.existsSync(notesPathFor(t.path))) flags.push('NOTES.md'); // task left a handoff doc — read it before taking over
      if (gitInDir(t.path, ['status', '--porcelain'])) flags.push('dirty');
      const cardFlag = cardFlagFor(t.branch);
      if (cardFlag) flags.push(cardFlag);
      console.log(`${t.branch || '(detached)'}  ->  ${t.path}${flags.length ? `  [${flags.join(', ')}]` : ''}`);
    }
  }
  warnLeftoverWorktreeDirs();
}

const [cmd, taskId, ...rest] = process.argv.slice(2);
if (cmd === 'start' && taskId) cmdStart(sanitizeTaskId(taskId));
else if (cmd === 'finish' && taskId) await cmdFinish(sanitizeTaskId(taskId), rest); // 顶层 await：验证步骤走异步 runCmd（超时树杀）
else if (cmd === 'backport' && taskId) await cmdBackport(sanitizeTaskId(taskId), rest);
else if (cmd === 'queue') await cmdQueue([taskId, ...rest].filter((x) => x !== undefined));
else if (cmd === 'train') await cmdTrain([taskId, ...rest].filter((x) => x !== undefined));
else if (cmd === 'list') cmdList();
else {
  console.log(`Usage:
  node .dockmaster/scripts/feature-branch.mjs start <task-id>
      创建 worktree + 任务分支；分支前缀随卡面 kind 车道走：
      feature/<id>（缺省）| hotfix/<id> | chore/<id> | spike/<id>
  node .dockmaster/scripts/feature-branch.mjs finish <task-id> [--skip-test] [--message "..."]
      rebase → testCmd（锁外）→ 复查基准未变 → merge --no-ff → 清理；hotfix 车道额外落"回合并欠条"
      rebase 冲突：退出码 3，冲突清单落 state/merge-conflicts/<task-id>.json（现场保留供续解）
      整合验证失败：退出码 4（失败输出尾部随 stderr 返回）
      --abort-on-conflict  冲突时还原分支（编排器路径：由 worker 在自己的会话里 rebase 解决）
      --capture-output     捕获验证输出随失败返回（编排器返工 prompt 的原料）
  node .dockmaster/scripts/feature-branch.mjs backport <task-id> [--dry-run] [--skip-test]
      把 hotfix 的提交 cherry-pick 到生产分支（productionBranch，缺省 main）并复跑门禁
  node .dockmaster/scripts/feature-branch.mjs queue [--limit N] [--dry-run]
      合并队列：一批候选合并后跑一次门禁；冲突卡隔离后继续验其余，红批退回逐张整合定位
      （等合并列车整合的卡——merge_ready——不进队列）
  node .dockmaster/scripts/feature-branch.mjs train --result <file> [--gate <id>=<sha>]... [--fast-path-only]
                                      [--lock-owner-pid <pid>] <id>...
      合并列车（编排器调用）：整合点名任务并把逐卡结果写 JSON；不动卡
  node .dockmaster/scripts/feature-branch.mjs list`);
  process.exit(cmd ? 1 : 0);
}
