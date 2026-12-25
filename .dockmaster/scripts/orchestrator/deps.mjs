// worktree 依赖准备（自 orchestrator.mjs 抽出为可注入模块：orchestrator.mjs 顶层即执行
// main()，测试无法直接 import 它；单测经 opts.spawnFn 注入假 spawn 校验入参）。
// 全新 checkout 没有装好依赖，worker 的 test/build 门禁第一步就会失败，而 install 类命令
// 不在 worker 白名单里——环境准备是 orchestrator 的职责，不是 worker 的。
// 安装策略（2026-12-05 可移植性收口，两档互斥）：
//   ① package.json + package-lock.json 在场（可复现的真实 npm 项目）且缺 node_modules
//      → npm ci（历史行为，集成测试的轻量临时仓库无 lock 自动跳过、保持秒级）；
//   ② 非 npm 项目（无 lockfile）且 workflow.json setupCmd 已配置（uv sync / cmake -S . -B build
//      等）→ 跑 setupCmd 兜底（幂等性由 setupCmd 自身保证——与 feature-branch start 每次必跑
//      setupCmd 同口径）；既无 lockfile 又无 setupCmd → 跳过。
// 安装全程异步（2026-12-19 审查收口）：调用方 cmdRun 此刻持有任务锁，锁的活性靠主线程事件
// 循环上的心跳定时器。此前这里是 spawnSync——装依赖期间事件循环被冻结、心跳停更，超过 60 秒
// 即被别的进程判为陈锁接管，两个 worker 写同一个 worktree。
// 异步之后挂死的 npm ci / setupCmd 不会再因陈锁被接管，所以必须有超时：到期终止并 bail，
// 不让一次安装永久持有任务锁。
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

/** 装依赖的超时（缺省 30 分钟）；opts.timeoutMs 可覆盖。 */
const DEFAULT_INSTALL_TIMEOUT_MS = 30 * 60 * 1000;
/** 超时后的升级间隔：先 SIGTERM 给收尾时间，仍不退再 SIGKILL。 */
const KILL_ESCALATE_MS = 2_000;

/**
 * 异步跑一条命令、输出直通终端；退出后给 { status, timedOut? }（起不来 / 被信号杀死按 1）。
 * 两种调用形态与可注入的 spawnFn 契约一致：npm 走 (cmd, args, options)，setupCmd 走 (cmd, options)。
 */
function runInherit(cmd, args, options, timeoutMs) {
  const twoArgForm = Array.isArray(args) === false;
  const argv = twoArgForm ? [] : args;
  const { cwd, shell } = twoArgForm ? args ?? {} : options ?? {};
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, argv, { cwd, stdio: 'inherit', shell });
    } catch {
      resolve({ status: 1 });
      return;
    }
    let settled = false;
    let timedOut = false;
    let escalate;
    const settle = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(escalate);
      resolve({ status, ...(timedOut ? { timedOut: true } : {}) });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
      escalate = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }, KILL_ESCALATE_MS);
    }, timeoutMs);
    child.on('error', () => settle(1));
    child.on('close', (code) => settle(code ?? 1));
  });
}

export async function installWorkspaceDeps(worktree, taskId, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_INSTALL_TIMEOUT_MS;
  const spawnFn = opts.spawnFn ?? ((cmd, args, options) => runInherit(cmd, args, options, timeoutMs));
  const out = opts.log ?? (() => {});
  const bail = opts.die ?? ((msg, code) => { throw new Error(msg); });
  const setupCmd = typeof opts.setupCmd === 'string' ? opts.setupCmd.trim() : '';
  const pkg = path.join(worktree, 'package.json');
  const lock = path.join(worktree, 'package-lock.json');
  const modules = path.join(worktree, 'node_modules');
  if (fs.existsSync(modules)) return; // 依赖已就绪（node 项目装过即有 node_modules）
  if (fs.existsSync(pkg) && fs.existsSync(lock)) {
    out(`worktree ${taskId} 缺少 node_modules，先安装依赖（package-lock.json 锁定）……`);
    // Windows 的 npm 是 .cmd 包装，直调 ENOENT——win32 补 shell（与 gates.mjs runCmd、
    // claude-headless 的 claudeAvailable 同款）；参数是静态安全串，无注入面。
    const r = await spawnFn('npm', ['ci', '--no-fund', '--no-audit'], { cwd: worktree, stdio: 'inherit', shell: process.platform === 'win32' });
    if (r.status !== 0) bail(`worktree 依赖安装失败（${outcome(r, timeoutMs)}）。请在该 worktree 内手动 npm ci 后重跑 run/resume。`, r.status ?? 1);
    return;
  }
  // 非 npm 项目兜底：setupCmd 是通用环境准备口（feature-branch start 同款语义）
  if (setupCmd) {
    out(`worktree ${taskId} 缺少依赖安装痕迹（无 package-lock.json），按 workflow.json setupCmd 准备环境：${setupCmd}`);
    const r = await spawnFn(setupCmd, { cwd: worktree, stdio: 'inherit', shell: true });
    if (r.status !== 0) bail(`worktree 环境准备失败（setupCmd ${outcome(r, timeoutMs)}）。请在该 worktree 内手动执行 setupCmd 后重跑 run/resume。`, r.status ?? 1);
  }
}

function outcome(r, timeoutMs) {
  return r.timedOut ? `超过 ${Math.round(timeoutMs / 60_000)} 分钟未结束，已终止` : `exit ${r.status}`;
}
