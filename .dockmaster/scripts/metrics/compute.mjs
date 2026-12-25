// compute.mjs — 从事实层构建任务视图，并计算漏斗、角色记分卡、成本、可靠性、SLO。
//
// 口径纪律：
//   - 漏斗是单调的：merged 蕴含 approved/review_pass/gate_pass/worker_done/dispatched。
//   - 缺失事件不猜：能推断的用终态推断，不能推断的标 unknown（例如 postmerge 稳定性）。
//   - 比例一律带 n；时长/成本用 p50/p90，不用平均值当结论。

import { FUNNEL_STAGES } from './schema.mjs';
import { computeGovernance } from './governance.mjs';
import {
  bootstrapCI,
  formatMinutes,
  formatPct,
  formatPctCI,
  median,
  quantile,
  wilson,
} from './stats.mjs';

export function parseWindow(text, now = Date.now()) {
  const raw = String(text ?? '30d').trim().toLowerCase();
  if (raw === 'all' || raw === '0') return { label: 'all', since: null, ms: null };
  const m = /^(\d+)\s*(d|h|m)$/.exec(raw);
  if (!m) throw new Error(`无法解析窗口 "${text}"；用 7d / 24h / 30d / all`);
  const n = Number(m[1]);
  const unit = m[2];
  const ms = n * (unit === 'd' ? 86_400_000 : unit === 'h' ? 3_600_000 : 60_000);
  return { label: raw, since: now - ms, ms };
}

export function toMs(ts) {
  if (!ts) return null;
  const ms = Date.parse(String(ts));
  return Number.isFinite(ms) ? ms : null;
}

function maxNum(...values) {
  let out = null;
  for (const v of values) {
    if (Number.isFinite(v) && (out == null || v > out)) out = v;
  }
  return out;
}

function sumNum(values) {
  return values.filter((v) => Number.isFinite(v)).reduce((a, b) => a + b, 0);
}

function pct(n, d) {
  return d ? n / d : null;
}

function ratioCI(n, d) {
  return wilson(n, d);
}

/** 从事实数组构建任务视图（Map<task_id, view>）。 */
export function buildTaskViews(facts) {
  const eventsByTask = new Map();
  const metaByTask = new Map();
  for (const f of facts) {
    if (!f || !f.task_id) continue;
    if (f.kind === 'task') {
      metaByTask.set(f.task_id, f);
      continue;
    }
    if (f.kind !== 'event') continue;
    if (!eventsByTask.has(f.task_id)) eventsByTask.set(f.task_id, []);
    eventsByTask.get(f.task_id).push(f);
  }
  const views = new Map();
  const allTaskIds = new Set([...eventsByTask.keys(), ...metaByTask.keys()]);
  for (const taskId of allTaskIds) {
    const meta = metaByTask.get(taskId)?.attrs ?? {};
    const events = (eventsByTask.get(taskId) ?? []).slice().sort((a, b) => {
      const sa = Number.isFinite(a.seq) ? a.seq : Number.MAX_SAFE_INTEGER;
      const sb = Number.isFinite(b.seq) ? b.seq : Number.MAX_SAFE_INTEGER;
      if (sa !== sb) return sa - sb;
      return String(a.ts).localeCompare(String(b.ts));
    });
    const v = {
      task_id: taskId,
      project: meta.project ?? 'unknown',
      type: meta.type ?? 'unknown',
      gate: meta.gate ?? 'unknown',
      tier: meta.tier ?? null,
      priority: meta.priority ?? 'normal',
      created_by: meta.created_by ?? 'unknown',
      card_state: meta.card_state ?? null,
      files_hint_count: meta.files_hint_count ?? 0,
      events,
      runs: [],
      runMap: new Map(),
      gates: [],
      reviews: [],
      reviewSpawns: [],
      humanGates: [],
      merges: [],
      budgets: [],
      baseline: [],
      circuitBreakers: [],
      xteAlarms: [],
      watchdog: [],
      followUps: 0,
      debugIter: 0,
      reviewIter: 0,
      retries: 0,
      mergeLockWaits: 0,
      workerDone: false,
      workerStuck: false,
      gateFailAfterDone: false,
      gateSkippedOnly: false,
      reviewBlockers: null,
      reviewSkipped: false,
      approved: false,
      auto: false,
      merged: false,
      failed: false,
      blocked: false,
      terminal: null,
      terminalAt: null,
      submittedAt: events[0]?.ts ?? meta.submitted_at ?? null,
      firstWorkerAt: null,
      lastAwaitingAt: null,
      reviewSpawnedAt: null,
      reviewVerdictAt: null,
      tokensIn: null,
      tokensOut: null,
      billable: null,
      cacheRead: null,
      model: null,
      backend: null,
      promptProfile: null,
      variant: null,
      experiments: new Set(),
      ruleHits: [],
    };
    for (const e of events) {
      const a = e.attrs ?? {};
      if (a.experiment_ids) for (const id of Array.isArray(a.experiment_ids) ? a.experiment_ids : [a.experiment_ids]) v.experiments.add(String(id));
      if (a.experiment_id) v.experiments.add(String(a.experiment_id));
      if (a.variant) v.variant = String(a.variant);
      if (a.rule_id) v.ruleHits.push({ rule_id: String(a.rule_id), ts: e.ts, type: e.type });
      switch (e.type) {
        case 'experiment_assigned':
          break;
        case 'worker_spawned': {
          if (a.role === 'reviewer') break;
          const attempt = Number.isFinite(a.attempt) ? a.attempt : v.runMap.size;
          const key = String(attempt);
          const prev = v.runMap.get(key) ?? { attempt, ts: e.ts, backend: null, model: null, prompt_profile: null, pid: null };
          v.runMap.set(key, {
            ...prev,
            ts: prev.ts ?? e.ts,
            backend: prev.backend ?? a.backend ?? null,
            model: prev.model ?? a.model ?? null,
            prompt_profile: prev.prompt_profile ?? a.prompt_profile ?? null,
            pid: prev.pid ?? a.pid ?? null,
          });
          if (!v.firstWorkerAt) v.firstWorkerAt = e.ts;
          if (a.backend) v.backend = a.backend;
          if (a.model) v.model = a.model;
          if (a.prompt_profile) v.promptProfile = a.prompt_profile;
          break;
        }
        case 'worker_turn':
          break;
        case 'worker_done':
          v.workerDone = true;
          if (a.status === 'stuck') v.workerStuck = true;
          break;
        case 'worker_retry':
          v.retries += 1;
          break;
        case 'gate_result':
          v.gates.push({ gate: a.gate ?? 'unknown', result: a.result ?? (a.skipped ? 'skipped' : 'unknown'), ts: e.ts, skipped: a.skipped === true });
          break;
        case 'review_spawned':
          v.reviewSpawns.push({ model: a.model ?? null, backend: a.backend ?? null, ts: e.ts, critic: a.critic ?? 'primary' });
          if (!v.reviewSpawnedAt) v.reviewSpawnedAt = e.ts;
          break;
        case 'review_verdict': {
          const blockers = Number(a.union_blockers ?? a.blockers);
          v.reviews.push({
            ts: e.ts,
            blockers: Number.isFinite(blockers) ? blockers : null,
            union: Number.isFinite(Number(a.union_blockers)) ? Number(a.union_blockers) : null,
            critic: a.critic ?? 'primary',
            model: a.model ?? null,
            suggestions: Number(a.suggestions) || 0,
            notes: Number(a.notes) || 0,
            verdict: a.verdict ?? null,
          });
          if (Number.isFinite(blockers)) v.reviewBlockers = blockers;
          v.reviewVerdictAt = e.ts;
          break;
        }
        case 'review_iteration':
          v.reviewIter += 1;
          break;
        case 'debug_iteration':
          v.debugIter += 1;
          break;
        case 'human_gate':
          v.humanGates.push({ decision: a.decision ?? 'unknown', ts: e.ts, reason: a.reason ?? null });
          if (a.decision === 'approved') v.approved = true;
          break;
        case 'awaiting_human':
          v.lastAwaitingAt = e.ts;
          break;
        case 'auto_merge':
          v.approved = true;
          v.auto = true;
          break;
        case 'merged':
          v.merged = true;
          v.approved = true;
          if (a.auto === true) v.auto = true;
          v.merges.push({ ts: e.ts, merge_commit: a.merge_commit ?? null, auto: a.auto === true, scratch_only: a.scratch_only_settle === true });
          v.terminal = 'merged';
          v.terminalAt = e.ts;
          break;
        case 'failed':
          v.failed = true;
          v.terminal = 'failed';
          v.terminalAt = e.ts;
          break;
        case 'blocked':
          v.blocked = true;
          v.terminal = 'blocked';
          v.terminalAt = e.ts;
          break;
        case 'budget_snapshot':
        case 'budget_baseline':
          (e.type === 'budget_snapshot' ? v.budgets : v.baseline).push(a);
          v.tokensIn = maxNum(v.tokensIn, a.tokens_in);
          v.tokensOut = maxNum(v.tokensOut, a.tokens_out);
          // 可计费口径优先：tokens_billable 存在就用它；只有旧事件没有该字段时才回落 tokens_in。
          // 两者取 max 会让“旧口径输入”压过“可计费口径”，预算读数虚高。
          v.billable = Number.isFinite(a.tokens_billable)
            ? maxNum(v.billable, a.tokens_billable)
            : maxNum(v.billable, a.tokens_in);
          v.cacheRead = maxNum(v.cacheRead, a.tokens_cache_read);
          break;
        case 'circuit_breaker':
          v.circuitBreakers.push({ reason: a.reason ?? 'unknown', ts: e.ts });
          break;
        case 'xte_alarm':
          v.xteAlarms.push({ rule: a.rule ?? 'unknown', ts: e.ts });
          break;
        case 'watchdog_suspect':
          v.watchdog.push({ ts: e.ts });
          break;
        case 'follow_up_delivered':
        case 'follow_up':
          v.followUps += 1;
          break;
        case 'merge_lock_wait':
          v.mergeLockWaits += 1;
          break;
        case 'fastlane_active':
          v.reviewSkipped = true;
          break;
        default:
          break;
      }
    }
    v.runs = [...v.runMap.values()].sort((a, b) => a.attempt - b.attempt);
    v.runCount = v.runs.length;
    v.turns = events.filter((e) => e.type === 'worker_turn').length;
    // 门禁判定必须看“最后一次 worker_done 之后”的 gate_result：
    // 早轮失败、返工后通过是正常闭环，不能把早轮失败算成最终失败。
    const lastDoneIdx = events.map((e) => e.type).lastIndexOf('worker_done');
    if (lastDoneIdx >= 0) {
      v.gateFailAfterDone = events.slice(lastDoneIdx + 1).some((e) => (
        e.type === 'gate_result' && e.attrs?.skipped !== true && e.attrs?.result === 'fail'
      ));
    }
    v.permissionWall = v.circuitBreakers.some((x) => x.reason === 'permission_wall');
    v.budgetTrip = v.circuitBreakers.some((x) => ['max_tokens', 'max_wall_minutes'].includes(x.reason));
    v.sameErrorLoop = v.xteAlarms.some((x) => x.rule === 'test_loop') || v.circuitBreakers.some((x) => x.reason === 'xte_test_loop');
    v.dispatched = v.runCount > 0 || v.workerDone || v.merged || v.gates.length > 0 || events.some((e) => e.type === 'worktree_ready');
    v.workerDoneInferred = v.workerDone || v.merged || v.gates.length > 0;
    v.gatePass = v.merged || (v.workerDone && !v.gateFailAfterDone && v.gates.some((g) => g.result === 'pass' || g.skipped));
    v.reviewPass = v.merged ? true : v.reviewBlockers === 0;
    v.reviewSkipped = v.reviewSkipped || (v.merged && v.reviews.length === 0);
    v.approved = v.approved || v.merged;
    v.reviewModels = [...new Set(v.reviewSpawns.map((r) => r.model).filter(Boolean))];
    v.reviewModel = v.reviewModels[0] ?? null;
    // 三态：true=异构 / false=同源 / null=模型未知。不要把未知塞进同源桶。
    v.reviewCrossModel = v.reviewModel && v.model ? v.reviewModel !== v.model : null;
    v.startMs = toMs(v.submittedAt);
    v.endMs = toMs(v.terminalAt);
    v.leadMinutes = v.startMs != null && v.endMs != null ? (v.endMs - v.startMs) / 60_000 : null;
    v.queueWaitMinutes = v.startMs != null && toMs(v.firstWorkerAt) != null ? (toMs(v.firstWorkerAt) - v.startMs) / 60_000 : null;
    v.reviewLatencyMinutes = toMs(v.reviewSpawnedAt) != null && toMs(v.reviewVerdictAt) != null
      ? (toMs(v.reviewVerdictAt) - toMs(v.reviewSpawnedAt)) / 60_000
      : null;
    v.humanDwellMinutes = toMs(v.lastAwaitingAt) != null && (toMs(v.terminalAt) != null || toMs(v.humanGates.at(-1)?.ts) != null)
      ? ((toMs(v.humanGates.at(-1)?.ts) ?? toMs(v.terminalAt)) - toMs(v.lastAwaitingAt)) / 60_000
      : null;
    v.stable = null; // 需要 postmerge 事件/标注；不要用“没有 revert”冒充稳定
    v.mergeCommit = v.merges.at(-1)?.merge_commit ?? null;
    views.set(taskId, v);
  }
  return views;
}

export function filterViews(views, window) {
  const all = [...views.values()];
  if (!window.since) return all;
  return all.filter((v) => {
    const ms = toMs(v.submittedAt);
    return ms != null && ms >= window.since;
  });
}

function reached(v, stage) {
  switch (stage) {
    case 'submitted': return true;
    case 'dispatched': return Boolean(v.dispatched);
    case 'worker_done': return Boolean(v.workerDoneInferred);
    case 'gate_pass': return Boolean(v.gatePass);
    case 'review_pass': return Boolean(v.reviewPass || v.reviewSkipped);
    case 'approved': return Boolean(v.approved);
    case 'merged': return Boolean(v.merged);
    case 'stable': return v.stable === true;
    default: return false;
  }
}

/** 任务漏斗：每阶段计数 + 相对上一阶段转化率 + 总体转化率。 */
export function computeFunnel(views) {
  const stages = FUNNEL_STAGES.map((stage) => ({
    stage,
    count: views.filter((v) => reached(v, stage)).length,
    rate_from_prev: null,
    rate_from_submitted: null,
    unknown: 0,
  }));
  for (let i = 0; i < stages.length; i += 1) {
    const prev = i === 0 ? stages[i].count : stages[i - 1].count;
    stages[i].rate_from_prev = i === 0 ? null : pct(stages[i].count, prev);
    stages[i].rate_from_submitted = pct(stages[i].count, stages[0].count);
    stages[i].ci = wilson(stages[i].count, stages[0].count);
  }
  const mergedKnown = stages.find((s) => s.stage === 'merged')?.count ?? 0;
  const stableStage = stages.find((s) => s.stage === 'stable');
  const stableKnown = stableStage?.count ?? 0;
  // 稳定性默认 unknown（没有 postmerge 证据）：不把 0 当结论，也不算进 weakest。
  if (stableStage && mergedKnown > 0 && stableKnown === 0) {
    stableStage.unknown = mergedKnown;
    stableStage.rate_from_prev = null;
    stableStage.rate_from_submitted = null;
    stableStage.ci = { value: null, lo: null, hi: null, n: 0 };
  }
  return {
    total: stages[0].count,
    stages,
    stable_unknown: Math.max(0, mergedKnown - stableKnown),
    weakest: stages
      .filter((s) => s.stage !== 'submitted' && s.rate_from_prev != null)
      .sort((a, b) => (a.rate_from_prev ?? 1) - (b.rate_from_prev ?? 1))[0] ?? null,
  };
}

function groupRows(views, keyFn, label) {
  const groups = new Map();
  for (const v of views) {
    const key = keyFn(v) ?? 'unknown';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(v);
  }
  const rows = [];
  for (const [key, list] of groups) {
    const merged = list.filter((v) => v.merged).length;
    const done = list.filter((v) => v.workerDoneInferred).length;
    const costs = list.map((v) => v.billable).filter((x) => Number.isFinite(x));
    const leads = list.map((v) => v.leadMinutes).filter((x) => Number.isFinite(x));
    const rework = list.reduce((n, v) => n + v.debugIter + v.reviewIter, 0);
    rows.push({
      dimension: label,
      key,
      n: list.length,
      merged,
      merge_rate: pct(merged, list.length),
      merge_ci: wilson(merged, list.length),
      worker_done: done,
      worker_done_rate: pct(done, list.length),
      auto_merge: list.filter((v) => v.auto && v.merged).length,
      rework_ratio: list.length ? rework / list.length : null,
      cost_p50: median(costs),
      cost_p90: quantile(costs, 0.9),
      lead_p50_min: median(leads),
      lead_p90_min: quantile(leads, 0.9),
    });
  }
  return rows.sort((a, b) => b.n - a.n || String(a.key).localeCompare(String(b.key)));
}

export function computeScorecards(views, dimensions = ['type', 'backend', 'model', 'prompt_profile', 'tier', 'created_by']) {
  const keyOf = {
    type: (v) => v.type,
    backend: (v) => v.backend,
    model: (v) => v.model,
    prompt_profile: (v) => v.promptProfile,
    tier: (v) => v.tier,
    created_by: (v) => v.created_by,
    gate: (v) => v.gate,
  };
  const out = {};
  for (const dim of dimensions) {
    if (!keyOf[dim]) continue;
    out[dim] = groupRows(views, keyOf[dim], dim);
  }
  return out;
}

export function computeRoleScorecards(views) {
  const n = views.length;
  const done = views.filter((v) => v.workerDoneInferred);
  const reviewed = views.filter((v) => v.reviews.length > 0);
  const merged = views.filter((v) => v.merged);
  const planner = views.filter((v) => v.created_by === 'planner');
  const human = views.filter((v) => v.lastAwaitingAt || v.humanGates.length > 0);
  const workerPerm = views.filter((v) => v.permissionWall).length;
  const workerRetries = sumNum(views.map((v) => v.retries));
  const reviewPass = reviewed.filter((v) => v.reviewBlockers === 0).length;
  const reviewBlocked = reviewed.filter((v) => (v.reviewBlockers ?? 0) > 0).length;
  return {
    worker: {
      n,
      done: done.length,
      done_rate: pct(done.length, n),
      rework_ratio: n ? sumNum(views.map((v) => v.debugIter + v.reviewIter)) / n : null,
      retries: workerRetries,
      retry_rate: n ? workerRetries / n : null,
      permission_wall: workerPerm,
      permission_wall_rate: pct(workerPerm, n),
      turns_p50: median(views.map((v) => v.turns)),
    },
    reviewer: {
      reviewed: reviewed.length,
      coverage: pct(reviewed.length, merged.length),
      pass: reviewPass,
      pass_rate: pct(reviewPass, reviewed.length),
      blocked: reviewBlocked,
      block_rate: pct(reviewBlocked, reviewed.length),
      latency_p50_min: median(reviewed.map((v) => v.reviewLatencyMinutes)),
      models: [...new Set(reviewed.flatMap((v) => v.reviewModels))],
      same_model: reviewed.filter((v) => v.reviewCrossModel === false).length,
      cross_model: reviewed.filter((v) => v.reviewCrossModel === true).length,
      model_unknown: reviewed.filter((v) => v.reviewCrossModel == null).length,
    },
    planner: {
      n: planner.length,
      merged: planner.filter((v) => v.merged).length,
      merge_rate: pct(planner.filter((v) => v.merged).length, planner.length),
    },
    orchestrator: {
      n,
      dispatched: views.filter((v) => v.dispatched).length,
      dispatch_rate: pct(views.filter((v) => v.dispatched).length, n),
      queue_wait_p50_min: median(views.map((v) => v.queueWaitMinutes)),
      queue_wait_p90_min: quantile(views.map((v) => v.queueWaitMinutes), 0.9),
      merge_lock_waits: sumNum(views.map((v) => v.mergeLockWaits)),
    },
    human: {
      gates: human.length,
      approved: human.filter((v) => v.humanGates.some((h) => h.decision === 'approved')).length,
      approval_rate: pct(human.filter((v) => v.humanGates.some((h) => h.decision === 'approved')).length, human.length),
      dwell_p50_min: median(human.map((v) => v.humanDwellMinutes)),
    },
  };
}

export function computeCost(views, config = {}) {
  const billable = views.map((v) => v.billable).filter((x) => Number.isFinite(x));
  const tokensIn = views.map((v) => v.tokensIn).filter((x) => Number.isFinite(x));
  const tokensOut = views.map((v) => v.tokensOut).filter((x) => Number.isFinite(x));
  const cacheRead = views.map((v) => v.cacheRead).filter((x) => Number.isFinite(x));
  const merged = views.filter((v) => v.merged);
  const mergedWithUsage = merged.filter((v) => Number.isFinite(v.billable));
  const done = views.filter((v) => v.workerDoneInferred);
  const doneWithUsage = done.filter((v) => Number.isFinite(v.billable));
  const prices = config.prices ?? {};
  const inPrice = Number(prices.input_per_mtok);
  const outPrice = Number(prices.output_per_mtok);
  const hasPrices = Number.isFinite(inPrice) && Number.isFinite(outPrice) && (inPrice > 0 || outPrice > 0);
  const usdOf = (v) => {
    if (!hasPrices) return null;
    const ti = Number.isFinite(v.tokensIn) ? v.tokensIn : 0;
    const to = Number.isFinite(v.tokensOut) ? v.tokensOut : 0;
    return (ti / 1_000_000) * inPrice + (to / 1_000_000) * outPrice;
  };
  const usd = views.map(usdOf).filter((x) => Number.isFinite(x));
  const mergedUsd = merged.map(usdOf).filter((x) => Number.isFinite(x));
  return {
    billable_total: sumNum(billable),
    billable_p50: median(billable),
    billable_p90: quantile(billable, 0.9),
    tokens_in_total: sumNum(tokensIn),
    tokens_out_total: sumNum(tokensOut),
    cache_read_total: sumNum(cacheRead),
    cache_hit_ratio: sumNum(tokensIn) ? sumNum(cacheRead) / sumNum(tokensIn) : null,
    cost_usd_total: hasPrices ? sumNum(usd) : null,
    cost_usd_source: hasPrices ? 'project_prices' : 'unavailable',
    cost_per_merged: mergedWithUsage.length && hasPrices ? sumNum(mergedUsd) / mergedWithUsage.length : null,
    billable_per_merged: mergedWithUsage.length ? sumNum(mergedWithUsage.map((v) => v.billable)) / mergedWithUsage.length : null,
    billable_per_done: doneWithUsage.length ? sumNum(doneWithUsage.map((v) => v.billable)) / doneWithUsage.length : null,
    n_with_usage: billable.length,
    n_merged: merged.length,
    n_merged_with_usage: mergedWithUsage.length,
  };
}

export function computeReliability(views) {
  const n = views.length;
  const retries = sumNum(views.map((v) => v.retries));
  const debug = sumNum(views.map((v) => v.debugIter));
  const review = sumNum(views.map((v) => v.reviewIter));
  const xte = sumNum(views.map((v) => v.xteAlarms.length));
  const watchdog = sumNum(views.map((v) => v.watchdog.length));
  const permission = views.filter((v) => v.permissionWall).length;
  const sameLoop = views.filter((v) => v.sameErrorLoop).length;
  const budgetTrip = views.filter((v) => v.budgetTrip).length;
  const terminal = views.filter((v) => v.terminal);
  return {
    n,
    retries,
    retry_rate: n ? retries / n : null,
    debug_iter_total: debug,
    review_iter_total: review,
    rework_ratio: n ? (debug + review) / n : null,
    xte_alarms: xte,
    watchdog_suspect: watchdog,
    permission_wall_tasks: permission,
    permission_wall_rate: pct(permission, n),
    same_error_loop_tasks: sameLoop,
    same_error_loop_rate: pct(sameLoop, n),
    budget_trip_tasks: budgetTrip,
    budget_trip_rate: pct(budgetTrip, n),
    terminal_tasks: terminal.length,
    terminal_rate: pct(terminal.length, n),
    orphan_rate: null, // 需要进程级证据；不在事件层臆造
  };
}

export function computeCoverage(views, audits = []) {
  const withGates = views.filter((v) => v.gates.some((g) => !g.skipped));
  const merged = views.filter((v) => v.merged);
  const reviewed = merged.filter((v) => v.reviews.length > 0);
  const auto = merged.filter((v) => v.auto);
  return {
    machine_gate_tasks: withGates.length,
    machine_gate_rate: pct(withGates.length, views.filter((v) => v.workerDoneInferred).length),
    independent_review_tasks: reviewed.length,
    independent_review_rate: pct(reviewed.length, merged.length),
    auto_merge_tasks: auto.length,
    auto_merge_share: pct(auto.length, merged.length),
    audit_samples: audits.length,
    audit_sample_rate: auto.length ? audits.length / auto.length : null,
  };
}

export function computeReviewerStats(views) {
  const reviewed = views.filter((v) => v.reviews.length > 0);
  const same = reviewed.filter((v) => v.reviewCrossModel === false);
  const cross = reviewed.filter((v) => v.reviewCrossModel === true);
  const unknown = reviewed.filter((v) => v.reviewCrossModel == null);
  const hit = (list) => {
    const blocked = list.filter((v) => (v.reviewBlockers ?? 0) > 0).length;
    return { tasks: list.length, blocked, hit_rate: pct(blocked, list.length) };
  };
  const byModel = new Map();
  for (const v of reviewed) {
    for (const model of v.reviewModels.length ? v.reviewModels : ['unknown']) {
      const key = model || 'unknown';
      if (!byModel.has(key)) byModel.set(key, { model: key, tasks: 0, blocked: 0 });
      const row = byModel.get(key);
      row.tasks += 1;
      if ((v.reviewBlockers ?? 0) > 0) row.blocked += 1;
    }
  }
  return {
    reviewed: reviewed.length,
    same_model: hit(same),
    cross_model: hit(cross),
    model_unknown: unknown.length,
    by_model: [...byModel.values()].map((r) => ({ ...r, hit_rate: pct(r.blocked, r.tasks) })).sort((a, b) => b.tasks - a.tasks),
    precision: null,
    recall: null,
    note: 'precision/recall 需要标注集（metrics audit / reviewer eval）；未标注时不给数字',
  };
}

const SLO_DEFS = {
  'funnel.merge_rate': { direction: 'higher', unit: 'ratio', value: (c) => c.funnel.stages.find((s) => s.stage === 'merged')?.rate_from_submitted ?? null, n: (c) => c.funnel.total },
  'quality.auto_merge_escape_rate': { direction: 'lower', unit: 'ratio', value: (c) => c.quality?.auto_merge_escape_rate ?? null, n: (c) => c.audit?.audited ?? 0 },
  'efficiency.lead_time_p90_minutes': { direction: 'lower', unit: 'minutes', value: (c) => c.lead_time_p90_min ?? null, n: (c) => c.funnel.total },
  'efficiency.queue_wait_p90_minutes': { direction: 'lower', unit: 'minutes', value: (c) => c.roles.orchestrator.queue_wait_p90_min ?? null, n: (c) => c.roles.orchestrator.n },
  'cost.billable_per_merged': { direction: 'lower', unit: 'tokens', value: (c) => c.cost.billable_per_merged ?? null, n: (c) => c.cost.n_merged },
  'quality.reviewer_recall': { direction: 'higher', unit: 'ratio', value: (c) => c.reviewer.recall ?? null, n: (c) => c.reviewer.reviewed },
  'governance.auto_merge_share': { direction: 'higher', unit: 'ratio', value: (c) => c.coverage.auto_merge_share ?? null, n: (c) => c.coverage.auto_merge_tasks + c.coverage.independent_review_tasks },
  'governance.human_touch_rate': { direction: 'lower', unit: 'ratio', value: (c) => c.governance?.human_touch_rate ?? null, n: (c) => c.governance?.tasks ?? 0 },
  'governance.override_rate': { direction: 'lower', unit: 'ratio', value: (c) => c.governance?.override_rate ?? null, n: (c) => c.governance?.gate_decisions ?? 0 },
};

export function computeSLO(computed, config = {}) {
  const targets = config.slo ?? {};
  const rows = [];
  for (const [id, target] of Object.entries(targets)) {
    const def = SLO_DEFS[id];
    if (!def) {
      rows.push({ id, target, actual: null, status: 'unknown', reason: '未登记指标定义' });
      continue;
    }
    const actual = def.value(computed);
    const n = def.n(computed) ?? 0;
    let status = 'unknown';
    if (Number.isFinite(actual)) {
      status = def.direction === 'higher' ? (actual >= target ? 'pass' : 'fail') : (actual <= target ? 'pass' : 'fail');
    }
    rows.push({
      id,
      target,
      actual,
      direction: def.direction,
      unit: def.unit,
      n,
      status,
      reason: Number.isFinite(actual) ? null : '样本不足或数据源缺失',
    });
  }
  return rows;
}

/** 汇总一次完整计算：报告与 SLO 共用。 */
export function computeAll(views, config = {}, opts = {}) {
  const window = opts.window ?? { label: 'all', since: null };
  const funnel = computeFunnel(views);
  const scorecards = computeScorecards(views, config.dimensions ?? ['type', 'backend', 'model', 'prompt_profile', 'tier', 'created_by']);
  const roles = computeRoleScorecards(views);
  const cost = computeCost(views, config);
  const reliability = computeReliability(views);
  const coverage = computeCoverage(views, opts.audits ?? []);
  const reviewer = computeReviewerStats(views);
  const governance = computeGovernance(views, {
    interventions: opts.interventions,
    audits: opts.audits ?? [],
    since: window.since,
    config,
  });
  const merged = views.filter((v) => v.merged);
  const leads = views.map((v) => v.leadMinutes).filter((x) => Number.isFinite(x));
  const computed = {
    window,
    total: views.length,
    funnel,
    scorecards,
    roles,
    cost,
    reliability,
    coverage,
    reviewer,
    governance,
    quality: {
      auto_merge_escape_rate: Number.isFinite(opts.autoMergeEscapeRate) ? opts.autoMergeEscapeRate : null,
      reviewer_precision: null,
      reviewer_recall: null,
    },
    lead_time_p50_min: median(leads),
    lead_time_p90_min: quantile(leads, 0.9),
    auto_merge_escape_rate: Number.isFinite(opts.autoMergeEscapeRate) ? opts.autoMergeEscapeRate : null,
    merged: merged.length,
    auto_merged: merged.filter((v) => v.auto).length,
  };
  computed.slo = computeSLO(computed, config);
  return computed;
}

export { formatMinutes, formatPct, formatPctCI };
