// doctor.mjs — 指标层自检：配置、事实 schema、数据质量、数据源可用性。
//
// 退出码：0 = 可用（可有 warn）；1 = 有 error（配置坏/schema 不兼容/事实层损坏到不可用）。
// 缺数据只 warn：新项目第一次跑 doctor 不应该红。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { FACT_SCHEMA, PROJECT_SCHEMA, validateFact } from './schema.mjs';
import { factsPath, metricsRoot, readFacts, readJson, readRawFacts } from './store.mjs';

function check(id, status, message) {
  return { id, status, message };
}

function readProjectConfig(repoRoot) {
  const file = path.join(repoRoot, '.dockmaster', 'project', 'metrics.json');
  if (!fs.existsSync(file)) return { file, config: null, error: null };
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return { file, config: JSON.parse(text), error: null };
  } catch (e) {
    return { file, config: null, error: String(e?.message ?? e) };
  }
}

function readRules(repoRoot) {
  const file = path.join(repoRoot, '.dockmaster', 'project', 'rules.json');
  if (!fs.existsSync(file)) return { file, rules: null, error: null };
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const raw = JSON.parse(text);
    const rules = Array.isArray(raw) ? raw : raw.rules;
    return { file, rules: Array.isArray(rules) ? rules : null, error: Array.isArray(rules) ? null : 'rules 不是数组' };
  } catch (e) {
    return { file, rules: null, error: String(e?.message ?? e) };
  }
}

function gitAvailable(repoRoot) {
  try {
    const r = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: repoRoot, encoding: 'utf8', timeout: 5000 });
    return r.status === 0 && String(r.stdout).trim() === 'true';
  } catch {
    return false;
  }
}

function taskEventGroups(facts) {
  const map = new Map();
  for (const f of facts) {
    if (f.kind !== 'event') continue;
    if (!map.has(f.task_id)) map.set(f.task_id, []);
    map.get(f.task_id).push(f);
  }
  return map;
}

export function doctor(repoRoot, opts = {}) {
  const checks = [];
  const projectCfg = readProjectConfig(repoRoot);
  if (projectCfg.error) {
    checks.push(check('project.metrics', 'error', `project/metrics.json 解析失败：${projectCfg.error}`));
  } else if (!projectCfg.config) {
    checks.push(check('project.metrics', 'warn', '未配置 .dockmaster/project/metrics.json——使用引擎默认维度/SLO（可运行，但项目目标未声明）'));
  } else {
    const c = projectCfg.config;
    if (c.schema && c.schema !== PROJECT_SCHEMA) checks.push(check('project.metrics.schema', 'error', `schema 不匹配：${c.schema}（期望 ${PROJECT_SCHEMA}）`));
    else checks.push(check('project.metrics', 'ok', '项目指标配置可读'));
    if (c.slo && typeof c.slo !== 'object') checks.push(check('project.metrics.slo', 'error', 'slo 必须是对象'));
    if (c.dimensions && !Array.isArray(c.dimensions)) checks.push(check('project.metrics.dimensions', 'error', 'dimensions 必须是数组'));
    if (c.prices) {
      for (const k of ['input_per_mtok', 'output_per_mtok']) {
        if (c.prices[k] != null && (!Number.isFinite(Number(c.prices[k])) || Number(c.prices[k]) < 0)) {
          checks.push(check(`project.metrics.prices.${k}`, 'error', `${k} 必须是非负数`));
        }
      }
    }
  }

  const rules = readRules(repoRoot);
  if (rules.error) checks.push(check('project.rules', 'error', `project/rules.json 解析失败：${rules.error}`));
  else if (!rules.rules) checks.push(check('project.rules', 'warn', '未配置 project/rules.json——制度台账为空，rule audit 无输入'));
  else {
    const ids = new Set();
    let dup = 0;
    for (const r of rules.rules) {
      if (!r.id) checks.push(check('project.rules', 'error', '存在缺少 id 的规则'));
      else if (ids.has(r.id)) dup += 1;
      else ids.add(r.id);
    }
    checks.push(check('project.rules', dup ? 'warn' : 'ok', `${rules.rules.length} 条规则${dup ? `，重复 id ${dup} 条` : ''}`));
  }

  const fp = factsPath(repoRoot);
  if (!fs.existsSync(fp)) {
    checks.push(check('facts.exists', 'warn', `事实层不存在（${path.relative(repoRoot, fp)}）——先跑 node .dockmaster/scripts/metrics.mjs ingest`));
  } else {
    const raw = readRawFacts(repoRoot);
    const loaded = readFacts(repoRoot);
    checks.push(check('facts.exists', 'ok', `${loaded.facts.length} 条事实（原始 ${raw.totalLines} 行，坏行 ${raw.badLines}，重复 ${loaded.duplicates}）`));
    if (raw.badLines) checks.push(check('facts.bad_lines', 'warn', `有 ${raw.badLines} 行无法解析——已跳过，不参与报表`));
    if (loaded.duplicates) checks.push(check('facts.duplicates', 'warn', `有 ${loaded.duplicates} 条重复 fact_id——读取时已去重`));

    let invalid = 0;
    for (const f of loaded.facts) {
      const err = validateFact(f);
      if (err) invalid += 1;
    }
    if (invalid) checks.push(check('facts.schema', 'error', `${invalid} 条事实 schema 非法（期望 ${FACT_SCHEMA}）`));
    else checks.push(check('facts.schema', 'ok', `事实 schema 全部为 ${FACT_SCHEMA}`));

    const groups = taskEventGroups(loaded.facts);
    const now = Date.now();
    let missingTerminal = 0;
    let mergedNoCommit = 0;
    let seqGaps = 0;
    let clockSkew = 0;
    let negativeDuration = 0;
    for (const [taskId, events] of groups) {
      const sorted = events.slice().sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
      let prevSeq = null;
      let prevMs = null;
      for (const e of sorted) {
        if (prevSeq != null && Number.isFinite(e.seq) && e.seq > prevSeq + 1) seqGaps += 1;
        if (Number.isFinite(e.seq)) prevSeq = Math.max(prevSeq ?? e.seq, e.seq);
        const ms = Date.parse(e.ts);
        if (Number.isFinite(ms)) {
          if (prevMs != null && ms < prevMs - 1000) clockSkew += 1;
          prevMs = ms;
        }
      }
      let terminal = null;
      for (const e of sorted) {
        if (['merged', 'failed', 'blocked'].includes(e.type)) terminal = e;
      }
      const first = sorted[0];
      if (!terminal) {
        const age = first ? now - (Date.parse(first.ts) || now) : 0;
        if (age > 24 * 3_600_000) missingTerminal += 1;
      } else if (terminal.type === 'merged' && !terminal.attrs?.merge_commit && terminal.attrs?.scratch_only_settle !== true) {
        mergedNoCommit += 1;
      }
      if (terminal && first) {
        const a = Date.parse(first.ts);
        const b = Date.parse(terminal.ts);
        if (Number.isFinite(a) && Number.isFinite(b) && b < a) negativeDuration += 1;
      }
      void taskId;
    }
    if (missingTerminal) checks.push(check('facts.missing_terminal', 'warn', `${missingTerminal} 个任务超过 24h 无终态——可能卡在 running/reviewing，或被手工中断`));
    if (mergedNoCommit) checks.push(check('facts.merge_commit', 'warn', `${mergedNoCommit} 个 merged 事件缺 merge_commit——无法回溯合并点`));
    if (seqGaps) checks.push(check('facts.seq_gaps', 'warn', `${seqGaps} 处 seq 跳号——可能手工补事件/日志截断`));
    if (clockSkew) checks.push(check('facts.clock_skew', 'warn', `${clockSkew} 处时间倒流——时区/时钟问题，时长为负的任务会被排除`));
    if (negativeDuration) checks.push(check('facts.negative_duration', 'warn', `${negativeDuration} 个任务终态早于首事件`));
    if (!missingTerminal && !mergedNoCommit && !seqGaps && !clockSkew && !negativeDuration) {
      checks.push(check('facts.quality', 'ok', '终态/合并点/序号/时钟检查通过'));
    }
  }

  const gitsrc = gitAvailable(repoRoot);
  checks.push(check('source.git', gitsrc ? 'ok' : 'warn', gitsrc ? 'git 可用（merge diff / revert 回溯可扩展）' : 'git 不可用——合并统计会缺 diff/revert 维度'));
  const cfg = projectCfg.config ?? {};
  if (cfg.sources?.ci) {
    const ciPath = path.resolve(repoRoot, String(cfg.sources.ci));
    checks.push(check('source.ci', fs.existsSync(ciPath) ? 'ok' : 'warn', fs.existsSync(ciPath) ? 'CI 结果路径存在' : `CI 结果路径不存在：${cfg.sources.ci}`));
  }
  checks.push(check('source.gateway', cfg.sources?.gateway ? 'warn' : 'ok', cfg.sources?.gateway ? '网关 source 已声明；v1 成本先读 budget_snapshot，gateway 实测对账仍由 reconcile 负责' : '未声明网关 source，成本只用事件账'));

  const errors = checks.filter((c) => c.status === 'error');
  const warns = checks.filter((c) => c.status === 'warn');
  const result = {
    ok: errors.length === 0,
    root: metricsRoot(repoRoot),
    summary: { checks: checks.length, ok: checks.filter((c) => c.status === 'ok').length, warn: warns.length, error: errors.length },
    checks,
  };
  if (opts.json) return result;
  return result;
}
