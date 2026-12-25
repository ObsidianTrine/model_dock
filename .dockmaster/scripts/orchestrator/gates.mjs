// gates.mjs — orchestrator 六项静态门禁（docs 5.7）。
// 全部在 worktree 内执行；npm_test/tsc_build 失败进调试子循环，
// port_scan/native_scan 触红线直接 failed（红线不可调试）。
// 可移植性（2026-10-07）：buildCmd / protectedPorts / packageManager / corePaths 全部来自
// .dockmaster/workflow.json（见 workflow-config.mjs）；参数缺省时回落脚本锚定配置，
// 配置缺省（空）= 对应门禁跳过（返回 skipped，调用方仍记 pass 事件），不再假设 npm/SEA/特定端口。
//
// 配置来源收敛（2026-12-07 架构审查）：本模块此前用**默认参数** `loadWorkflowConfig()`
// （无 repoRoot = 锚定脚本自身所在仓库）兜底 buildCmd/lintCmd/protectedPorts/corePaths/
// packageManager/gateTimeoutMinutes。orchestrator.mjs 的调用点全部显式传 cfg，但只要有人
// 漏传，门禁就会静默读到**引擎自身仓库**的配置——多仓/临时仓场景下红线判据与超时全部错仓。
// 现在这些参数全部必传（缺省即「未配置」），本模块不再 import loadWorkflowConfig。

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isNpmFamily } from '../workflow-config.mjs';
import { isPathUnder } from '../policy.mjs';
import { pathUnderRoots } from './layout.mjs';
import { killTree } from './kill-tree.mjs';

/** 门禁命令缺省超时（与 workflow.json gateTimeoutMinutes 的缺省值一致）。
 *  orchestrator 侧应显式传 `cfg.gateTimeoutMinutes * 60_000`；本常量只是不读配置时的兜底。 */
export const DEFAULT_GATE_TIMEOUT_MS = 20 * 60_000;

export class GateError extends Error {
  constructor(name, message, output = '') {
    super(`[${name}] ${message}`);
    this.gate = name;
    this.output = output;
    this.kind = 'redline'; // redline = 直接 failed；caller 区分
  }
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}

/**
 * 跑 shell 命令（异步，捕获合并输出）。返回 Promise<{ ok, output, durationMs, exitCode, timedOut }>。
 * 用 spawn shell 模式：testCmd 来自 workflow.json，是任意 shell 片段。
 *
 * 必须拿到子进程 pid 做超时树杀：spawnSync 的 timeout 只杀 shell 直接子进程，
 * `npm test` 的 vitest/node 孙进程树全部成为孤儿——继续吃 CPU/句柄，还锁住 worktree
 * 文件令后续 fixup/finish 的 rename 报 EBUSY/EPERM（AGENTS.md 点名的 Windows 高频坑）。
 * 超时走 killTree（win32 taskkill /T /F；unix detached 进程组 kill(-pid)）。
 * 输出上限沿用 64MB 量级（超限停止累积，防无界缓冲）。
 * opts.inherit = stdio 直通（finish 的验证步骤要 live 输出；此时不捕获，output 为空）。
 * timeoutMs 由调用方从 cfg.gateTimeoutMinutes 派生（缺省 DEFAULT_GATE_TIMEOUT_MS）。
 */
export function runCmd(cmd, cwd, timeoutMs = DEFAULT_GATE_TIMEOUT_MS, opts = {}) {
  const inherit = opts.inherit === true;
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, {
      cwd,
      shell: true,
      stdio: inherit ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32', // unix 独立进程组：树杀 kill(-pid) 依赖它
    });
    const MAX_OUT = 64 * 1024 * 1024;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    timer.unref?.();
    if (!inherit) {
      child.stdout.on('data', (d) => {
        if (stdout.length < MAX_OUT) stdout += d;
      });
      child.stderr.on('data', (d) => {
        if (stderr.length < MAX_OUT) stderr += d;
      });
    }
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, exitCode: 1, output: `${cmd} 启动失败：${e.message}`, durationMs: Date.now() - started, timedOut: false });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        ok: !timedOut && code === 0,
        exitCode: timedOut ? 124 : (code ?? 1),
        output: inherit ? '' : `${stdout}\n${timedOut ? `[runCmd] 命令超时（${Math.round(timeoutMs / 1000)}s），已按进程树终止（含孙进程孤儿）` : stderr}`.trim(),
        durationMs: Date.now() - started,
        timedOut,
      });
    });
  });
}

/**
 * argv 形态的树安全子进程运行（spawnSync 的超时只杀直接子进程，finish 这类长任务
 * 被外层超时终止时其 testCmd 进程树会成为孤儿——Windows 锁 worktree 句柄致 EBUSY）。
 * detached（unix 进程组）+ 超时 killTree，输出按 maxBuffer 截断累积。
 * 返回 Promise<{ status, stdout, stderr, timedOut }>（status 在超时/信号终止时为 null）。
 */
export function runArgvTreeSafe(argv, { cwd, env, timeoutMs = 30 * 60_000, maxBuffer = 32 * 1024 * 1024 }) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      ...(env ? { env } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const cap = (s, chunk) => (s.length < maxBuffer ? s + chunk : s);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout = cap(stdout, d); });
    child.stderr.on('data', (d) => { stderr = cap(stderr, d); });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ status: null, stdout, stderr: `${stderr}\n${argv[0]} 启动失败：${e.message}`.trim(), timedOut: false });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: timedOut ? null : code, stdout, stderr, timedOut });
    });
  });
}

/** git diff develop...HEAD 的名称集合（A/M/D/R 全算改动面）。 */
export function changedFiles(cwd, baseBranch = 'develop') {
  const out = git(cwd, ['diff', '--name-only', `${baseBranch}...HEAD`]);
  // NOTES.md 是 feature-branch 工作流的交接元文件（finish 自动从分支移除，永不进主干），
  // worker git add -A 会把它带进提交——它不属于任务改动面，分级/范围检查统一豁免
  return out ? out.split('\n').filter((f) => f && f !== 'NOTES.md') : [];
}

/** diff 的新增行全文（只取 + 行、去掉 +++ 头），供红线扫描。 */
function addedLines(cwd, baseBranch) {
  const diff = git(cwd, ['diff', '-U0', `${baseBranch}...HEAD`]);
  const lines = [];
  let currentFile = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ b/')) currentFile = line.slice(6);
    else if (line.startsWith('+') && !line.startsWith('+++')) lines.push({ file: currentFile, text: line.slice(1) });
  }
  return lines;
}

/**
 * glob → RegExp：支持 `**`（跨段）、「双星 + 斜杠」前缀（零或多层目录）、`*`（单段内）、`?`。
 *
 * 2026-12-07 架构审查修正两处语义缺陷：
 *   ① 「双星 + 斜杠」前缀（`**` 后紧跟目录分隔符）此前被编译成「至少一层目录」，
 *      导致 `**` 加 `*.py` 组合**不匹配根级 `x.py`**——files_hint 这样写时根级改动会被
 *      误判为越界。现在该前缀表示「零或多层目录」；
 *   ② 模式里的反斜杠（Windows 习惯写法）此前被当转义符，而 git 输出恒为正斜杠 →
 *      反斜杠写法永不命中。两端统一归一为正斜杠。
 * 不支持 `{}` 与 `!` 取反（需要时在 files_hint 里写多条）。
 * 占位符用纯 ASCII（@…@）：转义步骤不碰 `@`，且占位符本身不含 `*`/`?`，不会被后续替换误伤。
 */
export function globToRegExp(pattern) {
  const re = String(pattern ?? '')
    .replace(/\\/g, '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '@@GSSLASH@@') // **/ → 零或多层目录（必须先于 ** 处理）
    .replace(/\*\*/g, '@@GS@@') // ** → 任意跨段
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/@@GSSLASH@@/g, '(?:.*/)?')
    .replace(/@@GS@@/g, '.*');
  return new RegExp(`^${re}$`);
}

function matchesAny(file, patterns) {
  const f = String(file ?? '').replace(/\\/g, '/');
  return (patterns ?? []).some((p) => globToRegExp(p).test(f));
}

// ---------------------------------------------------------------------------
// 六项门禁
// ---------------------------------------------------------------------------

/** npm_test：worktree 内跑 workflow.json 的 testCmd。（async：runCmd 拿 pid 做超时树杀） */
export async function gateNpmTest(cwd, testCmd, opts = {}) {
  const r = await runCmd(testCmd, cwd, opts.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS);
  if (!r.ok) throw new GateError('npm_test', `testCmd 退出码 ${r.exitCode}`, r.output);
  return r;
}

/**
 * tsc_build：跑 workflow.json 的 buildCmd（产物不进仓库，只为验证构建/类型正确）。
 * buildCmd 未配置（null/空）→ 跳过（skipped: true），调用方照常记 pass 事件。
 */
export async function gateTscBuild(cwd, buildCmd, opts = {}) {
  if (!buildCmd) return { ok: true, skipped: true };
  const r = await runCmd(buildCmd, cwd, opts.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS);
  if (!r.ok) throw new GateError('tsc_build', `${buildCmd} 退出码 ${r.exitCode}`, r.output);
  return r;
}

/**
 * lint：跑 workflow.json 的 lintCmd（业界共识：lint/类型检查是独立确定性门禁，
 * 比 testCmd 粒度细、比 LLM 审查可靠）。未配置 → 跳过；失败进调试子循环（与 build 同级）。
 */
export async function gateLint(cwd, lintCmd, opts = {}) {
  if (!lintCmd) return { ok: true, skipped: true };
  const r = await runCmd(lintCmd, cwd, opts.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS);
  if (!r.ok) throw new GateError('lint', `${lintCmd} 退出码 ${r.exitCode}`, r.output);
  return r;
}

/** typecheck：跑 workflow.json 的 typecheckCmd。语义与 lint 同（未配置跳过、失败可调试）。 */
export async function gateTypecheck(cwd, typecheckCmd, opts = {}) {
  if (!typecheckCmd) return { ok: true, skipped: true };
  const r = await runCmd(typecheckCmd, cwd, opts.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS);
  if (!r.ok) throw new GateError('typecheck', `${typecheckCmd} 退出码 ${r.exitCode}`, r.output);
  return r;
}

/**
 * ui_check：跑 workflow.json 的 uiCheckCmd（Web 控制台沙箱冒烟——脚本自备
 * 隔离 home 与进程清理，orchestrator 不感知细节）。
 * 任务卡未声明 ui_check 时调用方根本不调这里；命令未配置 → 跳过。
 * 失败进调试子循环（与 build 同级），不是红线。
 */
export async function gateUiCheck(cwd, uiCheckCmd, opts = {}) {
  if (!uiCheckCmd) return { ok: true, skipped: true };
  const r = await runCmd(uiCheckCmd, cwd, opts.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS);
  if (!r.ok) throw new GateError('ui_check', `uiCheckCmd 退出码 ${r.exitCode}`, r.output);
  return r;
}

/**
 * port_scan：只扫代码根（cfg.layout.codeRoots）新增行里的 listen/端口绑定模式（docs 5.7——
 * 测试与文档合法提及受保护端口不算红线，红线是"让服务监听保护端口"）。
 * ports / layout 由调用方从 cfg 显式传入（2026-12-07：不再回落脚本锚定配置）；
 * ports 为空数组 = 跳过。
 */
export function gatePortScan(cwd, baseBranch = 'develop', ports = [], layout = undefined) {
  const portList = ports ?? [];
  if (!portList.length) return { ok: true, skipped: true, scanned: 0 };
  const codeRoots = layout?.codeRoots ?? [];
  const lines = addedLines(cwd, baseBranch).filter((l) => pathUnderRoots(l.file, codeRoots));
  const alt = portList.join('|');
  const patterns = [
    new RegExp(`listen\\s*\\(\\s*['"\`]?(?:${alt})\\b`),
    new RegExp(`listen\\s*\\(\\s*(?:.*,\\s*)?['"\`]?(?:${alt})\\b`),
    new RegExp(`['"\`]?(?:${alt})['"\`]?\\s*[,)]\\s*['"\`]?127\\.0\\.0\\.1`),
    new RegExp(`\\b([A-Z_]*PORT[A-Z_]*)\\s*=\\s*['"\`]?(?:${alt})\\b`),
  ];
  for (const { file, text } of lines) {
    for (const re of patterns) {
      if (re.test(text)) {
        throw new GateError('port_scan', `代码新增行命中受保护端口红线（${portList.join('/')}）：${file}: ${text.trim()}`);
      }
    }
  }
  return { ok: true, scanned: lines.length };
}

/**
 * native_scan：diff 触及 package.json → 新增依赖不得含 native addon 痕迹。
 * 仅 npm 系项目（workflow.json packageManager ∈ npm/pnpm/yarn/bun）启用；其余跳过。
 */
export function gateNativeScan(cwd, baseBranch = 'develop', packageManager = null) {
  if (!isNpmFamily(packageManager)) return { ok: true, skipped: true, checked: false };
  const changed = changedFiles(cwd, baseBranch);
  if (!changed.includes('package.json')) return { ok: true, checked: false };

  const readDeps = (commit) => {
    try {
      return JSON.parse(git(cwd, ['show', `${commit}:package.json`]));
    } catch {
      return {};
    }
  };
  const base = readDeps(`${baseBranch}`);
  const head = readDeps('HEAD');
  const newDeps = [];
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const b = base[section] ?? {};
    const h = head[section] ?? {};
    for (const name of Object.keys(h)) if (!(name in b)) newDeps.push(name);
  }
  for (const name of newDeps) {
    const pkgDir = path.join(cwd, 'node_modules', ...name.split('/'));
    if (!fs.existsSync(pkgDir)) continue; // 未安装的依赖无法本地检查，留给 CI
    const hits = [];
    scanNative(pkgDir, pkgDir, hits, 0);
    if (hits.length) {
      throw new GateError('native_scan', `新增依赖 ${name} 含 native addon 痕迹（违反项目依赖约束，见 workflow.json）：\n  ${hits.join('\n  ')}`);
    }
  }
  return { ok: true, checked: true, newDeps };
}

function scanNative(root, dir, hits, depth) {
  if (depth > 4 || hits.length > 5) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name === '.bin' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (['prebuilds', 'build'].includes(e.name)) hits.push(path.relative(root, p));
      else scanNative(root, p, hits, depth + 1);
    } else if (/\.(node|gyp)$/.test(e.name) || e.name === 'binding.gyp') {
      hits.push(path.relative(root, p));
    }
  }
}

/**
 * scope_purity：改动超出 files_hint → 返回越界文件列表。
 * 缺省**只警告不阻塞**（历史行为：越界信息进事件线与 XTE 偏航观测，由 LLM 审查与人工闸门兜底）。
 * 2026-12-07 架构审查：这一档此前**恒 ok:true**，越界改动只留一行事件——项目可经
 * workflow.json `scopePurity.block: true` 升级为阻断（抛 GateError，调用方按红线处理）。
 * opts.block 由调用方从 cfg.scopePurity.block 传入。
 */
export function gateScopePurity(cwd, filesHint, baseBranch = 'develop', opts = {}) {
  const changed = changedFiles(cwd, baseBranch);
  const outside = changed.filter((f) => !matchesAny(f, filesHint));
  if (opts.block === true && outside.length) {
    throw new GateError(
      'scope_purity',
      `改动超出任务卡 files_hint 声明范围（${outside.length} 个文件）：\n  ${outside.join('\n  ')}`,
    );
  }
  return { ok: true, outside };
}

/**
 * cli_entry：diff 触及 workflow.json corePaths 的任一路径 → 人工闸门标红。
 * 返回被触及的核心路径条目列表（空数组 = 未触及）；corePaths 缺省空 = 永不标红。
 * 按路径段前缀判（与 classifyChange / hitsCoreOrRelease 同口径）：目录条目罩住其下全部文件。
 */
export function gateCliEntry(cwd, baseBranch = 'develop', corePaths = []) {
  const changed = changedFiles(cwd, baseBranch);
  return (corePaths ?? []).filter((p) => changed.some((f) => isPathUnder(f, p)));
}
