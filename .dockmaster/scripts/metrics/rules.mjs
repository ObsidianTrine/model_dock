// rules.mjs — 制度台账：每条规则的事后命中统计与审计。
//
// 规则不是越多越好。没有命中统计的规则，会从“约束”退化成“仪式”。
// v1 只统计能从事件层观测到的规则；纯 prompt 规则标 instrumented:false，不伪造命中。

import fs from 'node:fs';
import path from 'node:path';

export function rulesPath(repoRoot) {
  return path.join(repoRoot, '.dockmaster', 'project', 'rules.json');
}

export function loadRules(repoRoot) {
  try {
    let text = fs.readFileSync(rulesPath(repoRoot), 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const raw = JSON.parse(text);
    const rules = Array.isArray(raw) ? raw : raw.rules;
    return Array.isArray(rules) ? rules : [];
  } catch {
    return [];
  }
}

function matchOne(rule, event) {
  const m = rule.match ?? null;
  if (!m || typeof m !== 'object') return false;
  if (m.event_type && event.type !== m.event_type) return false;
  if (m.gate && event.attrs?.gate !== m.gate) return false;
  if (m.result && event.attrs?.result !== m.result) return false;
  if (m.rule_id && event.attrs?.rule_id !== m.rule_id) return false;
  if (m.rule && event.attrs?.rule !== m.rule) return false;
  if (m.reason_prefix && !String(event.attrs?.reason ?? '').startsWith(m.reason_prefix)) return false;
  if (m.blockers_min != null && !(Number(event.attrs?.union_blockers ?? event.attrs?.blockers) >= Number(m.blockers_min))) return false;
  return true;
}

/**
 * 统计规则在窗口内的事件命中。
 * @param {Array} views 任务视图
 * @param {Array} rules 规则定义
 * @param {{sinceMs?: number|null}} opts
 */
export function computeRuleStats(views, rules, opts = {}) {
  const since = opts.sinceMs ?? null;
  return rules.map((rule) => {
    const instrumented = rule.instrumented !== false;
    let hits = 0;
    const tasks = new Set();
    let lastHit = null;
    if (instrumented) {
      for (const v of views) {
        for (const e of v.events) {
          const ms = Date.parse(e.ts);
          if (since != null && Number.isFinite(ms) && ms < since) continue;
          if (!matchOne(rule, e)) continue;
          hits += 1;
          tasks.add(v.task_id);
          if (!lastHit || String(e.ts) > lastHit) lastHit = e.ts;
        }
      }
    }
    let status = 'unknown';
    let note = '';
    if (!instrumented) {
      status = 'uninstrumented';
      note = '未接线（纯 prompt/人工规则），需先补事件 rule_id 才能统计';
    } else if (hits === 0) {
      status = 'stale';
      note = '窗口内零命中：候选降级/删除，或确认它仍在防低频高损事故';
    } else {
      status = 'active';
    }
    return {
      id: rule.id ?? 'unknown',
      title: rule.title ?? '',
      layer: rule.layer ?? 'unknown',
      owner: rule.owner ?? 'unknown',
      instrumented,
      hits,
      tasks: tasks.size,
      last_hit: lastHit,
      status,
      note: rule.note ?? note,
    };
  });
}

export function summarizeRules(rows) {
  const by = (s) => rows.filter((r) => r.status === s).length;
  return {
    total: rows.length,
    active: by('active'),
    stale: by('stale'),
    uninstrumented: by('uninstrumented'),
    unknown: by('unknown'),
  };
}
