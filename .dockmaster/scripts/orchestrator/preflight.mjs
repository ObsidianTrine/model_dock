// preflight.mjs — 门禁预检（gate preflight，2026-12-07 质量专项 P0-2）。
// 背景（VDR: docs-smoke-mock 实证）：门禁在当前环境必挂时（npm_test 跑在无 npm 仓），
// worker 连烧 N 轮注定失败的调试迭代直到人工 abandon——环境性问题应拦在 spawn 之前，
// 省一程注定失败的迭代。流程：worktree_ready 之后、首次 worker spawn 之前，在**零改动的
// 基准 worktree** 上跑一遍 testCmd——基准都红 = 门禁必挂 = 拒派。
//
// fail-open / fail-closed 边界（显式声明）：
//   - exit != 0  → fail-closed：卡转 blocked（调用方落位），原因=门禁环境性失败；
//   - 预检超时   → fail-open：照常派发——预检超时上限独立且小（缺省 5min），超时更可能是
//                  门禁本身慢而非环境坏；拒派误伤的代价高于放行。
//   - testCmd 未配置 → skipped（无可预检）。
// 只对新鲜任务跑（无 worker_spawned 事件）：resume/fixup 时 worktree 已有改动，基准态
// 不存在，预检不可判定。幂等由调用方的事件判定承担。

import { runCmd } from './gates.mjs';

/** 预检超时缺省（分钟）：与 gateTimeoutMinutes 取 min——配置的门禁更短就按门禁。 */
export const PREFLIGHT_DEFAULT_TIMEOUT_MIN = 5;

/**
 * 是否需要预检（纯函数）：仅新鲜任务（事件时间线无 worker_spawned）需要——
 * resume/fixup 时基准态已不存在，预检不可判定也不该重跑。
 */
export function preflightNeeded(events) {
  return !((events ?? []).some((e) => e.type === 'worker_spawned'));
}

/** 输出尾部截断（纯函数）：预检失败事件只留尾部 ≤maxLines 行非空输出。 */
export function extractOutputTail(output, maxLines = 100) {
  const lines = String(output ?? '').split(/\r?\n/).filter((l) => l.trim());
  return lines.slice(-maxLines).join('\n');
}

/** 预检超时（纯函数）：min(gateTimeoutMinutes, gatePreflight.timeoutMinutes)，缺省 5min。 */
export function resolvePreflightTimeoutMs(cfg) {
  const gateMin = Number.isFinite(cfg?.gateTimeoutMinutes) && cfg.gateTimeoutMinutes > 0 ? cfg.gateTimeoutMinutes : 20;
  const pfMin = Number.isFinite(cfg?.gatePreflight?.timeoutMinutes) && cfg.gatePreflight.timeoutMinutes > 0
    ? cfg.gatePreflight.timeoutMinutes
    : PREFLIGHT_DEFAULT_TIMEOUT_MIN;
  return Math.min(gateMin, pfMin) * 60_000;
}

/**
 * 预检命令解析（纯函数）：与 workflow-config.mjs 的 testCmd 三形态对齐
 * （字符串 | 数组 | {win32,unix} 平台映射）。无配置返回 null（skipped）。
 */
export function preflightTestCmd(cfg) {
  const tc = cfg?.testCmd;
  if (!tc) return null;
  if (Array.isArray(tc)) return tc.length ? tc.join(' && ') : null;
  if (typeof tc === 'object') {
    const pick = process.platform === 'win32' ? (tc.win32 ?? tc.unix) : (tc.unix ?? tc.win32);
    return pick ? String(pick) : null;
  }
  return String(tc);
}

/**
 * 跑一次门禁预检。返回：
 *   { ok:true, skipped:true, reason }            —— 无命令/超时 fail-open
 *   { ok:true, durationMs }                       —— 基准绿，照常派发
 *   { ok:false, gate, outputTail, exitCode, durationMs } —— 基准红，调用方拒派
 * runCmdFn 注入（gates.mjs runCmd 同款：树杀/输出上限；测试用假替身）。
 */
export async function runGatePreflight({ cfg, worktree, runCmdFn = runCmd } = {}) {
  const cmd = preflightTestCmd(cfg);
  if (!cmd) return { ok: true, skipped: true, reason: 'testCmd 未配置——无可预检' };
  const r = await runCmdFn(cmd, worktree, resolvePreflightTimeoutMs(cfg));
  if (r.timedOut) return { ok: true, skipped: true, reason: `预检超时（fail-open，照常派发）：${cmd}` };
  if (r.ok) return { ok: true, durationMs: r.durationMs };
  return {
    ok: false,
    gate: 'preflight',
    outputTail: extractOutputTail(r.output),
    exitCode: r.exitCode,
    durationMs: r.durationMs,
  };
}
