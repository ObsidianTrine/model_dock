// merge-train.mjs — 合并列车：drain 父进程在静默点批量整合「已就绪的自动合并卡」。
//
// 为什么需要（2026-12-12 并发优化）：并发 drain 里每张自动合并卡此前自己调 finish。基准每
// 落一张就前进一次，后面就绪的卡门禁结论作废、要各自重测——K 张同时就绪的卡是 K 次串行
// 全量门禁；且落后卡的整合测试要求编排器静默（见 feature-branch ensureOrchestratorQuiet），
// 兄弟任务还在跑时根本整合不了。列车把整合收口到 drain 父进程：
//   · 子进程只报到「就绪」（卡落 awaiting-human + merge_ready 事件）就退出；
//   · 父进程在静默点（在途任务清空）把所有就绪卡交给 feature-branch train——多张一批只跑
//     一次门禁，冲突卡隔离、红批退回逐张（feature-branch.mjs integrateBatch）；
//   · 在途未清空时只做免验证落钩：门禁结论仍有效（基准未前进）的单张卡即时合入，不占测试窗口；
//   · 整合结果由父进程落位：merged → merged/；冲突 / 验证失败 → 打回 worker（有界，见
//     cmdDrainParallel 的返工派发）。人工闸门卡（L2/L3）不走列车，approve 仍是即时合并。
// 就绪卡的整合方不止并发 drain：父进程崩溃 / 串行 drain / sweep 接续时卡仍是 merge_ready，
// 由串行 drain 开头与 autoapprove sweep（持调度锁 = 没有 drain 在跑）经 resumeLeftoverMergeReady
// 接续——整合不了的留人（leaveTrainResultToHuman），这两个调用方没有回炉通道。
// 父进程在整合期间持有各卡的任务锁：人工 approve 撞上会拿到明确的「另一进程正在驱动」，
// 而不是在列车刚合入、卡尚未落位的窗口里被零提交门误判成 failed。
// 模块级可变状态：无（结果文件与锁都随一轮生灭）。

import fs from 'node:fs';
import path from 'node:path';

import { listCards, cardPath, mergeReadyDecision, parseCard, queueRoot } from './queue.mjs';
import { appendEvent, logDir, readEvents } from './events.mjs';
import { statePath, stateRoot } from './paths.mjs';
import { acquireTaskLock, readTaskLock, releaseTaskLock, taskLockLooksLive } from './task-lock.mjs';
import { runArgvTreeSafe } from './gates.mjs';
import { conflictGuidance, gateVerifiedHead, settleMergedAfterFinish, verifyFailureGuidance } from './gate.mjs';
import { INTEGRATE_CAS_ATTEMPTS, integrateWorstCaseMs, verifyCmdTimeoutMs } from './integration.mjs';
// 回指 orchestrator.mjs 的局部原语（settleNotify）：循环 import 仅在函数调用期读取（gate.mjs / autoapprove.mjs 同款约定）
import { settleNotify } from '../orchestrator.mjs';

/** 子进程环境标记名：父进程是合并列车的整合方（子卡就绪后不自己 finish）。随 envPrefix 派生。 */
export function mergeTrainEnvName(cfg) {
  return `${cfg?.envPrefix || 'AGENTS'}_MERGE_TRAIN`;
}

/** 待整合的自动合并卡：awaiting-human/ 里最新裁决为 merge_ready 的卡，带门禁验证过的分支 head。 */
export function collectMergeReady(repoRoot) {
  const root = queueRoot(repoRoot);
  const out = [];
  for (const id of listCards(root, 'awaiting-human')) {
    const qdir = logDir(repoRoot, id);
    let events;
    let meta;
    try {
      events = readEvents(qdir);
      meta = parseCard(fs.readFileSync(cardPath(root, 'awaiting-human', id), 'utf8'), `${id}.md`).meta;
    } catch {
      continue; // 损坏卡 / 无事件账：留给人工
    }
    if (!mergeReadyDecision(events)) continue;
    out.push({ id, meta, gateHead: gateVerifiedHead(qdir) });
  }
  return out;
}

/** 回炉次数（merge_rework 事件数）——卡面 budget.max_merge_retries 是它的上限。 */
export function reworkCount(events) {
  return events.filter((e) => e.type === 'merge_rework').length;
}

export function mergeReworkDetailFile(qdir) {
  return path.join(qdir, 'merge-rework.md');
}

/**
 * 记一次合并回炉（drain 父进程经合并列车打回卡时用）：merge_rework 事件留在时间线，定向
 * 上下文（mergeReworkSection 的正文）写详情文件——子进程的首个 worker 会话读它注入 prompt，
 * 之后的会话不再重复。返回本次是第几次回炉（从 1 起）。
 */
export function writeMergeRework(repoRoot, taskId, { stage, kind, max, files = [], body }) {
  const qdir = logDir(repoRoot, taskId);
  const attempt = reworkCount(readEvents(qdir)) + 1;
  fs.mkdirSync(qdir, { recursive: true });
  fs.writeFileSync(mergeReworkDetailFile(qdir), body);
  appendEvent(qdir, 'merge_rework', { stage, kind, attempt, max, files });
  return attempt;
}

/**
 * 待送达的合并回炉上下文：最后一条 merge_rework 之后还没有新的 worker 会话 → 返回
 * { …event, body }；否则 null（没有回炉 / 已送达过）。
 */
export function pendingMergeRework(qdir) {
  let events;
  let lastRework = -1;
  let lastSpawn = -1;
  try {
    events = readEvents(qdir);
  } catch {
    return null;
  }
  events.forEach((e, i) => {
    if (e.type === 'merge_rework') lastRework = i;
    if (e.type === 'worker_spawned') lastSpawn = i;
  });
  if (lastRework < 0 || lastRework < lastSpawn) return null;
  try {
    return { ...events[lastRework], body: fs.readFileSync(mergeReworkDetailFile(qdir), 'utf8') };
  } catch {
    return null;
  }
}

/**
 * 列车一轮的外层超时预算。必须罩得住 feature-branch train 的全部合法重试，否则外层先到期会把
 * 还在重试的整合整树杀掉：批验 1 轮 + 复查失效重新组批至多 INTEGRATE_CAS_ATTEMPTS 轮（每轮另有一次
 * 批验现场的 setupCmd），再退回逐张——每张是完整的单卡整合（integrateWorstCaseMs）。
 * 只是兜底网：每一步自身都有界，数值大是为了绝不错杀。
 */
export function trainBudgetMs(cfg, cards) {
  const n = Math.max(1, cards);
  const testCmdCount = Array.isArray(cfg?.testCmd) ? cfg.testCmd.length : 1;
  return (INTEGRATE_CAS_ATTEMPTS + n) * integrateWorstCaseMs({ testCmdCount }) + (INTEGRATE_CAS_ATTEMPTS + 1) * verifyCmdTimeoutMs() + 5 * 60_000;
}

/** 当前有心跳的任务锁对应的任务 id（别的终端的 run、sweep 刚拉起的自动返工……）。 */
export function liveTaskLockIds(repoRoot) {
  let names;
  try {
    names = fs.readdirSync(stateRoot(repoRoot));
  } catch {
    return [];
  }
  const ids = [];
  for (const name of names) {
    const m = /^\.run-(.+)\.lock$/.exec(name);
    if (!m) continue;
    try {
      if (taskLockLooksLive(readTaskLock(repoRoot, m[1]))) ids.push(m[1]);
    } catch { /* 坏锁（含非法 id）按不活计 */ }
  }
  return ids;
}

/**
 * 列车整合不了、也不由调用方回炉的结果 → 留人处置（卡留在 awaiting-human/）：冲突 / 整合验证
 * 失败补记事件并打印出路，其余（skipped / rebase_failed / gone …）通报原因。why 接在原因
 * 之后说明「为什么不回炉」（drain 的「合并回炉 n/m 次已达上限」用）。
 * merged / deferred / busy 不归这里：merged 卡列车已落位，后两者仍是就绪态。
 */
export function leaveTrainResultToHuman(repoRoot, r, log = () => {}, { why = '' } = {}) {
  const qdir = logDir(repoRoot, r.id);
  const kind = r.status === 'conflict' ? 'conflict' : r.status === 'verification_failed' ? 'verification_failed' : null;
  const files = r.files ?? [];
  if (kind === 'conflict') {
    try { appendEvent(qdir, 'merge_conflict', { stage: 'train', files, behind_commits: r.behind_commits ?? null }); } catch { /* 留痕尽力而为 */ }
  }
  const label = kind === 'conflict'
    ? `合并冲突（${files.length} 个文件）`
    : kind === 'verification_failed'
      ? `整合验证失败（${r.failed_cmd ?? 'testCmd'}）`
      : `合并列车未能整合（${r.status}${r.reason ? `：${r.reason}` : ''}）`;
  // worktree 已不在（gone / 不是任务 worktree）：多半上一轮列车合完就崩了、卡没落位——reconcile 可补
  const orphaned = r.status === 'gone' || r.reason === '不是任务 worktree';
  const head = `${label}${why ? `：${why}` : ''}`;
  const reason = orphaned ? `${head}——worktree 已不在（多半已合并但卡未落位），核对后 node .dockmaster/scripts/orchestrator.mjs reconcile --fix-states` : `${head}——卡留在 awaiting-human/，人工处置`;
  void settleNotify(repoRoot, r.id, 'awaiting-human', reason);
  log(`⏸ 任务 ${r.id} ${reason}`);
  if (kind === 'conflict') log(`  ${conflictGuidance(repoRoot, r.id, files, 'auto')}`);
  if (kind === 'verification_failed') log(`  ${verifyFailureGuidance(r.id, r, 'auto')}`);
}

/**
 * 接续遗留的就绪卡：drain 父进程崩溃 / 被打断后，awaiting-human/ 里最新裁决仍是 merge_ready 的卡
 * 没有整合方。在没有在途任务的静默点调（串行 drain 开头、autoapprove sweep 持调度锁时）：一批
 * 一次门禁整合；整合不了的留人（这两个调用方没有回炉通道——并发 drain 在自己的首个静默点
 * 整合，冲突还能打回 worker）。返回 { merged, left }（落位的任务 id）。
 */
export async function resumeLeftoverMergeReady(repoRoot, cfg, log = () => {}) {
  const train = createMergeTrain({ repoRoot, cfg, log });
  const cards = train.collect();
  if (!cards.length) return { merged: [], left: [] };
  const { results } = await train.round(cards);
  const merged = [];
  const left = [];
  for (const r of results) {
    if (r.status === 'merged') merged.push(r.id);
    else if (r.status === 'deferred' || r.status === 'busy') continue;
    else {
      left.push(r.id);
      leaveTrainResultToHuman(repoRoot, r, log);
    }
  }
  return { merged, left };
}

/**
 * 建一个列车实例（drain 父进程生命周期内复用）。
 *   collect()                        → [{ id, meta, gateHead }]
 *   round(cards, { fastPathOnly })   → { results, batchId?, infraError? }：逐卡结果 + merged 卡已落位
 * results 元素即 feature-branch train 的结果行（id / status / merge_commit / files / output_tail …），
 * 外加拿不到任务锁的 { status: 'busy', reason }（卡未被处置，仍是就绪态）。
 */
export function createMergeTrain({ repoRoot, cfg, log = () => {} }) {
  const root = queueRoot(repoRoot);
  const round = async (cards, { fastPathOnly = false } = {}) => {
    if (!cards.length) return { results: [] };
    // 持各卡任务锁（整合期间本进程是该泊位的唯一驱动者）；拿不到的这轮不带
    const held = [];
    const results = [];
    for (const c of cards) {
      const lock = acquireTaskLock(repoRoot, c.id, 'merge-train');
      if (lock.held) {
        held.push(c);
      } else {
        // busy（与 feature-branch train 结果行的 skipped 区分）：本进程没带上这张卡、没留
        // merge_train 事件——它仍是就绪态，下个静默点重试；skipped 则是列车处置过的终局
        const owner = lock.owner ?? {};
        results.push({ id: c.id, status: 'busy', reason: `任务锁被持有（pid ${owner.pid ?? '?'}${owner.cmd ? `，${owner.cmd}` : ''}）` });
        log(`⏳ 任务 ${c.id} 的任务锁被持有（pid ${owner.pid ?? '?'}${owner.cmd ? `，${owner.cmd}` : ''}）——本轮不带它，仍是就绪态，下个静默点重试。`);
      }
    }
    if (!held.length) return { results };
    try {
      const batchId = `mt-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${process.pid}`;
      const resultFile = statePath(repoRoot, 'merge-train', `${batchId}.json`);
      const argv = [
        path.join(repoRoot, '.dockmaster', 'scripts', 'feature-branch.mjs'),
        'train',
        '--result', resultFile,
        '--lock-owner-pid', String(process.pid),
        ...(fastPathOnly ? ['--fast-path-only'] : []),
        ...held.flatMap((c) => (c.gateHead ? ['--gate', `${c.id}=${c.gateHead}`] : [])),
        ...held.map((c) => c.id),
      ];
      log(`🚆 合并列车：整合 ${held.length} 张就绪卡（${held.map((c) => c.id).join('、')}）${fastPathOnly ? '——在途未清空，仅免验证落钩' : '，一批一次门禁'}…`);
      const r = await runArgvTreeSafe(['node', ...argv], { cwd: repoRoot, timeoutMs: trainBudgetMs(cfg, held.length) });
      if (r.stdout) process.stdout.write(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr);
      let out = null;
      try {
        out = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
      } catch { /* 无结果文件：见下方 infraError */ }
      if (!out || !Array.isArray(out.results)) {
        log(`⚠ 合并列车本轮异常（exit ${r.status ?? '?'}${r.timedOut ? '，超时已按进程树收割' : ''}）——未取得结果，就绪卡留在 awaiting-human/ 等下一个静默点重试。`);
        return { results, infraError: true };
      }
      try { fs.rmSync(resultFile, { force: true }); } catch { /* 结果文件清理尽力而为 */ }
      const heldIds = new Set(held.map((c) => c.id));
      for (const x of out.results) {
        if (!heldIds.has(x.id)) continue; // 只认本轮带的卡
        results.push(x);
        appendEvent(logDir(repoRoot, x.id), 'merge_train', { batch: batchId, outcome: x.status, position: x.position ?? null });
        if (x.status === 'merged') {
          const settled = await settleMergedAfterFinish(repoRoot, x.id, root, logDir(repoRoot, x.id), 'auto', x.merge_commit);
          // cleanup_failed：清理报错；cleanup_pending：合并后、清理前进程中断——两种都留着 worktree
          if (!settled && (x.cleanup_failed || x.cleanup_pending)) log(`⚠ ${x.id} 已合并但 worktree 没清干净：node .dockmaster/scripts/feature-branch.mjs finish ${x.id}（幂等补完清理）`);
        }
      }
      return { results, batchId };
    } finally {
      for (const c of held) releaseTaskLock(repoRoot, c.id);
    }
  };
  return { collect: () => collectMergeReady(repoRoot), round };
}
