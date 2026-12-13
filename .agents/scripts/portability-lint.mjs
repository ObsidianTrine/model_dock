// portability-lint.mjs — 引擎可移植性门禁（descriptor v2，2026-12-05）。
// 背景：Dockmaster 引擎（.agents/ 工具链）要能在非宿主项目（Python/C++/混合栈）
// 落地，项目专属数据（端口红线/路径形态/账本位置/审查红线文本）只许住在各项目自己的
// workflow.json——引擎代码里出现这些字面量 = 新项目静默带入别人的红线或静默失效。
// 机制：engine-manifest.json 的 portabilityLint 节声明扫描面与禁入模式；本脚本扫描
// 计数，与 .agents/portability-baseline.json 基线核对（eslint-baseline 同款棘轮：
// 多于基线 = 违规红；少于基线 = 通过并提示下调基线）。--update-baseline 写回当前计数。
// 豁免：portabilityLint.allowlist 登记「永久兼容承诺」串（如旧项目名 env hatch、历史
// 安装的计划任务名）——扫描前先按 allowlist 抹除命中（等长占位防跨词拼出新命中），
// 豁免不计入基线；登记即在 manifest 里声明了承诺与理由，删豁免 = 重新接受棘轮计数。
// 禁入模式里不含 npm/通用词——node 语言档案本身是引擎合法缺省（缺省归 layout.mjs/
// profiles.mjs 收口），红线只盯「项目专属」字面量。
// 零第三方依赖（.agents/ 工具链红线）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');

/** 读 engine-manifest.json（拆仓契约 + lint 配置；损坏即抛错——门禁配置不可静默降级）。 */
export function loadManifest(repoRoot = REPO_ROOT) {
  const p = path.join(repoRoot, '.agents', 'engine-manifest.json');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    throw new Error(`无法读取 ${p}：${/** @type {Error} */ (e).message}`);
  }
  if (!raw?.portabilityLint?.scope?.length || !raw?.portabilityLint?.bannedPatterns?.length) {
    throw new Error(`${p} 缺 portabilityLint.scope / bannedPatterns——可移植门禁配置不完整`);
  }
  return raw;
}

/** 递归收集目录下全部 .mjs（跳过 node_modules/.git）。 */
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
 * 扫描引擎代码面的项目字面量。
 * @returns {{ totals: Record<string, number>, hits: Array<{file, pattern, line, text}> }}
 *   totals = 每模式总命中数；hits = 逐条明细（file 为仓库相对路径，供报告定位）。
 */
export function lintEngine(repoRoot = REPO_ROOT, manifest = loadManifest(repoRoot)) {
  const { scope, bannedPatterns } = manifest.portabilityLint;
  // 永久兼容承诺豁免表：统一补全局旗标（replace 需要全量抹除）；条目非法（无 pattern）直接丢弃。
  const allowlist = (manifest.portabilityLint.allowlist ?? [])
    .filter((a) => a && typeof a.pattern === 'string' && a.pattern)
    .map((a) => ({ ...a, re: new RegExp(a.pattern, (a.flags || '').includes('g') ? a.flags : `${a.flags || ''}g`) }));
  const files = [];
  for (const rel of scope) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue; // 缺失子面（如新项目未带某目录）：跳过不阻断
    if (fs.statSync(abs).isDirectory()) files.push(...walkMjs(abs));
    else if (abs.endsWith('.mjs')) files.push(abs);
  }
  const compiled = bannedPatterns.map((b) => ({ ...b, re: new RegExp(b.pattern, b.flags || '') }));
  const totals = Object.fromEntries(bannedPatterns.map((b) => [b.id, 0]));
  const hits = [];
  for (const f of files) {
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, i) => {
      // 永久兼容承诺先行抹除（等长占位，防抹除后跨词拼出新命中），再跑禁入模式计数
      const scanned = allowlist.reduce((t, a) => t.replace(a.re, (m) => '·'.repeat(m.length)), line);
      for (const { id, re } of compiled) {
        const m = re.exec(scanned);
        if (m) {
          totals[id] += 1;
          hits.push({ file: path.relative(repoRoot, f).replace(/\\/g, '/'), pattern: id, line: i + 1, text: line.trim().slice(0, 160) });
        }
      }
    });
  }
  return { totals, hits };
}

/** 读棘轮基线（缺失 = 全零——首次接入即红，逼基线显式落盘）。 */
export function loadBaseline(repoRoot = REPO_ROOT) {
  const p = path.join(repoRoot, '.agents', 'portability-baseline.json');
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    return raw.totals ?? {};
  } catch {
    return {};
  }
}

function writeBaseline(repoRoot, totals) {
  const p = path.join(repoRoot, '.agents', 'portability-baseline.json');
  fs.writeFileSync(p, `${JSON.stringify({ _comment: 'portability-lint 棘轮基线：引擎代码项目字面量存量计数，只降不升——修复后顺手下调（node .agents/scripts/portability-lint.mjs --update-baseline 重生成）。', totals }, null, 2)}\n`);
}

/**
 * 门禁核对：任一模式计数 > 基线 = 违规（返回明细）；全部 ≤ 基线通过。
 * 与 eslint-baseline 同哲学：只拦增量，存量留给后续卡片逐项清零。
 */
export function checkAgainstBaseline(repoRoot = REPO_ROOT) {
  const { totals, hits } = lintEngine(repoRoot);
  const baseline = loadBaseline(repoRoot);
  const violations = [];
  for (const [id, count] of Object.entries(totals)) {
    const allowed = baseline[id] ?? 0;
    if (count > allowed) {
      violations.push({
        pattern: id,
        count,
        allowed,
        detail: hits.filter((h) => h.pattern === id).map((h) => `${h.file}:${h.line} ${h.text}`),
      });
    }
  }
  return { totals, hits, violations };
}

// ---- CLI ----
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const update = process.argv.includes('--update-baseline');
  const { totals, hits, violations } = checkAgainstBaseline();
  if (update) {
    writeBaseline(REPO_ROOT, totals);
    console.log(`✓ 基线已更新：${JSON.stringify(totals)}`);
    process.exit(0);
  }
  if (violations.length) {
    console.error(`✗ portability-lint：${violations.length} 个模式超出基线（项目字面量只许住 workflow.json，见 .agents/engine-manifest.json）：`);
    for (const v of violations) {
      console.error(`  [${v.pattern}] ${v.count} > 基线 ${v.allowed}`);
      for (const d of v.detail) console.error(`    ${d}`);
    }
    process.exit(1);
  }
  console.log(`✓ portability-lint 通过：${hits.length} 处存量全部在基线内（修复后 --update-baseline 下调）`);
}
