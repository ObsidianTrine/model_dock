// branches.mjs — 集成分支不变量：Dockmaster 的活跃开发/集成分支固定为 develop；
// 生产分支（发布线）名字不限（main 或 master，workflow.json productionBranch，缺省 main）。
// 新宿主往往只有 main/master：这里负责「develop 不存在就建出来」——
//   源分支优先级：productionBranch 配置 → main → master → 当前检出分支；
//   建好后把主检出切到 develop（develop 与源树完全一致，checkout 是零文件变更的纯 ref
//   切换；finish 硬校验「主检出必须就位在基准分支上」，建完就位免得迁移场景第一次
//   finish 就被拒）。空仓库（无任何提交）走 unborn HEAD：把 HEAD 指到 develop，
//   首次提交即落在集成分支。
// 零第三方依赖；纯 Node 标准库，跨三平台。

import { execFileSync } from 'node:child_process';

/** 集成/活跃开发分支（引擎不变量，字面量只此一处）。 */
export const INTEGRATION_BRANCH = 'develop';

function git(dir, args) {
  try {
    return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return null;
  }
}

export function hasLocalBranch(repoRoot, name) {
  return git(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]) !== null;
}

/** 当前检出的分支名；detached HEAD / git 不可用返回 null。 */
export function currentBranchOf(repoRoot) {
  const b = git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return !b || b === 'HEAD' ? null : b;
}

/**
 * 确保 develop 存在（幂等；显式配置的 baseBranch 不经此路径——调用方自行尊重配置）。
 * 返回：
 *   { ok: true,  created: false }                    已存在，什么都不做
 *   { ok: true,  created: true, source, switched }   刚创建；source = 源分支名，switched = 主检出已切到 develop
 *   { ok: false, reason }                            无法创建（git 不可用 / 找不到任何源分支）
 * dryRun: true 只探测不落盘（created: true 附带 dryRun: true，source 为将采用的源）。
 */
export function ensureDevelopBranch(repoRoot, { productionBranch = 'main', dryRun = false } = {}) {
  if (hasLocalBranch(repoRoot, INTEGRATION_BRANCH)) return { ok: true, created: false };
  // 空仓库：没有提交可指，把 unborn HEAD 指到 develop（首次提交即落在集成分支）
  if (git(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']) === null) {
    if (dryRun) return { ok: true, created: true, source: '(空仓库 HEAD)', switched: true, dryRun: true };
    const r = git(repoRoot, ['symbolic-ref', 'HEAD', `refs/heads/${INTEGRATION_BRANCH}`]);
    return r !== null
      ? { ok: true, created: true, source: '(空仓库 HEAD)', switched: true }
      : { ok: false, reason: '空仓库且 git symbolic-ref 失败（git 不可用？）' };
  }
  const candidates = [productionBranch, 'main', 'master'].map((s) => String(s ?? '').trim()).filter(Boolean);
  const source = candidates.find((b) => hasLocalBranch(repoRoot, b)) ?? currentBranchOf(repoRoot);
  if (!source) {
    return { ok: false, reason: '没有本地分支可作 develop 的源（无 main/master，当前检出也不在分支上）' };
  }
  if (dryRun) return { ok: true, created: true, source, switched: true, dryRun: true };
  if (git(repoRoot, ['branch', INTEGRATION_BRANCH, source]) === null) {
    return { ok: false, reason: `git branch ${INTEGRATION_BRANCH} ${source} 失败` };
  }
  // 主检出切到 develop：失败不致命（树与源一致，稍后的 finish 守卫会给出手工命令）
  const switched = git(repoRoot, ['checkout', '--quiet', INTEGRATION_BRANCH]) !== null;
  return { ok: true, created: true, source, switched };
}
