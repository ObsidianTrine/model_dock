// inflight.mjs — 在途登记：并行派发分区的输入面。
// 「在途」= 已有 worktree 且改动尚未进基准分支的任务。分区只看 drain 自己的子进程时，
// 交互式 agent 认领的卡、别的终端在跑的 run、合并列车待整合的卡都不在分区内——编排器
// 照样派发改动面重叠的卡，冲突推迟到整合才暴露（2026-12-12 并发优化补齐）。
// 每条登记带两类改动面：声明面（卡面 files_hint）与实际改动面（worktree 里真实的
// 已提交 / 未提交 / 未跟踪文件）——判定规则见 partition.mjs conflictsWithEntry。
// 采集按来源分四路（见 collectInFlight），先到先登记：声明面拿得到就登记，不要求卡已在
// 某个目录、worktree 已建好——漏登记的代价是同一张卡被并发驱动，或重叠改动面同时开跑。

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { listCards, cardPath, parseCard, queueRoot, TASK_ID_RE } from './queue.mjs';
import { readEvents, logDir } from './events.mjs';
import { parseTaskBranch } from './lanes.mjs';
import { stateRoot } from './paths.mjs';
import { readTaskLock, taskLockLooksLive } from './task-lock.mjs';
import { cardIsExclusive } from './partition.mjs';

/** worktree 的实际改动面：相对基准的已提交改动 ∪ 未提交改动 ∪ 未跟踪文件；NOTES.md 不算（永不入库）。 */
export function worktreeTouchSet(worktree, baseBranch) {
  const files = new Set();
  const lines = (args) => {
    try {
      return execFileSync('git', args, { cwd: worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 })
        .split('\n').map((l) => l.trim()).filter(Boolean);
    } catch {
      return []; // git 不可用 / worktree 损坏：按「无实际改动面」计（声明面仍在）
    }
  };
  for (const f of lines(['diff', '--name-only', `${baseBranch}...HEAD`])) files.add(f);
  for (const f of lines(['diff', '--name-only', 'HEAD'])) files.add(f);
  for (const f of lines(['ls-files', '--others', '--exclude-standard'])) files.add(f);
  files.delete('NOTES.md');
  return files;
}

/** 任务 worktree 登记表：task-id → { path, branch }（只收任务车道分支，手工分支不算）。 */
function taskWorktrees(cwd) {
  let out;
  try {
    out = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return new Map();
  }
  const map = new Map();
  let cur = null;
  const flush = () => {
    const parsed = cur?.branch ? parseTaskBranch(cur.branch) : null;
    if (parsed) map.set(parsed.taskId, cur);
    cur = null;
  };
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) cur = { path: line.slice('worktree '.length), branch: '' };
    else if (line.startsWith('branch ')) cur.branch = line.slice('branch '.length).replace('refs/heads/', '');
    else if (line === '' && cur) flush();
  }
  if (cur) flush();
  return map;
}

/** 存活的任务锁对应的任务 id（.run-<id>.lock 心跳新鲜 = 有闭环进程正在驱动它）。 */
function liveLockedIds(repoRoot) {
  let names;
  try {
    names = fs.readdirSync(stateRoot(repoRoot));
  } catch {
    return [];
  }
  const ids = [];
  for (const name of names) {
    const m = /^\.run-(.+)\.lock$/.exec(name);
    if (!m || !TASK_ID_RE.test(m[1])) continue;
    let info = null;
    try { info = readTaskLock(repoRoot, m[1]); } catch { /* 坏锁（含非法 id）按不活计 */ }
    if (taskLockLooksLive(info)) ids.push(m[1]);
  }
  return ids;
}

/**
 * 采集在途登记。返回 [{ id, state, hints, exclusive, files }]，按来源四路：
 *   ① activeCards：drain 自己的在跑子进程 [{ id, hints }]——以调用方手里的声明面为准。子进程
 *      刚发射时卡还在 pending/、worktree 还没建，按队列目录与 git 采集都会漏；漏了下一轮
 *      pump 就把同一张卡再发一次（第二个子进程撞任务锁退出，卡还被误拉黑）。
 *   ② 存活的任务锁：别的终端的 run、人工 approve / retry——锁在 cmdRun 入口、任何状态迁移
 *      之前取得，盖住同一类启动窗口。
 *   ③ running/、reviewing/ 的其余卡：不持 run 锁的在途（交互 agent 经 feature-branch start
 *      认领的卡）。无 worktree 的不算（登记已丢 / 已清理）。
 *   ④ awaiting-human/ 里 isAwaitingTrain(events) 为真的卡：合并列车待整合（改动未进基准，很快
 *      落钩）。等人工批示的卡**不算**——可能等很久，拦着相关卡不派只会饿死，冲突留给整合阶段。
 * blocked/ 的卡**不算**：现场已停放，冲突在它 resume 时由预整合处理。
 */
export function collectInFlight({ repoRoot, baseBranch, activeCards = [], isAwaitingTrain = () => false }) {
  const root = queueRoot(repoRoot);
  const worktrees = taskWorktrees(repoRoot);
  const entries = [];
  const seen = new Set();
  const push = (id, state, hints) => {
    if (seen.has(id)) return false;
    seen.add(id);
    entries.push({
      id,
      state,
      hints,
      exclusive: cardIsExclusive({ files_hint: hints }),
      files: worktrees.has(id) ? worktreeTouchSet(path.resolve(repoRoot, worktrees.get(id).path), baseBranch) : new Set(),
    });
    return true;
  };
  const hintsOf = (meta) => (Array.isArray(meta?.files_hint) ? meta.files_hint : []);
  const metaIn = (state, id) => {
    try {
      return parseCard(fs.readFileSync(cardPath(root, state, id), 'utf8'), `${id}.md`).meta;
    } catch {
      return null; // 卡不在该目录 / 损坏
    }
  };

  for (const c of activeCards) push(c.id, 'running', Array.isArray(c.hints) ? c.hints : []);

  for (const id of liveLockedIds(repoRoot)) {
    if (seen.has(id)) continue;
    for (const state of ['running', 'reviewing', 'pending', 'awaiting-human']) {
      const meta = metaIn(state, id);
      if (!meta) continue; // 损坏卡：不登记（它不会被调度，也不代表一片可信的改动面）
      push(id, state, hintsOf(meta));
      break;
    }
  }

  for (const state of ['running', 'reviewing']) {
    for (const id of listCards(root, state)) {
      if (seen.has(id) || !worktrees.has(id)) continue;
      const meta = metaIn(state, id);
      if (meta) push(id, state, hintsOf(meta));
    }
  }

  for (const id of listCards(root, 'awaiting-human')) {
    if (seen.has(id) || !worktrees.has(id)) continue;
    let events = [];
    try {
      events = readEvents(logDir(repoRoot, id));
    } catch { /* 无事件账：按非列车卡处理 */ }
    if (!isAwaitingTrain(events)) continue;
    const meta = metaIn('awaiting-human', id);
    if (meta) push(id, 'awaiting-human', hintsOf(meta));
  }
  return entries;
}
