// lanes.mjs — 任务车道（delivery lane）：卡面 kind → 分支前缀 / 合并顺序 / 回合并义务。
//
// 背景（2026-12-11 工作流评审）：feature-branch 此前只有一种分支类型（feature/<id>），
// hotfix 的「从生产分支开 + 发布后回合并」只能靠人带 hatch 手工执行——policy 拦一切
// 手工 git merge，finish 又只认 feature/ 前缀，等于把 GitFlow 里最危险的一步留给记性
// （忘记回合并 → 几周后静默回归）。车道把「交付路径」变成卡面可判定字段 + 工具支持：
//
//   feature  常规交付：从 baseBranch 开，合回 baseBranch
//   hotfix   主干先行：从 baseBranch 开、合回 baseBranch，随后必须 backport 到生产分支
//            （TBD 纪律：fix 先落主干，再 cherry-pick 到发布线，绝不反向）
//   chore    机械性改动（文案/配置/依赖/门禁）：同 feature，合并队列里排在 feature 之后
//   spike    探索/试验：同 feature，队列里最后处理，产物可以只留 NOTES 后丢弃
//
// 语义纪律：kind 是「走哪条交付路径」，与卡面 type（bugfix|feature|docs|deps|refactor，
// 描述改动语义）正交，两个字段刻意不合并——同一 type 可能走不同车道（docs 的线上热修
// vs 常规文档补全）；审查/分级只看 type，分支/合并/回合并只看 kind。
//
// 零第三方依赖（.dockmaster/ 工具链红线），纯函数无顶层副作用（测试直连）。

/** 车道全集；顺序即文档展示顺序，不承担优先级语义（优先级见 LANE_ORDER）。 */
export const LANES = Object.freeze(['feature', 'hotfix', 'chore', 'spike']);

/** 缺省车道：卡面不写 kind 的历史卡一律按 feature 走（1.0.0 不引入迁移）。 */
export const DEFAULT_LANE = 'feature';

/** 车道 → 分支前缀（任务分支名 = `${prefix}${task-id}`）。 */
export const LANE_PREFIX = Object.freeze({
  feature: 'feature/',
  hotfix: 'hotfix/',
  chore: 'chore/',
  spike: 'spike/',
});

/** 合并队列排序权重（小者先合并）：hotfix 抢在常规交付前，spike 探索最后。 */
export const LANE_ORDER = Object.freeze({ hotfix: 0, feature: 1, chore: 2, spike: 3 });

/** 归一化车道名：去空白 + 小写；空值回落缺省。未知值原样返回（由调用方校验拒绝）。 */
export function normalizeLane(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  return s || DEFAULT_LANE;
}

/** 是否为已知车道（卡面校验用；未知值必须显式拒绝，不能静默落到 feature）。 */
export function isKnownLane(raw) {
  return LANES.includes(normalizeLane(raw));
}

/** 任务分支名。未知车道回落缺省前缀（调用方应先 isKnownLane 校验，这里只防炸）。 */
export function branchForLane(kind, taskId) {
  const lane = normalizeLane(kind);
  const prefix = LANE_PREFIX[lane] ?? LANE_PREFIX[DEFAULT_LANE];
  return `${prefix}${taskId}`;
}

/**
 * 分支名 → { kind, taskId }；不属于任务车道（main、release/x、任意自定义分支）返回 null。
 * 供 list / finish / queue 从 worktree 现实反推车道（分支是唯一权威，不回头赌卡面）。
 */
export function parseTaskBranch(branch) {
  const m = /^(feature|hotfix|chore|spike)\/([a-z0-9][a-z0-9-]*)$/.exec(String(branch ?? ''));
  return m ? { kind: m[1], taskId: m[2] } : null;
}

/** 合并队列排序键（不可变值，便于排序比较与测试断言）。 */
export function laneRank(kind) {
  return LANE_ORDER[normalizeLane(kind)] ?? LANE_ORDER[DEFAULT_LANE];
}

/** 是否需要回合并：只有 hotfix 车道有这条义务（其余车道的产物只活在 baseBranch）。 */
export function requiresBackport(kind) {
  return normalizeLane(kind) === 'hotfix';
}

/** 车道展示名（日志/摘要用；保持英文标识，避免与卡面 type 的中文标签混淆）。 */
export function laneLabel(kind) {
  return normalizeLane(kind);
}
