#!/usr/bin/env node
// claude-dispatch.mjs — 机器级（用户级）写类工具 dispatcher：注册一次，全项目生效。
//
// 动机与 policy-dispatch.mjs 相同，只是换到 Edit/Write 这条线：项目级
// `.claude/settings.json` 才是守卫的常规注册点，但「拷 .dockmaster 忘了拷 .claude」是真实
// 事故（守卫静默失效）。本脚本装到 ~/.dockmaster/hooks/ 并由用户级 settings 注册一次，
// 此后**任意项目只要带着 .dockmaster/ 就自动受保护**，不再依赖用户记得拷 .claude。
//
// 工作方式：
//   1. 读 PreToolUse 事件（stdin JSON）；
//   2. 从事件 cwd（缺失回落进程 cwd）向上找最近带 .dockmaster/scripts/policy.mjs 的目录；
//      找不到就从被改文件所在目录再找一次；都没有 = 非工具链项目，直通 exit 0；
//   3. 该项目自己的 .claude/settings.json 已经覆盖本次工具时 → exit 0 让位，避免
//      双跑（双跑会产生两条审计、两倍延迟）；
//   4. 否则把原始事件原样转交给该项目的 .dockmaster/hooks/guard-base.mjs，
//      透传 exit code 与 stderr——模型看到的是与项目级注册完全一致的提示。
//
// 契约（与 Claude Code hook 一致）：exit 0 = 放行；exit 2 = 拦截，stderr 回传模型。
// 逃生口：AGENTS_ALLOW_BASE_EDIT=1 整体直通（引擎唯一规范名）。
//
// 安装：node .dockmaster/scripts/host-sync.mjs --install-machine
//   （把本文件拷到 ~/.dockmaster/hooks/，并合并进 ~/.claude/settings.json；合并式，不覆盖已有配置）

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

let raw = '';
for await (const chunk of process.stdin) raw += chunk;

// 逃生口最先判：放行时省掉全部文件系统探测（AGENTS_ALLOW_BASE_EDIT）
if (process.env.AGENTS_ALLOW_BASE_EDIT === '1') {
  process.exit(0);
}

let input;
try {
  input = JSON.parse(raw);
} catch {
  process.exit(0); // 无法解析的事件不归我们管
}
// 'null' 是合法 JSON 但会让裸访问崩（exit 1 在部分客户端等于全禁）
if (input === null || typeof input !== 'object') process.exit(0);

const TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const tool = String(input.tool_name ?? '');
if (!TOOLS.includes(tool)) process.exit(0);

const filePath = String(input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? '');
if (!filePath) process.exit(0);

// ── 项目探测：事件 cwd 可能深于仓库根（如 <repoRoot>/.dockmaster/... 下的会话）──────────
// 停止条件与 policy-dispatch 一致：命中即项目根（最近优先）；遇到 .git 而无工具链
// 说明跨出了仓库边界，直通，不越界误命中外层项目。
function findProjectRoot(start) {
  let dir = path.resolve(start);
  const fsRoot = path.parse(dir).root;
  for (;;) {
    if (fs.existsSync(path.join(dir, '.dockmaster', 'scripts', 'policy.mjs'))) return dir;
    if (fs.existsSync(path.join(dir, '.git'))) return null;
    if (dir === fsRoot) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const cwd = String(input.cwd ?? '') || process.cwd();
const projectRoot = findProjectRoot(cwd) ?? findProjectRoot(path.dirname(path.resolve(cwd, filePath)));
if (!projectRoot) process.exit(0);

// ── 让位判定：项目级注册已覆盖本次工具就不重复跑 ──────────────────────────────────
// matcher 是 Claude Code 的工具名正则（空/缺省 = 全部工具）；命令里出现 guard-base
// 才认作「本守卫」——项目若改挂别的守卫，我们不替它判断。
function matcherCovers(matcher, name) {
  if (typeof matcher !== 'string' || matcher === '') return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(name);
  } catch {
    return false; // 非法正则：不认作已覆盖，交给 dispatcher 兜底
  }
}

function projectRegistersGuard(root, name) {
  const settingsFile = path.join(root, '.claude', 'settings.json');
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return false; // 没有/解析失败：dispatcher 兜底（真守卫仍在 guard-base 里）
  }
  const entries = doc?.hooks?.PreToolUse;
  if (!Array.isArray(entries)) return false;
  return entries.some((entry) => {
    if (!matcherCovers(entry?.matcher, name)) return false;
    const hooks = Array.isArray(entry?.hooks) ? entry.hooks : [];
    return hooks.some((h) => typeof h?.command === 'string' && h.command.includes('guard-base'));
  });
}

if (projectRegistersGuard(projectRoot, tool)) process.exit(0);

const hookPath = path.join(projectRoot, '.dockmaster', 'hooks', 'guard-base.mjs');
if (!fs.existsSync(hookPath)) process.exit(0);
if (path.resolve(hookPath) === path.resolve(process.argv[1] ?? '')) process.exit(0); // 自引用防御

// ── 委托裁决 ────────────────────────────────────────────────────────────────
// stdin 原样转发（guard-base 自己解析 JSON）；cwd 对齐项目根，让它内部的 git
// 取证稳定命中该项目。委托失败放行（fail-open）：兜底带损坏不该把编辑全锁死，
// 项目级注册仍是主防线，这里 stderr 留痕即可。
const child = spawnSync(process.execPath, [hookPath], {
  cwd: projectRoot,
  input: raw,
  encoding: 'utf8',
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
  env: process.env,
});

if (child.error) {
  console.error(`[claude-dispatch] 委托 ${projectRoot} 的 guard-base.mjs 失败（已放行）：${child.error.message}`);
  process.exit(0);
}
if (child.stderr) process.stderr.write(child.stderr);
if (child.status === 2) process.exit(2);
if (child.status !== 0) {
  console.error(`[claude-dispatch] guard-base.mjs 异常退出（status ${child.status}），按放行处理；若反复出现请检查 ${projectRoot}/.dockmaster/`);
  process.exit(0);
}
process.exit(0);
