// portability-lint.mjs — 引擎可移植性门禁（descriptor v2 + 配置驱动，2026-12-07）。
// 背景：Dockmaster 引擎（.dockmaster/ 工具链）要能在任意项目落地，项目专属数据（项目名/
// 端口红线/网关 home/账本路径/审查红线文本）只许住在各项目自己的 workflow.json——
// 引擎代码里出现这些字面量 = 新项目静默带入别人的红线或静默失效。
//
// 机制：
//   ① engine-manifest.json 声明扫描面、基线路径与可选的历史 bannedPatterns；
//   ② workflow.json 的 engineGuard.bannedLiterals / allowlist 声明项目专属字面量与
//      永久兼容承诺；deriveFromConfig 列出的配置键（projectName/protectedPorts/
//      obs.homeDir/knownIssuesDoc）自动派生成扫描模式，不需要手写重复条目；
//   ③ 扫描计数与 .dockmaster/portability-baseline.json 基线核对（**双向**棘轮：多于基线
//      = 违规红；少于基线 = 棘轮已松同样红——基线高于实况时 ≤ 基线的新增违规会静默
//      通过，修复存量后必须 --update-baseline 下调，门禁才回绿）。
//
// 为什么 bannedLiterals 住在 workflow.json：它描述的是「本项目的旧名字/旧端口」，
// 是项目数据。写进引擎清单会在拷到新项目时把别人的红线一起带过去。
//
// 零第三方依赖（.dockmaster/ 工具链红线）；纯 Node 标准库，跨三平台。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');

/** 读 JSON，容忍 BOM 与空文件。 */
function readJson(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

/** 读 engine-manifest.json（拆仓契约 + lint 配置；损坏即抛错——门禁配置不可静默降级）。 */
export function loadManifest(repoRoot = REPO_ROOT) {
  const p = path.join(repoRoot, '.dockmaster', 'engine-manifest.json');
  let raw;
  try {
    raw = readJson(p);
  } catch (e) {
    throw new Error(`无法读取 ${p}：${e.message}`);
  }
  if (!raw?.portabilityLint?.scope?.length) {
    throw new Error(`${p} 缺 portabilityLint.scope——可移植门禁配置不完整`);
  }
  return raw;
}

/** 读 workflow.json 的 engineGuard 与派生模式所需字段（缺失 = 空，不阻断）。 */
export function loadConfigGuard(repoRoot = REPO_ROOT) {
  const p = path.join(repoRoot, '.dockmaster', 'workflow.json');
  let cfg = {};
  if (fs.existsSync(p)) {
    try {
      cfg = readJson(p);
    } catch {
      cfg = {};
    }
  }
  const guard = cfg.engineGuard && typeof cfg.engineGuard === 'object' && !Array.isArray(cfg.engineGuard) ? cfg.engineGuard : {};
  return {
    cfg,
    bannedLiterals: Array.isArray(guard.bannedLiterals) ? guard.bannedLiterals.map((x) => String(x)).filter(Boolean) : [],
    allowlist: Array.isArray(guard.allowlist) ? guard.allowlist.filter((a) => a && typeof a.pattern === 'string' && a.pattern) : [],
  };
}

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 派生模式用的「有意义字面量」判定：过短或通用词做 banned 会产生大量误报。 */
const GENERIC_WORDS = new Set(['app', 'test', 'tests', 'core', 'main', 'api', 'web', 'cli', 'docs', 'src', 'lib', 'tool', 'tools', 'demo', 'project', 'service', 'server', 'client']);
function usefulLiteral(v) {
  const s = String(v ?? '').trim();
  return s.length >= 3 && !GENERIC_WORDS.has(s.toLowerCase());
}

/**
 * 汇总扫描模式：manifest.bannedPatterns（兼容）+ engineGuard.bannedLiterals +
 * 从配置键派生的模式。返回 [{id, pattern, flags}]，id 稳定（基线按 id 计数）。
 */
export function collectPatterns(repoRoot = REPO_ROOT, manifest = loadManifest(repoRoot), guard = loadConfigGuard(repoRoot)) {
  const out = [];
  const seen = new Set(); // 按 pattern+flags 去重：同一字面量经 bannedLiterals 与 deriveFromConfig 双入口时只算一次
  const push = (id, pattern, flags = '') => {
    if (!pattern) return;
    const key = `${pattern}|${flags}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ id, pattern, flags });
  };

  // manifest 自定义补充清单（新项目通常为空）
  for (const b of Array.isArray(manifest.portabilityLint.bannedPatterns) ? manifest.portabilityLint.bannedPatterns : []) {
    if (b && b.pattern) push(String(b.id ?? b.pattern), String(b.pattern), b.flags ?? '');
  }

  // 项目专属字面量（项目数据，住 workflow.json）
  for (const lit of guard.bannedLiterals) push(`literal:${lit}`, esc(lit), 'i');

  // 从配置键派生
  const derive = new Set(Array.isArray(manifest.portabilityLint.deriveFromConfig) ? manifest.portabilityLint.deriveFromConfig : []);
  const cfg = guard.cfg ?? {};
  if (derive.has('projectName') && usefulLiteral(cfg.projectName)) {
    push('config:projectName', esc(String(cfg.projectName).trim()), 'i');
  }
  if (derive.has('protectedPorts') && Array.isArray(cfg.protectedPorts)) {
    for (const p of cfg.protectedPorts) {
      const s = String(p).trim();
      if (s) push(`config:port:${s}`, `\\b${esc(s)}\\b`);
    }
  }
  if (derive.has('obs.homeDir') && cfg.obs && typeof cfg.obs.homeDir === 'string' && cfg.obs.homeDir.trim()) {
    push('config:obs.homeDir', `~[\\\\/]${esc(cfg.obs.homeDir.trim())}`);
  }
  if (derive.has('knownIssuesDoc') && typeof cfg.knownIssuesDoc === 'string' && cfg.knownIssuesDoc.trim()) {
    push('config:knownIssuesDoc', esc(cfg.knownIssuesDoc.trim().replace(/\\/g, '/')));
  }
  return out;
}

/** 递归收集目录下全部 .mjs（跳过 node_modules/.git/隐藏目录）。 */
function walkMjs(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkMjs(p, out);
    else if (e.name.endsWith('.mjs')) out.push(p);
  }
  return out;
}

/**
 * 硬模式（结构不变量，不走棘轮）：命中即违规，基线不可豁免。
 * 例：引擎代码不得再出现旧状态面路径字面量——布局迁移后回潮会让
 * state/project 两个平面重新失守。少数文件是契约本体（legacy 清单、跨组件分派），
 * 经 except 显式豁免，豁免必须写理由。
 */
export function collectHardPatterns(manifest) {
  const list = Array.isArray(manifest.portabilityLint.hardPatterns) ? manifest.portabilityLint.hardPatterns : [];
  return list
    .filter((p) => p && typeof p.pattern === 'string' && p.pattern)
    .map((p) => ({
      id: String(p.id ?? p.pattern),
      pattern: String(p.pattern),
      flags: String(p.flags ?? ''),
      except: Array.isArray(p.except) ? p.except.map((x) => String(x).replace(/\\/g, '/')) : [],
    }));
}

/**
 * 扫描引擎代码面的项目字面量。
 * @returns {{ totals, hits, patterns, hardTotals, hardHits }}
 */
export function lintEngine(repoRoot = REPO_ROOT, manifest = loadManifest(repoRoot), guard = loadConfigGuard(repoRoot)) {
  const { scope } = manifest.portabilityLint;
  const patterns = collectPatterns(repoRoot, manifest, guard);
  const hard = collectHardPatterns(manifest);
  // allowlist：永久兼容承诺，扫描前按等长占位抹除（防跨词拼出新命中）
  const allowlist = guard.allowlist
    .map((a) => ({ ...a, re: new RegExp(a.pattern, (a.flags || '').includes('g') ? a.flags : `${a.flags || ''}g`) }));

  const files = [];
  for (const rel of scope) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue; // 缺失子面：跳过不阻断
    if (fs.statSync(abs).isDirectory()) files.push(...walkMjs(abs));
    else if (abs.endsWith('.mjs')) files.push(abs);
  }

  const compiled = patterns.map((p) => ({ ...p, re: new RegExp(p.pattern, p.flags || '') }));
  const compiledHard = hard.map((p) => ({ ...p, re: new RegExp(p.pattern, p.flags || '') }));
  const totals = Object.fromEntries(patterns.map((p) => [p.id, 0]));
  const hardTotals = Object.fromEntries(hard.map((p) => [p.id, 0]));
  const hits = [];
  const hardHits = [];
  for (const f of files) {
    const rel = path.relative(repoRoot, f).replace(/\\/g, '/');
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, i) => {
      const scanned = allowlist.reduce((t, a) => t.replace(a.re, (m) => '·'.repeat(m.length)), line);
      for (const { id, re } of compiled) {
        if (re.test(scanned)) {
          totals[id] += 1;
          hits.push({ file: rel, pattern: id, line: i + 1, text: line.trim().slice(0, 160) });
        }
      }
      for (const { id, re, except } of compiledHard) {
        if (except.some((p) => rel === p || rel.startsWith(`${p.replace(/\/$/, '')}/`))) continue;
        if (re.test(scanned)) {
          hardTotals[id] += 1;
          hardHits.push({ file: rel, pattern: id, line: i + 1, text: line.trim().slice(0, 160) });
        }
      }
    });
  }
  return { totals, hits, patterns, hardTotals, hardHits };
}

/** 读棘轮基线（缺失 = 全零——首次接入即红，逼基线显式落盘）。 */
export function loadBaseline(repoRoot = REPO_ROOT) {
  const p = path.join(repoRoot, '.dockmaster', 'portability-baseline.json');
  try {
    return readJson(p).totals ?? {};
  } catch {
    return {};
  }
}

function writeBaseline(repoRoot, totals) {
  const p = path.join(repoRoot, '.dockmaster', 'portability-baseline.json');
  fs.writeFileSync(
    p,
    `${JSON.stringify(
      {
        _comment: 'portability-lint 棘轮基线：引擎代码项目字面量存量计数，双向棘轮只降不升——修复后必须下调（node .dockmaster/scripts/portability-lint.mjs --update-baseline 重生成）；低于基线同样红（棘轮不许松）。',
        totals,
      },
      null,
      2,
    )}\n`,
  );
}

/**
 * 门禁核对（双向棘轮）：计数 > 基线 = 违规；计数 < 显式基线 = 棘轮已松——存量降下去
 * 而基线没跟着下调时，≤ 旧基线的新增违规会静默通过，棘轮名存实亡，同样判红。
 * 返回 { violations, loosened, ... }：violations 超基线，loosened 低于基线（调用方
 * 两边都要拦；硬模式只可能超不可能松）。
 */
export function checkAgainstBaseline(repoRoot = REPO_ROOT) {
  const manifest = loadManifest(repoRoot);
  const { totals, hits, patterns, hardTotals, hardHits } = lintEngine(repoRoot, manifest);
  const baseline = loadBaseline(repoRoot);
  const violations = [];
  const loosened = [];
  for (const [id, count] of Object.entries(totals)) {
    const allowed = baseline[id] ?? 0;
    if (count > allowed) {
      violations.push({
        pattern: id,
        count,
        allowed,
        detail: hits.filter((h) => h.pattern === id).map((h) => `${h.file}:${h.line} ${h.text}`),
      });
    } else if (count < allowed) {
      loosened.push({ pattern: id, count, allowed });
    }
  }
  for (const [id, count] of Object.entries(hardTotals)) {
    if (count > 0) {
      violations.push({
        pattern: `hard:${id}`,
        count,
        allowed: 0,
        detail: hardHits.filter((h) => h.pattern === id).map((h) => `${h.file}:${h.line} ${h.text}`),
      });
    }
  }
  return { totals, hits, patterns, hardTotals, hardHits, violations, loosened };
}

// ---- CLI ----
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const json = process.argv.includes('--json');
  const update = process.argv.includes('--update-baseline');
  const { totals, hits, hardTotals, hardHits, violations, loosened } = checkAgainstBaseline();
  if (update) {
    writeBaseline(REPO_ROOT, totals);
    console.log(`✓ 基线已更新：${JSON.stringify(totals)}`);
    process.exit(0);
  }
  if (json) {
    console.log(JSON.stringify({ totals, hits, hardTotals, hardHits, violations, loosened }, null, 2));
  } else {
    if (violations.length) {
      console.error(`✗ portability-lint：${violations.length} 个模式超出基线（项目字面量只许住 workflow.json，见 .dockmaster/engine-manifest.json）：`);
      for (const v of violations) {
        console.error(`  [${v.pattern}] ${v.count} > 基线 ${v.allowed}`);
        for (const d of v.detail) console.error(`    ${d}`);
      }
    }
    if (loosened.length) {
      console.error(`✗ portability-lint：${loosened.length} 个模式低于基线——棘轮已松（基线高于实况时，≤ 基线的新增违规会静默通过）：`);
      for (const v of loosened) console.error(`  [${v.pattern}] ${v.count} < 基线 ${v.allowed}`);
      console.error('  跑 node .dockmaster/scripts/portability-lint.mjs --update-baseline 下调基线后重跑。');
    }
    if (!violations.length && !loosened.length) {
      console.log(`✓ portability-lint 通过：${hits.length} 处存量全部在基线内（修复后必须 --update-baseline 下调，否则低于基线判红）`);
    }
  }
  process.exit(violations.length || loosened.length ? 1 : 0);
}
