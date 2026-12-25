// paths.mjs — 运行期状态面（state）与项目面（project）路径的唯一出口。
//
// 背景（layout v4）：引擎里曾经散着大量旧状态目录字面量，状态、配置和源码混在同一棵树里。
// 现在结构收敛为「契约根 + 引擎面只读 + project/ 项目面 + state/ 状态面」：所有路径只经
// 本模块解析，布局本身由 engine-manifest.json 的 `layout` 键声明（引擎结构是引擎的事，
// 不写进项目的 workflow.json）。
//
// 1.0.0 起只认 layout v4 的 `state` 路径，不读取任何旧布局回退。
//
// 例外：`.dockmaster/worktrees/` 不随 state 迁移（git worktree 元数据存绝对路径）；
// 外部 host-guard 的撞窗 marker 也是跨组件契约，路径写进 manifest.layout.externalContracts。
//
// 零第三方依赖；纯 Node 标准库。

import fs from 'node:fs';
import path from 'node:path';

const MANIFEST_REL = path.join('.dockmaster', 'engine-manifest.json');

const DEFAULTS = Object.freeze({
  state: '.dockmaster/state',
  project: '.dockmaster/project',
  worktrees: '.dockmaster/worktrees',
});

/** repoRoot -> layout（进程内缓存；测试/迁移用 resetLayoutCache 清）。 */
const cache = new Map();

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
}

/**
 * 读布局声明（缺省 = layout v4 默认值，向后兼容无 layout 键的旧 manifest/演习临时港）。
 * @returns {{version:number,state:string,project:string,worktrees:string,externalContracts:object}}
 */
export function loadLayout(repoRoot) {
  const root = path.resolve(repoRoot);
  if (cache.has(root)) return cache.get(root);

  const man = readJsonSafe(path.join(root, MANIFEST_REL)) ?? {};
  const raw = man.layout && typeof man.layout === 'object' && !Array.isArray(man.layout) ? man.layout : {};
  const external = raw.externalContracts && typeof raw.externalContracts === 'object' && !Array.isArray(raw.externalContracts) ? raw.externalContracts : {};

  const layout = {
    version: Number.isInteger(raw.version) ? raw.version : 0,
    state: typeof raw.state === 'string' && raw.state.trim() ? raw.state.trim() : DEFAULTS.state,
    project: typeof raw.project === 'string' && raw.project.trim() ? raw.project.trim() : DEFAULTS.project,
    worktrees: typeof raw.worktrees === 'string' && raw.worktrees.trim() ? raw.worktrees.trim() : DEFAULTS.worktrees,
    externalContracts: external,
  };
  cache.set(root, layout);
  return layout;
}

/** 清布局缓存（迁移/测试在写完 manifest 后调用）。 */
export function resetLayoutCache() {
  cache.clear();
}

/** 状态面根：只认 manifest.layout.state。 */
export function stateRoot(repoRoot) {
  const root = path.resolve(repoRoot);
  return path.join(root, loadLayout(root).state);
}

/** 状态面下的绝对路径。 */
export function statePath(repoRoot, ...parts) {
  return path.join(stateRoot(repoRoot), ...parts);
}

export const queueDir = (repoRoot) => statePath(repoRoot, 'queue');
export const logsDir = (repoRoot) => statePath(repoRoot, 'logs');
export const draftsDir = (repoRoot) => statePath(repoRoot, 'drafts');
export const specsDir = (repoRoot) => statePath(repoRoot, 'specs');
export const researchDir = (repoRoot) => statePath(repoRoot, 'research');
export const releaseProposalsDir = (repoRoot) => statePath(repoRoot, 'release-proposals');
export const pushReviewDir = (repoRoot) => statePath(repoRoot, 'push-review');
export const notifyDigestDir = (repoRoot) => statePath(repoRoot, 'notify-digest');
export const sailLogsDir = (repoRoot) => statePath(repoRoot, 'logs', 'sail');
export const nightlyLogFile = (repoRoot) => statePath(repoRoot, 'logs', 'nightly.log');
export const degradedFile = (repoRoot) => statePath(repoRoot, 'degraded.json');
export const schedulerLockFile = (repoRoot) => statePath(repoRoot, '.scheduler-lock.json');
export const watchStopFile = (repoRoot) => statePath(repoRoot, '.watch-stop');
export const taskLockFile = (repoRoot, taskId) => statePath(repoRoot, `.run-${taskId}.lock`);
export const nightlyRunnerFile = (repoRoot) =>
  statePath(repoRoot, process.platform === 'win32' ? 'nightly-runner.cmd' : 'nightly-runner.sh');

/** 审计账：只认 state/audit/policy.jsonl。 */
export function auditFile(repoRoot) {
  return statePath(repoRoot, 'audit', 'policy.jsonl');
}

/** 项目面根（项目自有代码/画像/考题集；新项目必须整体重写）。 */
export function projectRoot(repoRoot) {
  const root = path.resolve(repoRoot);
  return path.join(root, loadLayout(root).project);
}

export function projectPath(repoRoot, ...parts) {
  return path.join(projectRoot(repoRoot), ...parts);
}

/** 项目目标罗盘：只认 project/goals.md。 */
export function goalsFile(repoRoot) {
  return projectPath(repoRoot, 'goals.md');
}

/** git worktree 根（刻意不随 state 迁移：git 元数据存绝对路径）。 */
export function worktreesRoot(repoRoot) {
  const root = path.resolve(repoRoot);
  return path.join(root, loadLayout(root).worktrees);
}

/**
 * 跨组件外部契约路径（如 host-guard 撞窗 marker）。路径由 manifest.layout.externalContracts
 * 声明，引擎代码不写字面量——writer 是仓库外的机器级 hook，改路径等于改契约。
 */
export function externalContractPath(repoRoot, key, fallback = '') {
  const root = path.resolve(repoRoot);
  const rel = loadLayout(root).externalContracts?.[key] || fallback;
  return rel ? path.join(root, rel) : '';
}
