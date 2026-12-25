// spawn-support.mjs — 后端 spawn 的公共收尾件：子进程 env 构造与 stdin 投递。
// 2026-12-19 审查收口。此前四个后端各自展开 `{ ...process.env, ...envPatch }`（编排器的全部
// 环境变量原样下传 worker），并用裸 `child.stdin.write(prompt)` 投递 prompt（管道先断即未捕获
// 异常）。两件事都与后端无关，收在这里一处维护。

import { loadWorkflowConfig } from '../../workflow-config.mjs';
import { SCHED_LOCK_ENV } from '../run-lock.mjs';

/**
 * 不下传给 worker 子进程的编排器控制面变量：
 *   - 审批回调凭据与外发通道（`${envPrefix}_LARK_VERIFICATION_TOKEN` / `_LARK_SIGN_SECRET` /
 *     `_NIGHTLY_WEBHOOK` / `_ORCH_WEBHOOK`）——worker 拿到 verification token 就能向本机的审批
 *     监听器伪造「人工批准」；
 *   - 网关与海况的管理 token（`ORCH_GATEWAY_ADMIN_TOKEN` / `ORCH_SEA_ADMIN_TOKEN`）——worker CLI
 *     只需要模型凭据，不需要管理面；
 *   - 调度锁豁免标记（`ORCH_SCHED_LOCK_HELD`）——它沿子进程树无界继承，worker 及其拉起的测试
 *     脚本再调 drain/nightly 会跳过调度锁。
 * 模型凭据（tier token、网关配置）由调用方经 envPatch 显式追加，不在此列。
 */
export function controlPlaneEnvNames(envPrefix = loadWorkflowConfig().envPrefix) {
  return [
    `${envPrefix}_LARK_VERIFICATION_TOKEN`,
    `${envPrefix}_LARK_SIGN_SECRET`,
    `${envPrefix}_NIGHTLY_WEBHOOK`,
    `${envPrefix}_ORCH_WEBHOOK`,
    'ORCH_GATEWAY_ADMIN_TOKEN',
    'ORCH_SEA_ADMIN_TOKEN',
    SCHED_LOCK_ENV,
  ];
}

/**
 * worker 子进程的环境：继承当前环境，剔掉控制面变量，再叠加本会话显式追加的 envPatch
 * （envPatch 里点名要带的变量以调用方为准）。
 */
export function workerEnv(envPatch, { env = process.env, envPrefix } = {}) {
  const out = { ...env };
  for (const name of controlPlaneEnvNames(envPrefix)) delete out[name];
  return Object.assign(out, envPatch ?? {});
}

/**
 * 向子进程 stdin 投递 prompt 并半关写入端。管道先断（CLI 提前退出、没读完 stdin、prompt 超过
 * 管道缓冲）时 write/end 以 EPIPE 异步报错——不挂监听就是未捕获异常，整个 run 进程当场崩溃
 * （2026-12-19 审查实测：prompt 超 64KB 且 CLI 未读完即退出必现）。只记录、不抢跑：管道先断时
 * CLI 的 close 才是结局——退出码与 stderr 尾巴（429、Invalid API key…）驱动既有的瞬态识别与重试；
 * 在这里 reject 会把它们全丢掉，上游没有 catch，卡直接落 blocked（2026-12-19 审查）。监听器留在
 * 管道上，之后同类错误不再外抛。
 * @param {{ stdin?: import('node:stream').Writable | null }} child
 * @param {(err: Error) => void} onError 只做记录（后端把它并进 stderrTail）
 */
export function writePrompt(child, prompt, onError = () => {}) {
  const stdin = child?.stdin;
  if (!stdin) return;
  const fail = (err) => onError(new Error(`向 CLI 的 stdin 写入 prompt 失败（${err?.code ?? err?.message ?? '管道已关闭'}）——CLI 可能提前退出或未读取 stdin`));
  stdin.on('error', fail);
  try {
    stdin.write(prompt);
    stdin.end();
  } catch (err) {
    fail(err);
  }
}
