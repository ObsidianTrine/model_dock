// rebase.mjs — rebase / merge 冲突态的 git 辅助（feature-branch 整合核心与编排器预整合共用）。
// 零第三方依赖，纯函数无模块级状态；所有函数自带容错——git 不可用 / 目录损坏按「无冲突」
// 以外的最保守结果返回（调用方据此走人工处置，不静默放行）。

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

function gitOut(dir, args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

/** rebase / merge 停在冲突态时的未合并路径；不在冲突态或 git 不可用返回 []。 */
export function unmergedFiles(dir) {
  try {
    return gitOut(dir, ['diff', '--name-only', '--diff-filter=U']).split('\n').map((f) => f.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** 是否处于 rebase 进行中（rebase-merge / rebase-apply 状态目录存在）。 */
export function rebaseInProgress(dir) {
  for (const state of ['rebase-merge', 'rebase-apply']) {
    try {
      if (fs.existsSync(path.resolve(dir, gitOut(dir, ['rev-parse', '--git-path', state]).trim()))) return true;
    } catch { /* git 不可用：按不在 rebase 态 */ }
  }
  return false;
}

/** 仓库是否启用了 rerere（读合并后的全部配置作用域；未启用 = false）。 */
export function rerereEnabled(dir) {
  try {
    return gitOut(dir, ['config', '--get', 'rerere.enabled']).trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * 当前冲突是否已被 rerere 全部自动解掉：`git rerere remaining` 列出仍带冲突标记的文件，
 * 为空 = 每个冲突文件都套用了既往记录的解法。rerere 未启用时 MERGE_RR 不存在，remaining
 * 也输出空——所以必须先看 rerereEnabled，否则会把真冲突误判成已解。
 */
export function rerereResolvedAll(dir) {
  if (!rerereEnabled(dir)) return false;
  const r = spawnSync('git', ['rerere', 'remaining'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 && r.stdout.trim() === '';
}

/**
 * 把 rerere 自动解掉的冲突文件暂存后继续 rebase（core.editor=true 防交互）。
 * 返回 true = rebase 走完；false = 仍有真冲突，或因非冲突原因停下（现场保留交调用方处置）。
 * 迭代上限 50：每个停在冲突的提交至少消耗一轮，超过即视为异常退出循环。
 */
export function continueRerereRebase(dir) {
  for (let i = 0; i < 50; i++) {
    const files = unmergedFiles(dir);
    if (files.length) {
      if (!rerereResolvedAll(dir)) return false;
      try {
        gitOut(dir, ['add', '--', ...files]);
      } catch {
        return false;
      }
    }
    const r = spawnSync('git', ['-c', 'core.editor=true', 'rebase', '--continue'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
    if (r.status === 0) return true;
    if (!unmergedFiles(dir).length) return false;
  }
  return false;
}

/**
 * 把 worktree 的分支 rebase 到基准（无交互：core.editor=true）。
 * 返回 { behind, rebased, conflict, files, rerere, skipped?, stderr? }：
 *   behind=0         无需同步；
 *   rebased=true     同步完成（rerere=true 表示冲突全部由 rerere 按既往解法自动续跑）；
 *   conflict=true    真冲突——调用方决定还原现场还是留给 worker / 人工续解（files 为冲突文件）；
 *   skipped          'dirty'（已跟踪文件有未提交改动，git 会拒绝 rebase）/ 'rebase_failed'
 *                    （因非冲突原因停下——含没有未合并文件的停顿，如提交变空；现场已还原，
 *                    stderr 带尾部）/ 'git_unavailable'。
 */
export function rebaseOntoBase(worktree, baseBranch) {
  const started = Date.now();
  let mergeBase = null;
  try {
    mergeBase = gitOut(worktree, ['merge-base', 'HEAD', baseBranch]).trim();
  } catch {
    return { behind: 0, rebased: false, conflict: false, files: [], skipped: 'git_unavailable', mergeBase, durationMs: Date.now() - started };
  }
  const behind = Number(gitOut(worktree, ['rev-list', '--count', `HEAD..${baseBranch}`]).trim()) || 0;
  const done = (extra) => ({ behind, mergeBase, durationMs: Date.now() - started, files: [], ...extra });
  if (behind === 0) return done({ rebased: false, conflict: false });
  if (spawnSync('git', ['diff', '--quiet', 'HEAD'], { cwd: worktree, stdio: 'ignore' }).status !== 0) {
    return done({ rebased: false, conflict: false, skipped: 'dirty' });
  }
  const r = spawnSync('git', ['-c', 'core.editor=true', 'rebase', baseBranch], { cwd: worktree, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.status === 0) return done({ rebased: true, conflict: false });
  const stoppedForNonConflict = () => {
    // 没有未合并文件却停下 = 非冲突原因（如提交在基准上已被合入、重放后变空）。还原现场：预整合
    // 是门禁前的自动步骤，把停在半截的 rebase 留给门禁 / worker 只会连锁出错
    spawnSync('git', ['rebase', '--abort'], { cwd: worktree, stdio: 'ignore' });
    return done({ rebased: false, conflict: false, skipped: 'rebase_failed', stderr: `${r.stderr ?? ''}`.trim().split('\n').slice(-8).join('\n') });
  };
  if (unmergedFiles(worktree).length === 0) return stoppedForNonConflict();
  if (continueRerereRebase(worktree)) return done({ rebased: true, conflict: false, rerere: true });
  // 续跑失败后现场未必还在最初那个冲突上（前一个提交被 rerere 解掉、停在下一个提交的冲突；
  // 或因非冲突原因停下）——冲突清单以当前现场为准
  const files = unmergedFiles(worktree);
  if (!rebaseInProgress(worktree) || files.length === 0) return stoppedForNonConflict();
  spawnSync('git', ['rebase', '--abort'], { cwd: worktree, stdio: 'ignore' }); // 还原现场：冲突由 worker 在自己的会话里解决
  return done({ rebased: false, conflict: true, files });
}

/**
 * 分支是否已被别的整合合入基准（合入后分支 / worktree 没清干净）：基准分支近期（first-parent，
 * 至多 300 笔）的合并提交里，第二父提交正是这个分支 tip 的那笔——feature-branch 一律 --no-ff
 * 合并，第二父提交就是任务分支的 tip。返回那笔合并提交，没有返回 null。
 * 只认这个形态：「分支 tip 在基准历史里」不足以说明合入过——从没提交过的新分支同样满足，
 * 当成已合并收尾会把「worker 什么都没做」伪装成成功（防假合并门）。
 * feature-branch.mjs（合并队列 / 批量整合 / 单卡整合）与编排器闸门（approve 的零提交门）共用。
 */
export function mergeCommitOfBranch(repoRoot, branchRef, baseBranch) {
  let tip;
  let baseTip;
  try {
    tip = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${branchRef}^{commit}`]).trim();
    baseTip = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${baseBranch}^{commit}`]).trim();
  } catch {
    return null;
  }
  if (!tip || !baseTip) return null;
  try {
    const row = gitOut(repoRoot, ['log', '--first-parent', '--merges', '-n', '300', '--format=%H %P', baseTip])
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .find((cols) => cols[2] === tip);
    return row ? row[0] : null;
  } catch {
    return null;
  }
}

/** 自 mergeBase 起基准分支上动过这些文件的提交（`<sha> <subject>` 行，至多 limit 条）——回炉 prompt 里「对方改了什么」的原料。 */
export function upstreamCommitsTouching(repoRoot, { baseBranch, mergeBase, files, limit = 8 }) {
  if (!mergeBase || !files?.length) return [];
  try {
    return gitOut(repoRoot, ['log', '--oneline', '-n', String(limit), `${mergeBase}..${baseBranch}`, '--', ...files])
      .split('\n').map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}
