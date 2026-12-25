#!/usr/bin/env node
// guard-base.mjs — PreToolUse hook. 注册真源在 .dockmaster/hosts/claude.json
// （Claude Code，同步进 .claude/settings.json）与 .dockmaster/hosts/zcode.json
// （ZCode，同步进 .zcode/config.json）——改注册改那里再跑 host-sync.mjs；
// 机器级兜底由 .dockmaster/hooks/claude-dispatch.mjs 转发到本文件（项目未注册时生效）。
// Blocks direct Edit/Write/MultiEdit/NotebookEdit on files of the current repo
// while the checked-out branch is a protected base branch, forcing agents through
// the feature-branch worktree workflow (.dockmaster/workflows/feature-branch.md).
// Matrix (branch hygiene rules, policy.mjs / workflow.json 决定): code files are
// blocked on every protected branch; non-source documents (*.md/*.txt/*.rst/… —
// see DOC_FILE_RE in policy.mjs) are allowed on the merge target only. Release-side
// protected branches accept merges only — nothing lands there directly (docs included).
//
// Files that live in a separate git worktree (e.g. .dockmaster/worktrees/<task-id>/)
// are exempt: editing there IS the sanctioned feature-branch workflow.
//
// Escape hatch (must be justifiable to the user):
//   set AGENTS_ALLOW_BASE_EDIT=1 to bypass for the session (engine-wide name).
//
// Hook contract: exit 0 = allow; exit 2 = block, stderr is fed back to the model.
//
// 策略守护完整版（Phase 2）：裁决规则集中在 .dockmaster/scripts/policy.mjs
// （evaluateBranchEdit），本文件只剩 git/路径取证 + 壳；拦截均写审计日志。

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateBranchEdit, audit, isDocFile } from '../scripts/policy.mjs';

let raw = '';
for await (const chunk of process.stdin) raw += chunk;

let input;
try {
  input = JSON.parse(raw);
} catch {
  process.exit(0); // not our concern if we can't parse the event
}

const tool = String(input.tool_name || '');
if (!['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) process.exit(0);

const filePath = input.tool_input?.file_path || input.tool_input?.notebook_path || '';

// Windows 的 \\?\ 扩展前缀：fs.realpath 可能返回它，而 git 不接受带前缀的 cwd / -C 路径。
// 一旦 git 因此起不来，branch / root 全取空，裁决会误判为「非基准分支 / 无法定位仓库」→ 放行。
// 统一剥掉前缀再交给 git 和比较逻辑（UNC 形式是 \\?\UNC\server\share，剥后要补回 \\）。
const stripExt = (p) => {
  if (!p || process.platform !== 'win32') return p;
  if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice(8)}`;
  return p.startsWith('\\\\?\\') ? p.slice(4) : p;
};

function git(args) {
  try {
    const cwd = stripExt(process.cwd());
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return '';
  }
}

// 「文件在本仓库」的判定只比 git 产出的 repoRoot/fileRoot，不用 Node 侧解析的 filePath 字符串：
// Windows 8.3 短名下（CI 的 TEMP=C:\Users\RUNNER~1\...，git 输出 runneradmin 长名）fs.realpath
// 不展开短名，filePath 与 repoRoot 的字符串比对永远失配（Windows CI 曾因此漏拦）。git 认得
// 短名路径且稳定输出长名——fileRoot === repoRoot 即充分判定。fileRoot 经最近存在的祖先目录
// 取证，覆盖 Write 新建嵌套文件（目标目录尚不存在）的场景。
function nearestExistingDir(p) {
  for (let cur = stripExt(path.resolve(p)); ;) {
    try {
      fs.statSync(cur);
      return cur;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return cur;
      cur = parent;
    }
  }
}

// escape hatch（廉价，先查——放行时省掉下面全部 git 取证）：
// AGENTS_ALLOW_BASE_EDIT=1 是引擎唯一规范名（1.0.0 起无历史别名）。
if (process.env.AGENTS_ALLOW_BASE_EDIT === '1') {
  audit({ hook: 'guard-base', tool, decision: 'allowed', reason: 'escape hatch AGENTS_ALLOW_BASE_EDIT=1', target: filePath });
  process.exit(0);
}

// 一次取证拿 branch/root/common（原热路径为省 ~25ms 在特性分支上跳过取证，导致
// “主检出切到 feature 后直接编辑”漏拦；此处改为统一取证）。mainRoot 用于区分
// 主检出（--git-common-dir 的父目录）与 linked worktree（.dockmaster/worktrees/<id>）。
const rev = git(['rev-parse', '--abbrev-ref', 'HEAD', '--show-toplevel', '--git-common-dir']);
const [branch, root, commonDir] = rev.split(/\r?\n/).map((s) => s.trim());
const mainRoot = commonDir
  ? path.dirname(path.isAbsolute(commonDir) ? commonDir : path.resolve(stripExt(process.cwd()), commonDir))
  : '';
const fileRoot = filePath
  ? git(['-C', nearestExistingDir(path.dirname(filePath)), 'rev-parse', '--show-toplevel'])
  : '';

const verdict = evaluateBranchEdit({
  branch,
  repoRoot: stripExt(root ? path.resolve(root) : ''),
  fileRoot: stripExt(fileRoot ? path.resolve(fileRoot) : ''),
  filePath,
  mainRoot: stripExt(mainRoot ? path.resolve(mainRoot) : ''),
});
if (verdict.allowed) {
  audit({ hook: 'guard-base', tool, decision: 'allowed', reason: verdict.reason, target: filePath });
  process.exit(0);
}

audit({ hook: 'guard-base', tool, decision: 'blocked', reason: verdict.reason, target: filePath });
// 到达拦截处且文件是文档 ⇒ 当前分支必为「非合并目标的基准分支」（合并目标分支放行文档
// 直改，见 policy.mjs evaluateBranchEdit），无需再比对分支名——文案随 baseBranch 配置走。
const mainDocsHint = verdict.rule !== 'main-checkout' && isDocFile(filePath)
  ? `Docs are no exception on protected non-target branches: edit them on the merge target branch — this branch only accepts merges.\n`
  : '';
const mainCheckoutHint = verdict.rule === 'main-checkout'
  ? `The MAIN checkout must stay on the merge target branch; switch it back before continuing, and edit only inside the linked worktree (.dockmaster/worktrees/<task-id>/...).\n`
  : '';
console.error(
  `[feature-branch guard] Direct ${tool} on "${filePath}" is blocked: the repo is checked out on "${branch}".\n` +
    mainCheckoutHint +
    mainDocsHint +
    `Use the feature-branch workflow instead (see .dockmaster/workflows/feature-branch.md):\n` +
    `  1. node .dockmaster/scripts/feature-branch.mjs start <task-id>\n` +
    `  2. Edit the SAME file via its path under the printed worktree (.dockmaster/worktrees/<task-id>/...)\n` +
    `  3. Commit + run the verification command (workflow.json testCmd) inside the worktree, then: node .dockmaster/scripts/feature-branch.mjs finish <task-id>\n` +
    `If this edit genuinely must land on ${branch} directly (rare), set AGENTS_ALLOW_BASE_EDIT=1 and say why.`
);
process.exit(2);
