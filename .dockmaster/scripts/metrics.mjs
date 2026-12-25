#!/usr/bin/env node
// metrics.mjs — Dockmaster 船队绩效办公室 CLI（零依赖）。
//
// 用法：
//   node .dockmaster/scripts/metrics.mjs ingest [--rebuild] [--json]
//   node .dockmaster/scripts/metrics.mjs report [--window 30d] [--json] [--no-save]
//   node .dockmaster/scripts/metrics.mjs funnel [--window 30d] [--json]
//   node .dockmaster/scripts/metrics.mjs slo [--window 30d] [--json]
//   node .dockmaster/scripts/metrics.mjs doctor [--json]
//   node .dockmaster/scripts/metrics.mjs verify [--latest|<report-id>]
//   node .dockmaster/scripts/metrics.mjs explain <task-id> [--json]
//   node .dockmaster/scripts/metrics.mjs experiment create <spec.json> | list | assign <id> <task-id> | report <id>
//   node .dockmaster/scripts/metrics.mjs audit sample [--n 10] [--rate 0.1] | record <task-id> --verdict ok|escaped|unclear | stats
//   node .dockmaster/scripts/metrics.mjs rules list | rules audit
//
// 设计：确定性核心算数字，LLM 不参与指标计算。所有数字可由 facts.ndjson 复算。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ingest } from './metrics/ingest.mjs';
import { readInterventions } from './orchestrator/governance.mjs';
import { buildTaskViews, computeAll, computeSLO, filterViews, parseWindow } from './metrics/compute.mjs';
import { doctor } from './metrics/doctor.mjs';
import { auditStats, readAuditRecords, recordAudit, sampleAutoMerges } from './metrics/audit.mjs';
import { analyzeExperiment, assignTask, createExperiment, experimentSummaryRow, listExperiments } from './metrics/experiment.mjs';
import { computeRuleStats, loadRules, summarizeRules } from './metrics/rules.mjs';
import { buildReportPayload, renderMarkdown, reportIdOf } from './metrics/report.mjs';
import { formatMinutes, formatPct, formatPctCI, formatTokens } from './metrics/stats.mjs';
import {
  factsDigest,
  readFacts,
  readJson,
  reportMarkdownPath,
  reportPath,
  writeJsonAtomic,
  writeLatestReport,
  writeFileAtomic,
  readLatestReportId,
} from './metrics/store.mjs';
import { PROJECT_SCHEMA } from './metrics/schema.mjs';

// ---------------------------------------------------------------- 参数与路径

function findRepoRoot(start) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.dockmaster'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(start);
    dir = parent;
  }
}

function parseArgs(argv) {
  const flags = new Set();
  const opts = new Map();
  const pos = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        opts.set(a.slice(2, eq), a.slice(eq + 1));
      } else {
        const name = a.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          opts.set(name, next);
          i += 1;
        } else {
          flags.add(name);
        }
      }
    } else {
      pos.push(a);
    }
  }
  return { flags, opts, pos };
}

function has(args, name) {
  return args.flags.has(name) || args.opts.has(name);
}

function val(args, name, fallback = null) {
  return args.opts.has(name) ? args.opts.get(name) : fallback;
}

function projectName(repoRoot) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(repoRoot, '.dockmaster', 'workflow.json'), 'utf8'));
    if (typeof cfg.projectName === 'string' && cfg.projectName.trim()) return cfg.projectName.trim();
  } catch {
    /* fallthrough */
  }
  return path.basename(path.resolve(repoRoot));
}

function loadProjectConfig(repoRoot) {
  const file = path.join(repoRoot, '.dockmaster', 'project', 'metrics.json');
  const base = {
    schema: PROJECT_SCHEMA,
    project: projectName(repoRoot),
    dimensions: ['type', 'backend', 'model', 'prompt_profile'],
    slo: {},
    prices: null,
    sources: {},
  };
  const raw = readJson(file, null);
  if (!raw || typeof raw !== 'object') return base;
  return {
    ...base,
    ...raw,
    project: raw.project ?? base.project,
    dimensions: Array.isArray(raw.dimensions) && raw.dimensions.length ? raw.dimensions : base.dimensions,
    slo: raw.slo && typeof raw.slo === 'object' ? raw.slo : {},
    prices: raw.prices && typeof raw.prices === 'object' ? raw.prices : null,
    sources: raw.sources && typeof raw.sources === 'object' ? raw.sources : {},
  };
}

function nowIso() {
  return new Date().toISOString();
}

// ---------------------------------------------------------------- 报告计算

function buildReport(repoRoot, opts = {}) {
  const config = loadProjectConfig(repoRoot);
  const loaded = readFacts(repoRoot);
  const allViews = [...buildTaskViews(loaded.facts).values()];
  const window = parseWindow(opts.window ?? '30d');
  const views = filterViews(allViews, window);
  const audits = readAuditRecords(repoRoot);
  const auditsSummary = auditStats(views, audits);
  const interventions = readInterventions(repoRoot);
  const computed = computeAll(views, config, {
    window,
    audits,
    autoMergeEscapeRate: auditsSummary.escape_rate,
    interventions,
  });
  computed.audit = auditsSummary;
  // SLO 里的 escape_rate 需要审计样本数；computeAll 算 SLO 时还没有 audit 明细，
  // 这里在 audit 落位后重算一次，保证 n 是“已审计样本数”而不是“自动合并总数”。
  computed.slo = computeSLO(computed, config);

  const rules = loadRules(repoRoot);
  const ruleRows = computeRuleStats(views, rules, { sinceMs: window.since });
  const experiments = listExperiments(repoRoot)
    .map((spec) => {
      try {
        return experimentSummaryRow(analyzeExperiment(repoRoot, spec.id, views));
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  const now = Date.now();
  const missingTerminal = views.filter((v) => {
    if (v.terminal) return false;
    const ms = v.startMs;
    return ms != null && now - ms > 24 * 3_600_000;
  }).length;
  const dataQuality = {
    bad_lines: loaded.badLines,
    duplicates: loaded.duplicates,
    missing_terminal: missingTerminal,
    notes: [
      ...(loaded.facts.length ? [] : ['事实层为空：先跑 metrics ingest']),
      ...(audits.length ? [] : ['尚无自动合并审计记录：auto_merge_escape_rate 为 unknown']),
      ...(interventions.present ? [] : ['人类干预台账不存在：治理指标标 unknown（提交/批示/改规格后自动生成）']),
      ...(config.prices ? [] : ['未配置单价：USD 成本为 unknown（token 口径仍可用）']),
    ],
  };

  const payload = buildReportPayload({
    project: config.project,
    windowLabel: window.label,
    factsCount: loaded.facts.length,
    factsDigest: factsDigest(loaded.facts),
    computed,
    rules: ruleRows,
    experiments,
    dataQuality,
  });
  const id = reportIdOf(payload);
  return { payload, id, computed, window, views, audits, ruleRows, experiments, dataQuality };
}

function saveReport(repoRoot, built) {
  const generatedAt = nowIso();
  const doc = { ...built.payload, report_id: built.id, generated_at: generatedAt };
  writeJsonAtomic(reportPath(repoRoot, built.id), doc);
  writeFileAtomic(reportMarkdownPath(repoRoot, built.id), `${renderMarkdown(built.payload, { generatedAt })}\n`);
  writeLatestReport(repoRoot, built.id);
  return { json: reportPath(repoRoot, built.id), md: reportMarkdownPath(repoRoot, built.id) };
}

// ---------------------------------------------------------------- 输出辅助

function printFunnel(f) {
  const lines = [];
  lines.push(`任务漏斗（n=${f.total}）`);
  for (const s of f.stages) {
    const rate = s.rate_from_prev == null ? '—' : formatPct(s.rate_from_prev);
    const overall = formatPct(s.rate_from_submitted);
    const unknown = s.unknown ? ` unknown=${s.unknown}` : '';
    lines.push(`  ${String(s.stage).padEnd(12)} ${String(s.count).padStart(6)}  ${rate.padStart(7)}  ${overall.padStart(7)}  ${formatPctCI(s.ci)}${unknown}`);
  }
  if (f.weakest) lines.push(`最弱环节：${f.weakest.stage}（${formatPct(f.weakest.rate_from_prev)}）`);
  return lines.join('\n');
}

function printSlo(rows) {
  const lines = ['SLO：'];
  for (const r of rows) {
    const target = r.unit === 'ratio' ? formatPct(r.target) : r.unit === 'minutes' ? `${r.target}m` : r.target;
    const actual = r.unit === 'ratio' ? formatPct(r.actual) : r.unit === 'minutes' ? formatMinutes(r.actual) : formatTokens(r.actual);
    lines.push(`  ${String(r.id).padEnd(42)} 目标 ${String(target).padStart(8)}  实际 ${String(actual).padStart(8)}  n=${String(r.n).padStart(4)}  ${r.status}${r.reason ? `（${r.reason}）` : ''}`);
  }
  return lines.join('\n');
}

function printRules(rows) {
  const lines = ['制度台账：'];
  for (const r of rows) {
    lines.push(`  ${String(r.id).padEnd(18)} ${String(r.layer).padEnd(8)} hits=${String(r.hits).padStart(4)} tasks=${String(r.tasks).padStart(3)} ${r.status.padEnd(15)} ${r.note ?? ''}`);
  }
  lines.push(`汇总：${JSON.stringify(summarizeRules(rows))}`);
  return lines.join('\n');
}

function printExperiment(result) {
  const lines = [];
  lines.push(`实验 ${result.id}（${result.status}）主指标 ${result.primary}`);
  for (const v of result.variants) {
    lines.push(`  ${v.variant.padEnd(12)} n=${String(v.n).padStart(3)} merged=${String(v.merged).padStart(3)} merge=${formatPct(v.merge_rate)} cost_p50=${formatTokens(v.billable_p50)} lead_p90=${formatMinutes(v.lead_p90_min)}`);
  }
  lines.push(`对照 ${result.control} → 处理 ${result.treatment}；效应 ${Number.isFinite(result.effect) ? `${(result.effect * 100).toFixed(1)}pp` : '—'} ${result.ci ?? ''}；证据 ${result.evidence}`);
  if (result.note) lines.push(`注意：${result.note}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- 子命令

function cmdIngest(repoRoot, args) {
  const result = ingest(repoRoot, { rebuild: has(args, 'rebuild') });
  if (has(args, 'json')) {
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  console.log(`✓ 指标事实层已更新：${result.tasks} 个任务，读取 ${result.events_read} 条事件，新增 ${result.new_facts} 条事实${result.rebuild ? '（全量重建）' : ''}`);
  if (result.bad_lines) console.log(`⚠ 跳过 ${result.bad_lines} 行无法解析的事件`);
  return 0;
}

function cmdReport(repoRoot, args) {
  const built = buildReport(repoRoot, { window: val(args, 'window', '30d') });
  const paths = has(args, 'no-save') ? null : saveReport(repoRoot, built);
  if (has(args, 'json')) {
    console.log(JSON.stringify({ report_id: built.id, generated_at: nowIso(), ...built.payload }, null, 2));
    return 0;
  }
  console.log(renderMarkdown(built.payload, { generatedAt: nowIso() }));
  if (paths) {
    console.log(`\n报告已落盘：${path.relative(repoRoot, paths.md)}（id ${built.id.slice(0, 12)}）`);
  }
  return 0;
}

function cmdFunnel(repoRoot, args) {
  const built = buildReport(repoRoot, { window: val(args, 'window', '30d') });
  if (has(args, 'json')) {
    console.log(JSON.stringify(built.computed.funnel, null, 2));
    return 0;
  }
  console.log(printFunnel(built.computed.funnel));
  return 0;
}

function cmdSlo(repoRoot, args) {
  const built = buildReport(repoRoot, { window: val(args, 'window', '30d') });
  if (has(args, 'json')) {
    console.log(JSON.stringify(built.computed.slo, null, 2));
    return 0;
  }
  console.log(printSlo(built.computed.slo));
  return 0;
}

function cmdGovernance(repoRoot, args) {
  const built = buildReport(repoRoot, { window: val(args, 'window', '30d') });
  const g = built.computed.governance;
  if (has(args, 'json')) {
    console.log(JSON.stringify(g, null, 2));
    return 0;
  }
  console.log(`治理与人类干预（窗口 ${built.window.label}，任务 ${g.tasks}）`);
  console.log(`  干预：${g.present ? `${g.interventions_total} 次` : '台账缺失（unknown）'}；触达任务 ${g.tasks_touched}（human_touch_rate ${formatPct(g.human_touch_rate)}）`);
  console.log(`  闸门批示：${g.gate_decisions}；否决/返工 ${g.overrides}（override_rate ${formatPct(g.override_rate)}）`);
  const kinds = Object.entries(g.by_kind ?? {});
  if (kinds.length) console.log(`  按类型：${kinds.map(([k, v]) => `${k}=${v}`).join(' ')}`);
  const reasons = Object.entries(g.by_reason ?? {});
  if (reasons.length) console.log(`  按原因：${reasons.map(([k, v]) => `${k}=${v}`).join(' ')}`);
  if (g.trust_cells.length) {
    for (const c of g.trust_cells) {
      console.log(`  [${c.cell}] n=${c.n} merged=${c.merged} auto=${c.auto_merged} audited=${c.audited} escape=${formatPct(c.escape_rate)} override=${formatPct(c.override_rate)} → ${c.recommendation}（${(c.notes ?? []).join('；')}）`);
    }
  } else {
    console.log('  暂无信任格数据（先跑任务/审计）');
  }
  return 0;
}

function cmdDoctor(repoRoot, args) {
  const result = doctor(repoRoot, { json: has(args, 'json') });
  if (has(args, 'json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`指标层自检：${result.ok ? 'OK' : 'ERROR'}（${result.summary.ok} ok / ${result.summary.warn} warn / ${result.summary.error} error）`);
    for (const c of result.checks) {
      const tag = c.status === 'ok' ? '✓' : c.status === 'warn' ? '⚠' : '✗';
      console.log(`  ${tag} [${c.id}] ${c.message}`);
    }
  }
  return result.ok ? 0 : 1;
}

function cmdVerify(repoRoot, args) {
  const id = has(args, 'latest') ? readLatestReportId(repoRoot) : args.pos[0];
  if (!id) {
    console.error('用法：metrics verify --latest 或 metrics verify <report-id>');
    return 1;
  }
  const saved = readJson(reportPath(repoRoot, id), null);
  if (!saved) {
    console.error(`报告不存在：${path.relative(repoRoot, reportPath(repoRoot, id))}`);
    return 1;
  }
  const current = buildReport(repoRoot, { window: saved.window ?? '30d' });
  const same = current.id === saved.report_id;
  console.log(`报告 ${String(id).slice(0, 12)}：${same ? '✓ 可复算（当前事实重算得到同一 report_id）' : '⚠ 已过期（事实已变化，重算得到新 id）'}`);
  console.log(`  保存时事实：${saved.facts_count} 条 / ${saved.facts_digest}`);
  console.log(`  当前事实：  ${current.payload.facts_count} 条 / ${current.payload.facts_digest}`);
  if (!same) {
    console.log(`  当前重算 id：${current.id.slice(0, 12)}——如需最新视图重跑 metrics report`);
    return 2;
  }
  return 0;
}

function cmdExplain(repoRoot, args) {
  const taskId = args.pos[0];
  if (!taskId) {
    console.error('用法：metrics explain <task-id>');
    return 1;
  }
  const loaded = readFacts(repoRoot);
  const views = buildTaskViews(loaded.facts);
  const v = views.get(taskId);
  if (!v) {
    console.error(`未找到任务：${taskId}（先跑 metrics ingest）`);
    return 1;
  }
  if (has(args, 'json')) {
    const { events, ...rest } = v;
    console.log(JSON.stringify({ ...rest, timeline: events.map((e) => ({ ts: e.ts, seq: e.seq, type: e.type, outcome: e.outcome, attrs: e.attrs })) }, null, 2));
    return 0;
  }
  console.log(`任务 ${taskId}`);
  console.log(`  类型/等级：${v.type} / ${v.gate}；创建者 ${v.created_by}`);
  console.log(`  状态：${v.terminal ?? 'open'}；合并 ${v.merged ? '是' : '否'}${v.auto ? '（自动）' : ''}；审查阻塞 ${v.reviewBlockers ?? 'unknown'}`);
  console.log(`  轮次：runs=${v.runCount} turns=${v.turns} debug=${v.debugIter} review=${v.reviewIter} retries=${v.retries}`);
  console.log(`  成本：billable=${formatTokens(v.billable)} tokens_in=${formatTokens(v.tokensIn)} tokens_out=${formatTokens(v.tokensOut)} cache_read=${formatTokens(v.cacheRead)}`);
  console.log(`  时长：lead=${formatMinutes(v.leadMinutes)} queue=${formatMinutes(v.queueWaitMinutes)} review=${formatMinutes(v.reviewLatencyMinutes)}`);
  console.log(`  模型：worker=${v.model ?? '—'} reviewer=${v.reviewModel ?? '—'}${v.reviewCrossModel === true ? '（异构）' : v.reviewCrossModel === false ? '（同源）' : v.reviewModel ? '（来源未知）' : ''}`);
  console.log('  时间线：');
  for (const e of v.events.slice(-40)) {
    console.log(`    ${String(e.ts).slice(0, 19)} ${String(e.seq).padStart(4)} ${String(e.type).padEnd(24)} ${e.outcome ?? ''}`);
  }
  return 0;
}

function cmdExperiment(repoRoot, args) {
  const sub = args.pos[0] ?? 'list';
  if (sub === 'create') {
    const file = args.pos[1];
    if (!file) {
      console.error('用法：metrics experiment create <spec.json>');
      return 1;
    }
    let text = fs.readFileSync(path.resolve(file), 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const spec = JSON.parse(text);
    const rec = createExperiment(repoRoot, spec);
    console.log(`✓ 实验已创建：${rec.id}（${Object.keys(rec.variants).length} 个 variant）`);
    return 0;
  }
  if (sub === 'list') {
    const list = listExperiments(repoRoot);
    if (has(args, 'json')) {
      console.log(JSON.stringify(list, null, 2));
      return 0;
    }
    if (!list.length) {
      console.log('暂无实验。');
      return 0;
    }
    for (const x of list) console.log(`${String(x.id).padEnd(24)} ${String(x.status).padEnd(8)} primary=${x.primary}`);
    return 0;
  }
  if (sub === 'assign') {
    const id = args.pos[1];
    const taskId = args.pos[2];
    if (!id || !taskId) {
      console.error('用法：metrics experiment assign <id> <task-id>');
      return 1;
    }
    const r = assignTask(repoRoot, id, taskId);
    console.log(JSON.stringify(r, null, 2));
    return 0;
  }
  if (sub === 'report') {
    const id = args.pos[1];
    if (!id) {
      console.error('用法：metrics experiment report <id>');
      return 1;
    }
    const built = buildReport(repoRoot, { window: val(args, 'window', 'all') });
    const result = experimentSummaryRow(analyzeExperiment(repoRoot, id, built.views));
    if (has(args, 'json')) {
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    console.log(printExperiment(result));
    return 0;
  }
  console.error(`未知 experiment 子命令：${sub}`);
  return 1;
}

function cmdAudit(repoRoot, args) {
  const sub = args.pos[0] ?? 'stats';
  if (sub === 'sample') {
    const built = buildReport(repoRoot, { window: val(args, 'window', 'all') });
    const r = sampleAutoMerges(repoRoot, built.views, {
      n: Number(val(args, 'n', 10)),
      rate: Number(val(args, 'rate', 0.1)),
    });
    if (has(args, 'json')) {
      console.log(JSON.stringify(r, null, 2));
      return 0;
    }
    console.log(`已抽样 ${r.picked}/${r.candidates} 张自动合并卡 → ${path.relative(repoRoot, r.file)}`);
    for (const t of r.sample.tasks) console.log(`  ${t.task_id} ${t.merge_commit ?? ''}`);
    return 0;
  }
  if (sub === 'record') {
    const taskId = args.pos[1];
    if (!taskId) {
      console.error('用法：metrics audit record <task-id> --verdict ok|escaped|unclear [--severity high] [--notes ...]');
      return 1;
    }
    const rec = recordAudit(repoRoot, {
      taskId,
      verdict: val(args, 'verdict', 'unclear'),
      severity: val(args, 'severity', null),
      notes: val(args, 'notes', null),
    });
    console.log(`✓ 审计记录已写入：${rec.task_id} = ${rec.verdict}`);
    return 0;
  }
  if (sub === 'stats') {
    const built = buildReport(repoRoot, { window: val(args, 'window', 'all') });
    const s = auditStats(built.views, readAuditRecords(repoRoot));
    if (has(args, 'json')) {
      console.log(JSON.stringify(s, null, 2));
      return 0;
    }
    console.log(`自动合并审计：auto=${s.auto_merged} audited=${s.audited} escaped=${s.escaped} unclear=${s.unclear}`);
    console.log(`  逃逸率：${formatPct(s.escape_rate)} ${formatPctCI(s.escape_ci)}；覆盖率 ${formatPct(s.coverage)}`);
    return 0;
  }
  console.error(`未知 audit 子命令：${sub}`);
  return 1;
}

function cmdRules(repoRoot, args) {
  const sub = args.pos[0] ?? 'audit';
  const rules = loadRules(repoRoot);
  if (sub === 'list') {
    if (has(args, 'json')) {
      console.log(JSON.stringify(rules, null, 2));
      return 0;
    }
    if (!rules.length) {
      console.log('暂无规则台账（.dockmaster/project/rules.json）。');
      return 0;
    }
    for (const r of rules) console.log(`${String(r.id).padEnd(18)} ${String(r.layer).padEnd(8)} ${r.title ?? ''}`);
    return 0;
  }
  if (sub === 'audit') {
    const built = buildReport(repoRoot, { window: val(args, 'window', '90d') });
    const rows = computeRuleStats(built.views, rules, { sinceMs: built.window.since });
    if (has(args, 'json')) {
      console.log(JSON.stringify({ summary: summarizeRules(rows), rules: rows }, null, 2));
      return 0;
    }
    console.log(printRules(rows));
    return 0;
  }
  console.error(`未知 rules 子命令：${sub}`);
  return 1;
}

function usage() {
  console.log(`Dockmaster 船队绩效办公室（metrics）

用法：
  metrics ingest [--rebuild] [--json]
  metrics report [--window 30d] [--json] [--no-save]
  metrics funnel [--window 30d] [--json]
  metrics slo [--window 30d] [--json]
  metrics governance [--window 30d] [--json]
  metrics doctor [--json]
  metrics verify [--latest|<report-id>]
  metrics explain <task-id> [--json]
  metrics experiment create <spec.json> | list | assign <id> <task-id> | report <id>
  metrics audit sample [--n 10] [--rate 0.1] | record <task-id> --verdict ok|escaped|unclear | stats
  metrics rules list | rules audit [--window 90d]

窗口：7d / 24h / 30d / all。
真相源：.dockmaster/state/logs/<task>/events.jsonl；事实层可删可重建。
`);
}

export function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  const args = parseArgs(rest);
  const repoRoot = findRepoRoot(process.cwd());
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    usage();
    return 0;
  }
  try {
    switch (cmd) {
      case 'ingest': return cmdIngest(repoRoot, args);
      case 'report': return cmdReport(repoRoot, args);
      case 'funnel': return cmdFunnel(repoRoot, args);
      case 'slo': return cmdSlo(repoRoot, args);
      case 'governance': return cmdGovernance(repoRoot, args);
      case 'doctor': return cmdDoctor(repoRoot, args);
      case 'verify': return cmdVerify(repoRoot, args);
      case 'explain': return cmdExplain(repoRoot, args);
      case 'experiment': return cmdExperiment(repoRoot, args);
      case 'audit': return cmdAudit(repoRoot, args);
      case 'rules': return cmdRules(repoRoot, args);
      default:
        console.error(`未知命令：${cmd}`);
        usage();
        return 1;
    }
  } catch (e) {
    console.error(`✗ ${e?.message ?? e}`);
    if (process.env.METRICS_DEBUG === '1') console.error(e?.stack);
    return 1;
  }
}

const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invokedDirectly) process.exit(main());
