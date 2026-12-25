// integration.mjs — 整合路径（feature-branch 整合核心 ↔ 编排器侧：闸门 approve / 合并列车）共享的常量与纯函数。
//
// 为什么单独一个模块：编排器侧的 gate.mjs / merge-train.mjs 都会把整个 orchestrator.mjs 拖进
// 导入方进程，feature-branch.mjs（整合子进程）不能 import 它们；两边必须一致的数只能住在这个
// 无依赖的小模块里——退出码是「编排器据 finish 的退出码选处置」的接口契约，复查次数与各项
// 有界等待决定编排器侧外层超时必须罩得住的重试轮数。
// 零第三方依赖；无模块级可变状态。

/** finish 的 rebase 冲突退出码（与一般失败 1 区分）：编排器据此走冲突回炉，而不是当失败。 */
export const EXIT_CONFLICT = 3;
/** finish 的整合验证失败退出码（同步成功、testCmd 红）：编排器同样走回炉——文本合得上、行为合不上。 */
export const EXIT_VERIFY_FAILED = 4;

/**
 * 锁外「同步 → 验证」后复查基准 tip 的尝试上限：复查失效就放锁重来，超过它回落锁内全量
 * （持锁期间基准不会被其它 finish 推进，保证收敛）。批量整合（integrateBatch）同一口径——
 * 连续失效整批作废后逐张整合。编排器侧的外层超时预算（finishBudgetMs / trainBudgetMs）按它
 * 放大，别让合法重试在半路被外层收割。
 */
export const INTEGRATE_CAS_ATTEMPTS = 3;

/** 等编排器静默的上限（整合测试窗口不得与编排器活跃期重叠）。 */
export const QUIET_WAIT_MAX_MS = 10 * 60_000;

/** 落钩前等整合锁的上限（FINISH_LOCK_WAIT_SECONDS，缺省 1500s；0 = 不等、立即失败）。 */
export function lockWaitCapMs() {
  const raw = process.env.FINISH_LOCK_WAIT_SECONDS;
  if (raw === undefined || raw.trim() === '') return 1500 * 1000;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n >= 0 ? n * 1000 : 1500 * 1000;
}

/** 单条验证命令（testCmd）的超时上限，对齐 orchestrator 门禁的 runCmd 20min 口径。 */
export function verifyCmdTimeoutMs() {
  const raw = process.env.FINISH_TESTCMD_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === '') return 20 * 60_000;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : 20 * 60_000;
}

/**
 * 单卡整合（feature-branch.mjs integrateTask 全路径）的合法最坏耗时：锁外「同步 → 验证」被复查
 * 判失效重来至多 INTEGRATE_CAS_ATTEMPTS 轮，再回落锁内一轮；每轮落钩前等一次整合锁，验证一轮
 * 含至多两次等静默与两遍验证命令（撞窗签名触发的自动重跑：等静默再跑一遍）。
 * 调用方的外层超时必须 ≥ 它——外层先到期会把「还在合法排队 / 重试」的整合整树杀掉、任务误判
 * 失败。外层超时只是兜底网：每一步自身都有界，这里取「绝对最坏」是为了绝不错杀合法重试。
 */
export function integrateWorstCaseMs({ lockWaitMs = lockWaitCapMs(), testCmdCount = 1 } = {}) {
  const roundMs = 2 * QUIET_WAIT_MAX_MS + 2 * Math.max(1, testCmdCount) * verifyCmdTimeoutMs();
  return (INTEGRATE_CAS_ATTEMPTS + 1) * (roundMs + lockWaitMs);
}
