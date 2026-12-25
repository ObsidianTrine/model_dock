// run-lock.mjs — 调度器互斥锁：同一时刻最多一个调度器（drain / nightly / scan --run）
// 在跑。防两类真实撞车：① nightly 定时与白天手动 drain 并发，pickNextCard 窗口期
// 同时选中同一张卡 → 两个 worker 写同一个 worktree；② 上一晚 --auto drain 未跑完，
// 次日定时又拉起一个 nightly。手动单卡 run 不抢调度器锁（人工明确意图）——同一
// 任务的串行由任务级锁保证（task-lock.mjs：同任务同时只允许一个 run 闭环进程）。
//
// 语义（与 feature-branch 的 .finish.lock 同款哲学）：
//   - 锁文件 .dockmaster/state/.scheduler-lock.json 记 { pid, cmd, acquired_at }
//   - 持有进程已死（isAlive 假）= 陈锁，自动接管——崩溃不死锁，无需人工清理
//   - 子进程豁免：父调度器（nightly --auto spawn drain / scan --run spawn run）
//     注入 ORCH_SCHED_LOCK_HELD=1，子进程见到即不再抢锁（否则必然自我死锁）

import fs from 'node:fs';
import path from 'node:path';
import { schedulerLockFile } from './paths.mjs';
import { isAlive } from './kill-tree.mjs';

export const SCHED_LOCK_ENV = 'ORCH_SCHED_LOCK_HELD';

export function schedulerLockPath(repoRoot) {
  return schedulerLockFile(repoRoot);
}

function readLock(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 抢调度器锁。返回 true（已持有，含接管陈锁）或 false（他人持有且存活）。
 * acquired 回调形式不采用——调用方需要「失败即退出」的同步语义，release 由
 * releaseSchedulerLock 显式调用（进程死亡时陈锁自动被下次接管，不强求 finally）。
 *
 * 获取必须原子（flag:'wx' + EEXIST 重读判活接管，对齐 task-lock.mjs 同款）：
 * 旧实现「先 readLock 判活再直写」有 TOCTOU——两个调度器（定时 nightly 与手动
 * drain 撞点、或陈锁接管窗口）同时判「无锁/陈锁」会都写入成功双双起跑，正是
 * 本文件头注要防的「pickNextCard 窗口期同时选中同一张卡」。陈锁最多重试接管
 * 2 次；删不掉返回 unremovable 让调用方提示手动清理，不死循环。
 */
export function acquireSchedulerLock(repoRoot, name = 'scheduler') {
  // 父调度器已持锁的子进程（drain/run 被 nightly/scan spawn）：豁免
  if (process.env[SCHED_LOCK_ENV] === '1') return { held: true, inherited: true };
  const p = schedulerLockPath(repoRoot);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  for (let takeovers = 0; ; takeovers++) {
    try {
      fs.writeFileSync(p, JSON.stringify({ pid: process.pid, cmd: name, acquired_at: new Date().toISOString() }, null, 2), { flag: 'wx' });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const cur = readLock(p);
      if (cur && Number.isInteger(cur.pid) && isAlive(cur.pid)) {
        return { held: false, owner: cur };
      }
      if (takeovers >= 2) return { held: false, owner: cur ?? { pid: null, cmd: name }, unremovable: true };
      let tookOver = false;
      try { fs.rmSync(p, { force: true }); tookOver = true; } catch { /* 下一轮重查 */ }
      if (tookOver) {
        console.log(`[orchestrator] 接管陈旧调度器锁（pid=${cur?.pid ?? '?'} 已退出，${cur?.cmd ?? 'unknown'}）`);
      }
      continue;
    }
    return { held: true, inherited: false };
  }
}

export function releaseSchedulerLock(repoRoot) {
  const p = schedulerLockPath(repoRoot);
  const cur = readLock(p);
  // 只释放自己持有的锁（陈锁已被别人接管时不误删）
  if (cur?.pid === process.pid) fs.rmSync(p, { force: true });
}

/**
 * 抢调度器锁 + 有界重试（2026-11-11 巡航修复）：detached autoapprove sweep 由 drain 落位
 * 拉起、先睡满拍板窗口再扫——多卡 drain 全程持锁超过窗口时，旧实现单次抢锁失败即退出，
 * 本轮自动批示整体静默落空。改为有界重试：每轮失败 log 一行、间隔 intervalMs 再抢，
 * maxAttempts 轮耗尽 log 放弃返回 { held:false }（交给下一轮周期 sweep 兜底）。
 * 每次重试都重新走 acquireSchedulerLock——持有者中途放锁 / 陈锁自动接管都自然生效。
 * intervalMs/maxAttempts 可注入（测试收紧用）；生产缺省 60s × 10 次。
 */
export async function acquireSchedulerLockRetry(repoRoot, name = 'scheduler', { intervalMs = 60_000, maxAttempts = 10 } = {}) {
  let lock = acquireSchedulerLock(repoRoot, name);
  for (let attempt = 1; !lock.held && attempt <= maxAttempts; attempt++) {
    console.log(`⏸ 调度器锁被持（pid=${lock.owner?.pid ?? '?'}，${lock.owner?.cmd ?? ''}）——${Math.round(intervalMs / 1000)}s 后重试（${attempt}/${maxAttempts}）……`);
    await new Promise((r) => setTimeout(r, intervalMs));
    lock = acquireSchedulerLock(repoRoot, name);
  }
  if (!lock.held) {
    console.log(`⏸ 调度器锁重试 ${maxAttempts} 次仍被持（pid=${lock.owner?.pid ?? '?'}）——本轮 ${name} 放弃，等下一轮周期 sweep。`);
  }
  return lock;
}

/** spawn 子进程时传播「父已持锁」豁免（drain/nightly 内部 spawn 的 run/drain 子进程用）。 */
export function childEnvForHeldLock() {
  return { [SCHED_LOCK_ENV]: '1' };
}
