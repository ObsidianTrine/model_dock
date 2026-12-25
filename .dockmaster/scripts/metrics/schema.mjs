// schema.mjs — Dockmaster 指标事实层：事件规范、事实封装、schema 版本。
//
// 设计原则（.dockmaster/reference/metrics.md）：
//   1. 原始 events.jsonl 是唯一真相；facts 是可重建的派生层。
//   2. 任何事实都带稳定 fact_id（内容哈希），重复 ingest 幂等。
//   3. 缺失数据标 unknown，绝不用 0 冒充。
//   4. 引擎代码零项目字面量；项目差异只经 project/metrics.json 注入。

import crypto from 'node:crypto';

/** 事实层 schema 版本。升级时同步 reference/metrics.md 与 metrics doctor。 */
export const FACT_SCHEMA = 'dockmaster.fact/v1';
/** 项目指标配置 schema 版本。 */
export const PROJECT_SCHEMA = 'dockmaster.metrics.project/v1';
/** 实验定义 schema 版本。 */
export const EXPERIMENT_SCHEMA = 'dockmaster.metrics.experiment/v1';

/** 任务漏斗的阶段顺序（也是报告与 SLO 的公共口径）。 */
export const FUNNEL_STAGES = [
  'submitted',
  'dispatched',
  'worker_done',
  'gate_pass',
  'review_pass',
  'approved',
  'merged',
  'stable',
];

/** 事件 → 阶段。未知类型归 intake（不影响漏斗，doctor 会提示未登记类型）。 */
const STAGE_BY_TYPE = {
  task_accepted: 'intake',
  tier_resolved: 'intake',
  task_submitted: 'intake',
  dispatch_selected: 'intake',
  dispatch_advisory: 'intake',
  dispatch_held: 'intake',
  dispatch_hold: 'intake',
  weather_hold: 'intake',
  pilotage_required: 'intake',
  card_rejected: 'intake',
  experiment_assigned: 'intake',
  worktree_ready: 'dispatch',
  harness_provisioned: 'dispatch',
  harness_provision_failed: 'dispatch',
  harness_revoked: 'dispatch',
  worker_spawned: 'execute',
  worker_turn: 'execute',
  worker_done: 'execute',
  worker_retry: 'execute',
  worker_stderr_tail: 'execute',
  budget_profile: 'execute',
  budget_baseline: 'execute',
  budget_snapshot: 'execute',
  budget_low_fuel: 'execute',
  debug_iteration: 'execute',
  acceptance_shortfall: 'execute',
  circuit_breaker: 'execute',
  speculative_resume: 'execute',
  engine_escalated: 'execute',
  follow_up: 'execute',
  follow_up_delivered: 'execute',
  prompt_file_ref: 'execute',
  watchdog_suspect: 'execute',
  watchdog_disabled: 'execute',
  watchdog_error: 'execute',
  xte_alarm: 'execute',
  gate_preflight_ok: 'gate',
  gate_preflight_failed: 'gate',
  gate_result: 'gate',
  review_spawned: 'review',
  review_verdict: 'review',
  review_iteration: 'review',
  review_verdict_retry: 'review',
  review_critic_degraded: 'review',
  review_engine_failed: 'review',
  review_backend_fallback: 'review',
  change_classification: 'merge',
  auto_merge: 'merge',
  auto_merge_decision: 'merge',
  human_gate: 'merge',
  awaiting_human: 'merge',
  merged: 'merge',
  merge_lock_wait: 'merge',
  failed: 'terminal',
  blocked: 'terminal',
  incident_archived: 'terminal',
  postmerge_incident: 'postmerge',
  reverted: 'postmerge',
};

/** 事件 → 行为主体。 */
const ACTOR_BY_TYPE = {
  worker_spawned: 'worker',
  worker_turn: 'worker',
  worker_done: 'worker',
  worker_retry: 'worker',
  worker_stderr_tail: 'worker',
  gate_result: 'gate',
  gate_preflight_ok: 'gate',
  gate_preflight_failed: 'gate',
  review_spawned: 'reviewer',
  review_verdict: 'reviewer',
  review_iteration: 'reviewer',
  review_verdict_retry: 'reviewer',
  review_critic_degraded: 'reviewer',
  review_engine_failed: 'reviewer',
  human_gate: 'human',
  auto_merge: 'orchestrator',
  auto_merge_decision: 'orchestrator',
  merged: 'orchestrator',
  failed: 'orchestrator',
  blocked: 'orchestrator',
  postmerge_incident: 'external',
  reverted: 'external',
};

export function stageOf(type) {
  return STAGE_BY_TYPE[type] ?? 'unknown';
}

export function actorOf(type) {
  return ACTOR_BY_TYPE[type] ?? 'orchestrator';
}

/** 事件结果：pass / fail / skip / unknown。解析口径写死在这里，避免各消费方各算一套。 */
export function outcomeOf(type, raw = {}) {
  if (type === 'gate_result') {
    if (raw.skipped === true || raw.result === 'skipped') return 'skip';
    return raw.result === 'pass' ? 'pass' : raw.result === 'fail' ? 'fail' : 'unknown';
  }
  if (type === 'review_verdict') {
    const n = Number(raw.union_blockers ?? raw.blockers);
    if (!Number.isFinite(n)) return 'unknown';
    return n > 0 ? 'fail' : 'pass';
  }
  if (type === 'worker_done') {
    if (raw.status === 'stuck') return 'fail';
    if (raw.status === 'done') return 'pass';
    return 'unknown';
  }
  if (type === 'merged' || type === 'auto_merge') return 'pass';
  if (type === 'failed' || type === 'blocked') return 'fail';
  if (type === 'human_gate') {
    if (raw.decision === 'approved') return 'pass';
    if (raw.decision === 'rejected') return 'fail';
    return 'unknown';
  }
  if (type === 'gate_preflight_failed' || type === 'harness_provision_failed') return 'fail';
  if (type === 'gate_preflight_ok' || type === 'harness_provisioned') return 'pass';
  return 'unknown';
}

/** 稳定序列化：对象键递归排序，保证同一内容得到同一 fact_id。 */
export function stableStringify(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/** 事件稳定 id：task + seq + type + 原始内容。同一事件重复读取得到同一 id。 */
export function eventFactId(taskId, raw) {
  return `evt_${sha256(`${taskId}\u0000${raw.seq}\u0000${raw.type}\u0000${stableStringify(raw)}`)}`;
}

/** 任务元信息事实 id：卡片内容或事件首条决定；同内容幂等。 */
export function taskFactId(taskId, seed) {
  return `task_${sha256(`${taskId}\u0000${seed}`)}`;
}

/**
 * 把一行原始事件封装成事实。
 * @param {string} taskId
 * @param {object} raw 原始事件（ts/seq/type + 任意字段）
 * @returns {object} fact
 */
export function normalizeEvent(taskId, raw) {
  const seq = Number(raw?.seq);
  const type = String(raw?.type ?? 'unknown');
  const attrs = {};
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (k === 'ts' || k === 'seq' || k === 'type') continue;
    attrs[k] = v;
  }
  return {
    schema: FACT_SCHEMA,
    fact_id: eventFactId(taskId, raw ?? {}),
    kind: 'event',
    task_id: taskId,
    seq: Number.isFinite(seq) ? seq : null,
    ts: String(raw?.ts ?? ''),
    type,
    stage: stageOf(type),
    actor: actorOf(type),
    outcome: outcomeOf(type, raw ?? {}),
    duration_ms: Number.isFinite(raw?.duration_ms) ? raw.duration_ms : null,
    attrs,
  };
}

/** 基础校验：事实层只接受本 schema；未知版本由 doctor 报错而不是静默消费。 */
export function validateFact(fact) {
  if (!fact || typeof fact !== 'object') return '事实不是对象';
  if (fact.schema !== FACT_SCHEMA) return `未知事实 schema：${fact.schema}`;
  if (!fact.fact_id || !/^(evt|task)_[a-f0-9]{64}$/.test(fact.fact_id)) return 'fact_id 非法';
  if (!fact.task_id || typeof fact.task_id !== 'string') return 'task_id 缺失';
  if (fact.kind !== 'event' && fact.kind !== 'task') return `未知 kind：${fact.kind}`;
  return null;
}
