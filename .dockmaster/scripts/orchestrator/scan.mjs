// scan.mjs — nightly 巡检信号源（Phase 2，docs 10.4）。
// 扫描 TODO/FIXME、依赖漏洞审计、测试失败、GitHub issues、已知问题账本（workflow.json
// knownIssuesDoc）、主干 CI 失败六类信号，**消毒后**生成提案卡落 drafts/（created_by:
// scanner、gate: L3）——巡检只出提案、绝不直接进队列：仓库内容进 worker prompt 的注入面，
// 第一道闸就是这里的内容消毒 + 人工批量 submit（或 autopilot 白名单自动提交，见
// autopilot.mjs 的授权矩阵）。
// 可移植性（2026-12-05 descriptor v2）：代码根/扩展名/注释形态读 cfg.layout，安全审计
// 信号源读 cfg.securityScan（npm audit / pip-audit 双口径），CI 信号源读 cfg.ci.workflowName，
// 账本路径读 cfg.knownIssuesDoc——各键缺省回落 node-ts 画像（零配置即可运行）。

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { queueDir, draftsDir } from './paths.mjs';
import { loadWorkflowConfig } from '../workflow-config.mjs';
import { hasCodeExt } from './layout.mjs';
import { runCmd } from './gates.mjs';
import { cardPath, findCard, listCards, queueRoot } from './queue.mjs';
import { appendEvent, logDir, toIsoLocal } from './events.mjs';
import { SUPERSEDED_DIR, draftsRoot, sweepLandedDrafts } from './drafts-gc.mjs';
import { saveDraftSnapshot } from './governance.mjs';
import { shellSpawnOptions, shellCommandline } from './spawn-shell.mjs';
import {
  SEMANTIC_MAX_SIGNALS,
  appendRelaySection,
  collectFilterContext,
  makeSemanticSpawnFn,
  normalizeSignalHashes,
  programFilter,
  readScanConfig,
  resolveSemanticEngine,
  semanticFilter,
  signalHash,
} from './eventfilter.mjs';

/** sha256 前 8 位：卡 id 稳定性用（内容不变 → 同 id → 重复巡检自然去重）。 */
export function sha8(s) {
  return createHash('sha256').update(String(s)).digest('hex').slice(0, 8);
}

/**
 * prompt injection 消毒：扫描到的仓库内容（注释文本、audit 摘要、测试输出）
 * 进任务卡（→ worker prompt）前压平——控制字符与空白折叠、删除命令结构字符、
 * 截断长度。不追求可读性完美，追求"无法携带指令结构"。
 */
export function sanitize(text, limit = 200, { keepAngle = false } = {}) {
  const cleaned = String(text ?? '')
    .replace(/\p{C}/gu, ' ') // 控制字符（含换行）
    .replace(keepAngle ? /[`|;${}]/g : /[`<>|;${}]/g, ' ') // 命令/模板结构字符（keepAngle：保留比较符/泛型语义）
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
  return cleaned.length === limit ? cleaned + '…' : cleaned;
}

// ---------------------------------------------------------------------------
// 信号源
// ---------------------------------------------------------------------------

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 扩展名清单 → 正则交替臂（剥前导点、转义；如 ['.py'] → 'py'）。 */
function extAlternation(exts) {
  return (exts ?? []).map((e) => escapeRe(String(e).replace(/^\./, ''))).filter(Boolean).join('|');
}

/** 行注释形态清单 → TODO/FIXME 识别正则（如 ['//'] → /\/\/\s*(TODO|FIXME)\b[:\s]?(.+)/；
 *  ['#'] 认 Python 的 `# TODO: …`）。缺省回落 '//'（node-ts 画像）。 */
function todoCommentRe(commentSyntax) {
  const parts = (Array.isArray(commentSyntax) && commentSyntax.length ? commentSyntax : ['//']).map(escapeRe);
  return new RegExp(`(?:${parts.join('|')})\\s*(TODO|FIXME)\\b[:\\s]?(.+)`);
}

/** 递归收集目录下的代码文件（按 layout.codeExts 过滤；跳过 node_modules/dist/release/.git）。 */
function walkCode(dir, exts, out = []) {
  let entries;
  try {
    // codeRoots 允许直接列单个文件（2026-12-08 校准：根目录 parse_* 脚本不在任何目录根下，
    // 旧实现只 readdir 目录会永久漏扫）。文件按扩展名判定，目录照常递归。
    const st = fs.statSync(dir);
    if (st.isFile()) {
      if (hasCodeExt(path.basename(dir), exts)) out.push(dir);
      return out;
    }
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || ['node_modules', 'dist', 'release'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkCode(p, exts, out);
    else if (hasCodeExt(e.name, exts)) out.push(p);
  }
  return out;
}

/** 信号源 1：代码根（cfg.layout.codeRoots）下 TODO/FIXME 注释（每个 TODO 一张卡）。
 *  收集扩展名与注释形态同经 cfg.layout（codeExts/commentSyntax；Python `# TODO` 即接入）。 */
export function scanTodo(repoRoot, cfg = loadWorkflowConfig(repoRoot)) {
  const layout = cfg.layout;
  if (!layout.codeRoots.length) return [];
  const todoRe = todoCommentRe(layout.commentSyntax);
  const todos = [];
  for (const root of layout.codeRoots) {
    const dir = path.join(repoRoot, root);
    if (!fs.existsSync(dir)) continue;
    for (const file of walkCode(dir, layout.codeExts)) {
      let lines;
      try {
        lines = fs.readFileSync(file, 'utf8').split('\n');
      } catch {
        continue;
      }
      lines.forEach((line, i) => {
        const m = todoRe.exec(line);
        if (m) todos.push({ file: path.relative(repoRoot, file).replace(/\\/g, '/'), line: i + 1, kind: m[1], text: sanitize(m[2], 200, { keepAngle: true }) });
      });
    }
  }
  // TODO 文本里点名的真实文件也纳入范围（2026-12-08 校准：注释所在文件常常不是要改的文件；
  // 只把注释文件写进 files_hint 会把 worker 引向错误目标）。只收仓库里真实存在的路径，
  // 防幻影文件污染纯度检查。
  const alt = extAlternation(layout.codeExts);
  const refRe = alt ? new RegExp(`[\\w./\\\\-]+\\.(?:${alt})`, 'g') : null;
  const referenced = (txt) => {
    if (!refRe) return [];
    const out = [];
    for (const m of String(txt).matchAll(refRe)) {
      const rel = m[0].replace(/\\/g, '/').replace(/^\.\//, '');
      if (!fs.existsSync(path.join(repoRoot, rel))) continue;
      out.push(rel);
    }
    return out;
  };
  return todos.map((t) => ({
    id: `scan-todo-${sha8(t.file + t.text)}`,
    type: 'refactor',
    priority: 'low',
    files_hint: [...new Set([t.file, ...referenced(t.text)])],
    goal: `处理 ${t.file}:${t.line} 的 ${t.kind}：${sanitize(t.text, 120, { keepAngle: true })}`,
    acceptance: '- 该 TODO/FIXME 所述问题已解决（或转成正式任务跟踪），代码里不再残留此条目',
    background: `巡检发现：${t.file}:${t.line} — ${t.kind}：${t.text}`,
  }));
}

/** 信号源 2：依赖漏洞审计（cfg.securityScan：cmd 缺省 npm audit --json 历史行为；
 *  format 只认 npm-audit / pip-audit 两种 JSON 口径。汇总为一张卡）。 */
/**
 * 解析依赖审计 JSON（纯函数，供单测）：双口径 npm-audit / pip-audit。
 * 关键纪律：工具报错 JSON（npm 的 {"error":{...}}，如 ENOLOCK）必须判不可用，
 * 绝不当成「无漏洞」——静默 false-clean 比漏报更危险（2026-12-08 实测修复）。
 * @returns {{ok:true, names:string[], items:string, total:number, goalLabel:string, hintFiles:string[]}|{ok:false, reason:string}}
 */
export function parseAuditJson(json, format = 'npm-audit') {
  if (!json || typeof json !== 'object') return { ok: false, reason: '输出不是 JSON 对象' };
  if (json.error) {
    const code = json.error.code ?? 'ERROR';
    const summary = json.error.summary ?? json.error.detail ?? '未知错误';
    return { ok: false, reason: `${code}：${summary}` };
  }
  if (format === 'pip-audit' || Array.isArray(json)) {
    // pip-audit 2.x 输出 {"dependencies":[{name,version,vulns}],...}；旧版是包数组——两形态都认。
    const list = Array.isArray(json) ? json : Array.isArray(json.dependencies) ? json.dependencies : null;
    if (!list) return { ok: false, reason: 'pip-audit 输出不是包数组（缺 dependencies）' };
    const pkgs = list.filter((p) => p && typeof p.name === 'string' && Array.isArray(p.vulns) && p.vulns.length);
    const names = pkgs.map((p) => p.name).sort();
    const items = names.map((n) => `${n}(${pkgs.find((p) => p.name === n).vulns.length})`).join(', ');
    return { ok: true, names, items, total: names.length, goalLabel: 'pip-audit', hintFiles: ['pyproject.toml', 'requirements.txt'] };
  }
  const vulns = json.vulnerabilities;
  if (!vulns || typeof vulns !== 'object' || Array.isArray(vulns)) {
    return { ok: false, reason: 'npm-audit 输出缺 vulnerabilities 字段' };
  }
  const names = Object.keys(vulns).sort();
  const items = names.map((n) => `${n}(${vulns[n].severity ?? '?'})`).join(', ');
  const total = json.metadata?.vulnerabilities?.total ?? names.length;
  return { ok: true, names, items, total, goalLabel: 'npm audit', hintFiles: ['package.json', 'package-lock.json'] };
}

export function scanAudit(repoRoot, cfg = loadWorkflowConfig(repoRoot)) {
  const sec = cfg.securityScan ?? { cmd: null, format: 'npm-audit' };
  const label = sec.format === 'pip-audit' ? 'pip-audit' : (sec.cmd ?? 'npm audit');
  let r;
  if (sec.cmd) {
    // 自定义审计命令（完整 shell 串，如 "pip-audit -f json"）：按 shell 串跑——win32 本就
    // 需要 shell，unix shell:true 与 runCmd 同款（命令来自 workflow.json，项目自管）
    r = spawnSync(sec.cmd, { cwd: repoRoot, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'], shell: true });
  } else {
    // Windows 的 npm 是 .cmd 包装，spawnSync 直调必 ENOENT——win32 走 shell（见 spawn-shell.mjs），
    // 并经 shellCommandline 整串化消 DEP0190；unix 保持数组直调不变。
    // 失败由下方 catch 归一为 skipped，但静默失效会掐断 nightly audit 信号源，这里必须能真跑起来
    const [auditCmd, auditArgs] = shellCommandline('npm', ['audit', '--json'], process.platform === 'win32');
    r = spawnSync(auditCmd, auditArgs, shellSpawnOptions(process.platform, { cwd: repoRoot, encoding: 'utf8', timeout: 120_000 }));
  }
  let json;
  try {
    json = JSON.parse(r.stdout ?? '');
  } catch {
    return { skipped: true, reason: `${label} 不可用（无 JSON 输出——无网络或无 lockfile？），跳过该信号源` };
  }
  const parsed = parseAuditJson(json, sec.format);
  if (!parsed.ok) return { skipped: true, reason: `${label} 不可用：${parsed.reason}，跳过该信号源` };
  const { names, items, total, goalLabel, hintFiles } = parsed;
  if (!names.length) return [];
  return [
    {
      id: `scan-audit-${sha8(names.join(',') + ':' + total)}`,
      type: 'deps',
      priority: 'high',
      files_hint: hintFiles,
      goal: `修复 ${goalLabel} 报告的 ${names.length} 个依赖漏洞`,
      acceptance: `- ${goalLabel} 不再报告这些漏洞（升级/替换/评估豁免并说明理由）`,
      background: `巡检发现依赖漏洞：${sanitize(items, 400)}`,
    },
  ];
}

/** 信号源 3：测试失败（跑 testCmd，失败才生成；每天最多一张，同日重复去重）。
 *  async：runCmd 已异步化（超时按进程树终止，不留 vitest 孤儿）。 */
export async function scanTests(repoRoot, testCmdStr, cfg = loadWorkflowConfig(repoRoot)) {
  const r = await runCmd(testCmdStr, repoRoot);
  if (r.ok) return [];
  const day = toIsoLocal().slice(0, 10);
  // files_hint 随项目布局（2026-12-08 实测：硬编码 src/test 对 C++/Python 仓库是错的范围，
  // 会误导门禁纯度检查与并行分区）。布局缺省时回落 node-ts 画像，保持可移植性。
  const roots = [...(cfg.layout?.testRoots ?? []), ...(cfg.layout?.codeRoots ?? [])];
  const hintOf = (p) => {
    const rel = String(p).replace(/\/+$/, '');
    if (!rel) return '';
    try {
      return fs.statSync(path.join(repoRoot, rel)).isFile() ? rel : `${rel}/**`;
    } catch {
      return `${rel}/**`;
    }
  };
  const hints = [...new Set(roots.map(hintOf).filter((x) => x && x !== '/**'))];
  return [
    {
      id: `scan-testfail-${day}`,
      type: 'bugfix',
      priority: 'high',
      files_hint: hints.length ? hints : ['src/**', 'test/**'],
      goal: `修复当前测试套件失败（巡检于 ${day}）`,
      acceptance: '- 巡检命令重跑测试全绿',
      background: `巡检发现测试失败（exit ${r.exitCode}），输出尾部：${sanitize(r.output, 400)}`,
    },
  ];
}

/** 纯映射：gh issue list 的 JSON → 任务卡数组（issue 内容过 sanitize——外部用户可写内容）。 */
export function issuesToCards(issues) {
  return (Array.isArray(issues) ? issues : [])
    .filter((i) => i && Number.isInteger(i.number) && typeof i.title === 'string' && i.title.trim())
    .map((i) => ({
      id: `scan-issue-${i.number}-${sha8(i.title.trim())}`,
      type: 'bugfix',
      priority: 'normal',
      files_hint: ['**'], // issue 不带文件线索：全通配（scope_purity 不误报；L3 人工闸兜底）
      goal: `处理 GitHub issue #${i.number}：${sanitize(i.title.trim(), 200)}`,
      acceptance: `- issue #${i.number} 所述问题已修复或有明确结论（关联提交/评论注明 #${i.number}，issue 可关闭）`,
      background: `巡检发现 open issue：${sanitize(i.url ?? '', 200) || '（无 URL）'}；正文摘录：${sanitize(i.body ?? '', 400) || '（无正文）'}`,
    }));
}

/**
 * 信号源 4：GitHub open issues（gh CLI，best-effort）。仅 origin 指向 GitHub 的仓库启用；
 * gh 未安装/未登录/超时 → { skipped, reason } 警告，不阻塞其余信号源。
 * opts.run 可注入假执行器（测试）；ORCH_GH_CLI 环境变量可指认 gh 路径（对齐 ORCH_ZCODE_CLI 惯例）。
 */
export function scanIssues(repoRoot, opts = {}) {
  let remote = '';
  try {
    remote = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: repoRoot, encoding: 'utf8', timeout: 10_000 }).stdout ?? '';
  } catch {
    /* 无 git/无远端 */
  }
  if (!/github\.com[:/]/i.test(remote.trim())) return { skipped: true, reason: 'origin 非 GitHub 远端，跳过 issues 信号源' };
  const gh = opts.gh ?? process.env.ORCH_GH_CLI ?? 'gh';
  const r = (opts.run ?? defaultGhRun)(gh, ['issue', 'list', '--state', 'open', '--limit', '50', '--json', 'number,title,body,url'], repoRoot);
  if (r.status !== 0) {
    return { skipped: true, reason: `gh issue list 不可用（未安装 gh 或未 gh auth login？）：${sanitize(r.stderr || '', 120) || `exit ${r.status}`}` };
  }
  let issues;
  try {
    issues = JSON.parse(r.stdout ?? '[]');
  } catch {
    return { skipped: true, reason: 'gh 输出不可解析，跳过 issues 信号源' };
  }
  return issuesToCards(issues);
}

function defaultGhRun(gh, args, cwd) {
  return spawnSync(gh, args, { cwd, encoding: 'utf8', timeout: 30_000 });
}

/** 信号源 5：已知问题账本（cfg.knownIssuesDoc，缺省 null = 不巡检——多数仓库没有这本账）
 *  的未修条目 → 提案。容错解析总览表 `| ID | 级别 | 位置 | 一句话 | 状态 |` 行：状态列含
 *  ☑/已修/已闭环 跳过、含「暂缓」跳过（人工已裁决维持，自主提案不得推翻）。
 *  位置列的文件线索按 cfg.layout.codeExts 提取；文件缺失/损坏 = 无该信号源，静默跳过不告警。 */
export function scanKnownIssues(repoRoot, cfg = loadWorkflowConfig(repoRoot)) {
  const rel = cfg.knownIssuesDoc;
  if (!rel) return [];
  const file = path.join(repoRoot, rel);
  if (!fs.existsSync(file)) return [];
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const alt = extAlternation(cfg.layout.codeExts);
  const hintRe = alt ? new RegExp(`[\\w./\\\\-]+\\.(?:${alt})`) : null;
  const codeRootGlob = `${String(cfg.layout.codeRoots[0] ?? 'src').replace(/\/+$/, '')}/**`;
  const cards = [];
  for (const line of text.split('\n')) {
    const m = /^\|\s*([A-Za-z]+-\d+)\s*\|/.exec(line);
    if (!m) continue;
    if (/☑|已修|已闭环|已合并|暂缓/.test(line)) continue;
    const cells = line.split('|').map((c) => c.trim()).filter(Boolean);
    // cells：[ID, 级别, 位置, 一句话, 状态]（宽松取用——列数可能因条目而异）
    const where = cells[2] ?? '';
    const what = cells[3] ?? line;
    const fileHint = hintRe ? hintRe.exec(where)?.[0]?.replace(/\\/g, '/') : null;
    // 级别列映射优先级（2026-12-08 校准）：P1/P0/high→high，P3/low→low，其余 normal。
    const level = String(cells[1] ?? '').trim().toUpperCase();
    const priority = ['P0', 'P1', 'HIGH', '严重'].includes(level) ? 'high' : ['P3', 'LOW', '低'].includes(level) ? 'low' : 'normal';
    // 可选第 6 列「类型」（2026-12-08 校准）：实现新功能不该被统一标成 refactor。
    const typeCell = String(cells[5] ?? '').trim().toLowerCase();
    const type = ['bugfix', 'feature', 'docs', 'deps', 'refactor'].includes(typeCell) ? typeCell : 'refactor';
    // 可选第 7 列「验收」（2026-12-08 校准）：发现阶段就要给出可检查判据，不能只写「按账本闭环」。
    const acceptanceCell = String(cells[6] ?? '').trim();
    cards.push({
      id: `scan-ki-${m[1].toLowerCase()}`,
      type,
      priority,
      files_hint: [fileHint ?? codeRootGlob],
      goal: `处理已知问题 ${m[1]}（${level || 'P?'}）：${sanitize(what, 160, { keepAngle: true })}`,
      acceptance: acceptanceCell
        ? `- ${sanitize(acceptanceCell, 300, { keepAngle: true })}`
        : `- ${m[1]} 项按账本维护约定闭环：修复后在 ${rel} 勾选该项并标注日期与 commit`,
      background: `巡检发现已知问题账本未修条目：${sanitize(where, 120, { keepAngle: true })} — ${sanitize(what, 300, { keepAngle: true })}`,
    });
  }
  return cards;
}

// ---------------------------------------------------------------------------
// CI 信号 · streak 级去重（2026-11-17 信号新鲜度）：旧实现只取最近一条失败 run、id 取
// 该 run 的 head sha——同一段红 streak 里每个新失败 run 都派生新 id，夜巡连着派重复卡
// （实证：scan-ci-a49876e0 与 scan-ci-50bd710a 是同一 develop 红 streak 的两张独立卡）。
// 改为以「失败 streak 首个 run」派 id：去重键 = test workflow + 分支 + streak 首个 run，
// streak 不重开则 id 不变，runScan 的同 id 存在性去重自然收口（非逐 run id）；旧版逐
// run id 的存量卡按卡内 run 号/sha 引用对拍桥接（cardCoversStreak）。
// ---------------------------------------------------------------------------

/** 连续失败 streak（纯函数）：runs 按 gh run list 次序（最新在前），自头连续取
 *  conclusion==='failure' 的段，遇绿/进行中/取消即止。返回 { runs, firstRun }——
 *  firstRun 是段内最旧一条：同一红 streak 里它保持不变（streak 增长只在头部追加），
 *  是 id 稳定性的锚。 */
export function ciFailureStreak(runs) {
  const streak = [];
  for (const r of Array.isArray(runs) ? runs : []) {
    if (r?.conclusion !== 'failure' || !r?.headSha) break;
    streak.push(r);
  }
  return { runs: streak, firstRun: streak.length ? streak[streak.length - 1] : null };
}

/** 从卡文本提取 run 引用：run 号（goal「run #id」/background「run id」）与 commit sha
 *  （background「head sha」/acceptance「对应提交 sha」）。scan-ci 卡措辞由 renderCard
 *  固定产出，旧版存量卡同格式；数字下限防误吸无关数字。 */
export function cardRunRefs(text) {
  const s = String(text ?? '');
  const runIds = new Set();
  for (const m of s.matchAll(/\brun\s*#?(\d{3,})\b/g)) runIds.add(m[1]);
  const shas = new Set();
  // 对应提交 不带前导 \b：JS \b 定义在 \w 与非 \w 之间，纯 CJK 引导词前导 \b 永不成立
  // （「；对应提交」场景 sha 永远抓不到）；head 保留双侧 \b 防 header 之类前缀误命中。
  for (const m of s.matchAll(/(?:\bhead\b|对应提交)\s*([0-9a-f]{8,40})\b/gi)) shas.add(m[1].toLowerCase());
  return { runIds, shas };
}

/** 卡是否覆盖当前失败 streak（run 号精确相等；sha 互为前缀——卡里存全 sha 或 8 位短
 *  sha，gh 数据给全 sha）。 */
export function cardCoversStreak(text, runs) {
  const { runIds, shas } = cardRunRefs(text);
  for (const r of Array.isArray(runs) ? runs : []) {
    if (runIds.has(String(r.databaseId))) return true;
    const sha = String(r.headSha ?? '').toLowerCase();
    if (!sha) continue;
    for (const s of shas) {
      if (sha.startsWith(s) || s.startsWith(sha)) return true;
    }
  }
  return false;
}

/** 同 streak 在途卡对照面：drafts/ 顶层 + 非终态队列卡（merged/failed 是已了结结果，
 *  不算在途——失败卡重开新卡是正当重派）。损坏卡跳过。 */
function openCiCards(repoRoot) {
  const out = [];
  const dir = draftsRoot(repoRoot);
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith('scan-ci-') || !f.endsWith('.md')) continue;
      try {
        out.push({ id: f.replace(/\.md$/, ''), text: fs.readFileSync(path.join(dir, f), 'utf8') });
      } catch { /* 损坏卡跳过 */ }
    }
  } catch { /* drafts/ 不存在 */ }
  const root = queueRoot(repoRoot);
  for (const st of ['pending', 'running', 'reviewing', 'awaiting-human', 'blocked']) {
    for (const id of listCards(root, st)) {
      if (!id.startsWith('scan-ci-')) continue;
      try {
        out.push({ id, text: fs.readFileSync(cardPath(root, st, id), 'utf8') });
      } catch { /* 损坏卡跳过 */ }
    }
  }
  return out;
}

/**
 * 信号源 6：主干 test 失败（gh run list，best-effort，模式同 scanIssues）。
 * streak 级去重：取最近 30 条 run 截出当前连续失败 streak，id 由 streak 首个 run 的
 * head sha 派生（去重键 = test workflow + 分支 + streak 首个 run，非逐 run id）——
 * 同一段红 streak 反复巡检得到同一 id，runScan 存在性去重自然收口；streak 恢复绿后
 * 重红 = 新 streak（首个 run 变了）→ 新 id 新卡。已有在途卡覆盖同一 streak 时跳过
 * （桥接旧版逐 run id 存量卡）。run 恢复绿后不再生成。
 */
export function scanCI(repoRoot, opts = {}) {
  let remote = '';
  try {
    remote = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: repoRoot, encoding: 'utf8', timeout: 10_000 }).stdout ?? '';
  } catch {
    /* 无 git/无远端 */
  }
  if (!/github\.com[:/]/i.test(remote.trim())) return { skipped: true, reason: 'origin 非 GitHub 远端，跳过 CI 信号源' };
  const branch = opts.baseBranch ?? 'develop';
  // CI workflow 名（cfg.ci.workflowName，缺省 "test" 历史行为）
  const wf = (opts.workflowName ?? loadWorkflowConfig(repoRoot).ci.workflowName ?? 'test').trim() || 'test';
  const gh = opts.gh ?? process.env.ORCH_GH_CLI ?? 'gh';
  const r = (opts.run ?? defaultGhRun)(gh, ['run', 'list', '--workflow', wf, '--branch', branch, '--limit', '30', '--json', 'databaseId,headSha,displayTitle,conclusion'], repoRoot);
  if (r.status !== 0) {
    return { skipped: true, reason: `gh run list 不可用（未安装 gh 或未 gh auth login？）：${sanitize(r.stderr || '', 120) || `exit ${r.status}`}` };
  }
  let runs;
  try {
    runs = JSON.parse(r.stdout ?? '[]');
  } catch {
    return { skipped: true, reason: 'gh 输出不可解析，跳过 CI 信号源' };
  }
  const streak = ciFailureStreak(runs);
  if (!streak.firstRun) return [];
  const covered = openCiCards(repoRoot).find((c) => cardCoversStreak(c.text, streak.runs));
  if (covered) {
    return { skipped: true, reason: `CI 失败 streak 已有在途卡 ${covered.id}，跳过开卡（去重键：${wf} workflow+${branch}+streak 首个 run）` };
  }
  const shortSha = String(streak.firstRun.headSha).slice(0, 8);
  return [
    {
      id: `scan-ci-${shortSha}`,
      type: 'bugfix',
      priority: 'high',
      files_hint: ['src/**', 'test/**'],
      goal: `修复主干（${branch}）${wf} 失败 run #${streak.firstRun.databaseId}`,
      acceptance: `- 失败测试修复；对应提交 ${shortSha} 上的 ${wf} workflow 全绿`,
      background: `巡检发现主干 ${wf} 失败：连续 ${streak.runs.length} 个 run 失败（streak 首个 run ${streak.firstRun.databaseId}：${sanitize(streak.firstRun.displayTitle ?? '', 160)}，head ${streak.firstRun.headSha}）`,
    },
  ];
}

// ---------------------------------------------------------------------------
// 生成提案卡（写 drafts/，机器来源提案由 created_by: scanner 标识；不直接进队列——
// id 已存在于队列任何状态目录或 drafts/ 则跳过）
// ---------------------------------------------------------------------------

function renderCard(c) {
  // signal_hashes 落盘前写侧归一（normalizeSignalHashes，P1-⑨）：非数组/野值 → 空数组
  // → 整行省略，frontmatter 里只可能出现干净的碰撞键数组（口径与读侧 collectFilterContext 对称）
  const signalHashes = normalizeSignalHashes(c.signal_hashes);
  return [
    '---',
    `id: ${c.id}`,
    `type: ${c.type}`,
    `priority: ${c.priority}`,
    `created_at: ${toIsoLocal()}`,
    'created_by: scanner',
    // 信号哈希（eventfilter.signalHash）：程序过滤的数据基础——后续同源信号与它碰撞
    // 决定直通/去重（issue 按号、其余按内容），frontmatter 校验容忍该字段缺省
    ...(signalHashes.length ? [`signal_hashes: [${signalHashes.join(', ')}]`] : []),
    // 证据行（评分择优的输入面，score.mjs/调度定序消费）：scan 卡统一从背景段派生——
    // 信号描述本身就是证据；planner 提案卡的 score/evidence 由 prompt 契约产出
    'evidence:',
    `  - 巡检信号：${String(c.background).replace(/\s+/g, ' ').slice(0, 160)}`,
    'files_hint:',
    ...c.files_hint.map((f) => `  - ${f}`),
    'workflows:',
    '  - feature-branch',
    'gate: L3',
    '---',
    '',
    `# 目标`,
    c.goal,
    '',
    `# 验收标准`,
    c.acceptance,
    '',
    `# 背景`,
    c.background,
    '',
  ].join('\n');
}

/**
 * 执行巡检并落提案。返回 { created, skipped, warnings, relayed, dropped, filter }。
 * opts: { todo, audit, tests, issues, ki, ci, dryRun, testCmd, gh, ghRun, baseBranch,
 *         semanticSpawnFn, semanticTimeoutMs, now, recentWindowDays }
 * 产出一律落 drafts/（提案态）：submitDraft 进队列（人工 submit 或 autopilot 白名单）。
 * 信号两级过滤（eventfilter.mjs，参考 DeepSeek《Super-agent 设计探索》3.1/3.2）：
 *   第一级程序 Fast Path 永远启用（零成本）——同源信号直通在途卡（不重复开卡）、
 *   与 14 天内 merged/failed 卡同信号的丢弃；第二级 LLM Slow Path 按 workflow.json
 *   scan.smartFilter（缺省 false）批量一次调用，失败全部保守回落开卡。
 *   每个直通/丢弃/跳过都落事件（logs/scan/events.jsonl），每轮一条 scan_filtered 总账。
 */
export async function runScan(repoRoot, opts = {}) {
  const root = queueDir(repoRoot);
  const drafts = draftsDir(repoRoot);
  fs.mkdirSync(path.join(root, 'pending'), { recursive: true });
  fs.mkdirSync(drafts, { recursive: true });
  const dry = opts.dryRun === true;
  const created = [];
  const skipped = [];
  const warnings = [];
  const relayedOut = [];
  const droppedOut = [];
  const qdir = logDir(repoRoot, 'scan'); // scan 级事件（signal_relayed/dropped、scan_semantic、scan_filtered、scan_source）
  // 信号源可用性留痕（2026-12-08 校准）：不可用/跳过 ≠ 干净；每源一条 scan_source。
  const sourceEvent = (source, status, cards = [], reason = '') => {
    try {
      appendEvent(qdir, 'scan_source', {
        source,
        status,
        cards: cards.length,
        ...(reason ? { reason: String(reason).slice(0, 200) } : {}),
      });
    } catch { /* 留痕失败不阻断巡检 */ }
  };

  // 信号新鲜度（2026-11-17）：卡体带「已落地」标注的提案自动归档迁 drafts/superseded/
  // （landed 标注）——不再作为活信号进入任何规划输入（planner 输入组装侧另有过滤兜底）。
  // dry-run 不动盘；失败告警留原地，下次巡检重试。
  if (!dry) {
    const landed = sweepLandedDrafts(repoRoot);
    for (const f of landed.moved) warnings.push(`已落地提案自动归档：${f} → drafts/${SUPERSEDED_DIR}/（landed 标注）`);
    for (const x of landed.failed) warnings.push(`已落地提案归档失败（${x.file}）：${x.reason}——留原地，下次巡检重试`);
  }

  const candidates = [];
  if (opts.todo) {
    const cs = scanTodo(repoRoot);
    candidates.push(...cs);
    sourceEvent('todo', 'ok', cs);
  }
  if (opts.audit) {
    const r = scanAudit(repoRoot);
    if (r.skipped) {
      warnings.push(r.reason);
      sourceEvent('audit', 'skipped', [], r.reason);
    } else {
      candidates.push(...r);
      sourceEvent('audit', 'ok', r);
    }
  }
  if (opts.tests) {
    const cs = await scanTests(repoRoot, opts.testCmd); // scanTests 走异步 runCmd（超时树杀）
    candidates.push(...cs);
    sourceEvent('tests', cs.length ? 'fail' : 'ok', cs);
  }
  if (opts.issues) {
    const r = scanIssues(repoRoot, { gh: opts.gh, run: opts.ghRun }); // ghRun：测试注入假执行器
    if (r.skipped) {
      warnings.push(r.reason);
      sourceEvent('issues', 'skipped', [], r.reason);
    } else {
      candidates.push(...r);
      sourceEvent('issues', 'ok', r);
    }
  }
  if (opts.ki) {
    // 不可用 ≠ 干净（2026-12-08 校准）：未配置/账本缺失要显式告警，否则「无新信号」会被误读。
    const kiCfg = loadWorkflowConfig(repoRoot);
    if (!kiCfg.knownIssuesDoc) {
      warnings.push('已知问题信号源未配置（workflow.json knownIssuesDoc），跳过');
      sourceEvent('ki', 'skipped', [], 'knownIssuesDoc 未配置');
    } else if (!fs.existsSync(path.join(repoRoot, kiCfg.knownIssuesDoc))) {
      warnings.push(`已知问题账本不存在：${kiCfg.knownIssuesDoc}，跳过`);
      sourceEvent('ki', 'skipped', [], `账本不存在：${kiCfg.knownIssuesDoc}`);
    } else {
      const cs = scanKnownIssues(repoRoot, kiCfg);
      candidates.push(...cs);
      sourceEvent('ki', 'ok', cs);
    }
  }
  if (opts.ci) {
    const r = scanCI(repoRoot, { baseBranch: opts.baseBranch, gh: opts.gh, run: opts.ghRun });
    if (r.skipped) {
      warnings.push(r.reason);
      sourceEvent('ci', 'skipped', [], r.reason);
    } else {
      candidates.push(...r);
      sourceEvent('ci', 'ok', r);
    }
  }
  // 信号哈希（frontmatter signal_hashes + 程序过滤碰撞键）：issue 按号、其余按内容（id）。
  // 经 normalizeSignalHashes 过一手（写入口径收紧，P1-⑨）——signalHash 恒产出单条干净
  // 哈希，这里归一是防御性声明：signal_hashes 的唯一合法形态就是干净哈希数组
  for (const c of candidates) c.signal_hashes = normalizeSignalHashes([signalHash(c)]);

  // 既有去重先行：同 id 卡在任何状态目录都已存在 → 原样跳过（不直通，防同一信号夜夜重复 append）
  const fresh = [];
  for (const c of candidates) {
    if (findCard(root, c.id) || fs.existsSync(path.join(drafts, `${c.id}.md`))) {
      skipped.push(c.id);
      continue;
    }
    fresh.push(c);
  }

  // ---- 两级过滤 · 第一级：程序 Fast Path（零成本，永远启用）----
  const { keep, relayed, dropped } = programFilter(
    fresh,
    collectFilterContext(root, { now: opts.now, recentWindowDays: opts.recentWindowDays }),
  );

  // 订阅直通：同源信号 append 进在途卡（pending 下次 run 被 prompt 带上；running 仅留痕）
  for (const r of relayed) {
    if (dry) {
      created.push(`[dry-run] ${r.signal.id}（直通 → ${r.card}）`);
      relayedOut.push(r);
      continue;
    }
    try {
      const section = appendRelaySection(cardPath(root, r.card_state, r.card), r.signal);
      if (section == null) {
        // 卡内已有同一信号的直通记录（幂等防重）：不再开卡也不再重复 append
        droppedOut.push({ signal: r.signal, reason: 'already_relayed', card: r.card, card_state: r.card_state });
        appendEvent(qdir, 'signal_dropped', { signal: r.signal.id, reason: 'already_relayed', card: r.card, card_state: r.card_state });
        continue;
      }
      relayedOut.push(r);
      appendEvent(qdir, 'signal_relayed', { signal: r.signal.id, card: r.card, card_state: r.card_state });
    } catch (e) {
      warnings.push(`补充信号追加失败（${r.card}）：${String(e?.message ?? e).slice(0, 120)}——回落为开卡`);
      keep.push(r.signal); // 追加失败回落为开卡（宁多勿漏）
    }
  }
  for (const d of dropped) {
    droppedOut.push(d);
    if (!dry) appendEvent(qdir, 'signal_dropped', { signal: d.signal.id, reason: d.reason, ...(d.card ? { card: d.card, card_state: d.card_state } : {}) });
  }

  // ---- 两级过滤 · 第二级：LLM Slow Path（批量一次调用，scan.smartFilter 开启才走）----
  const sem = { cards: [...keep], drops: [], merges: [], overflow: 0, fallback: null, used_llm: false };
  let smartState = 'off';
  const scanCfg = readScanConfig(repoRoot);
  if (scanCfg.smartFilter) smartState = 'on';
  if (dry) {
    if (scanCfg.smartFilter && keep.length) warnings.push('dry-run：LLM 语义过滤层未执行（预览按程序过滤结果直接计卡）');
  } else if (scanCfg.smartFilter && keep.length) {
    smartState = 'ran';
    const engine = resolveSemanticEngine(repoRoot, scanCfg);
    if (!engine.available) {
      smartState = 'skipped';
      appendEvent(qdir, 'scan_semantic', { skipped: engine.reason });
    } else {
      const spawnFn = opts.semanticSpawnFn ?? makeSemanticSpawnFn(engine.engine, { cwd: repoRoot, model: engine.model, timeoutMs: opts.semanticTimeoutMs });
      try {
        // 决策留底：traceDir=logs/scan（taskId 固定 scan），开关/上界走 workflow.json trace 键
        const r = semanticFilter(keep, { spawnFn, maxSignals: SEMANTIC_MAX_SIGNALS, traceDir: scanCfg.trace.enabled ? qdir : null, traceOpts: scanCfg.trace });
        sem.cards = r.cards;
        sem.merges = r.merges;
        sem.overflow = r.overflow;
        sem.used_llm = r.used_llm;
        if (r.fallback) {
          sem.fallback = r.fallback;
          smartState = 'fallback';
          appendEvent(qdir, 'scan_semantic', { fallback: r.fallback });
        } else {
          appendEvent(qdir, 'scan_semantic', { ran: true, candidates: keep.length, cards: r.cards.length, drops: r.drops.length, merges: r.merges.length, overflow: r.overflow });
        }
        for (const d of r.drops) {
          sem.drops.push(d);
          droppedOut.push(d);
          appendEvent(qdir, 'signal_dropped', { signal: d.signal.id, reason: d.reason });
        }
      } catch (e) {
        // semanticFilter 内部已保守回落，这里兜底防御（filter 层异常绝不阻断巡检）
        sem.fallback = `semanticFilter 异常：${String(e?.message ?? e).slice(0, 200)}`;
        smartState = 'fallback';
        appendEvent(qdir, 'scan_semantic', { fallback: sem.fallback });
      }
    }
    if (sem.fallback) warnings.push(`LLM 语义过滤回落全开卡：${sem.fallback}`);
  }

  // ---- 落卡（keep 全集；dry-run 只报告不写入）----
  const writeCard = (c) => {
    if (findCard(root, c.id)) {
      skipped.push(c.id);
      return;
    }
    if (dry) {
      created.push(`[dry-run] ${c.id}`);
      return;
    }
    const text = renderCard(c);
    fs.writeFileSync(path.join(drafts, `${c.id}.md`), text);
    try { saveDraftSnapshot(repoRoot, c.id, text); } catch { /* 台账失败不阻断巡检 */ }
    created.push(c.id);
  };
  for (const c of sem.cards) writeCard(c);

  // merge 归并（简化实现）：被合并信号以「补充信号」追加进保留卡，不真删信号；
  // 保留卡不存在/追加失败 → 该信号按 card 保守回落（宁多勿漏）
  for (const m of sem.merges) {
    if (dry) {
      created.push(`[dry-run] ${m.signal.id}（merge → ${m.target}）`);
      continue;
    }
    // merge 目标先找队列在途卡（pending），没有再找本轮刚落的提案草稿（drafts）——本地语义：提案落 drafts/
    const pendingP = cardPath(root, 'pending', m.target);
    const draftP = path.join(drafts, `${m.target}.md`);
    const targetP = fs.existsSync(pendingP) ? pendingP : draftP;
    const targetState = fs.existsSync(pendingP) ? 'pending' : 'drafts';
    if (!fs.existsSync(targetP)) {
      writeCard(m.signal);
      continue;
    }
    try {
      const section = appendRelaySection(targetP, m.signal);
      if (section == null) {
        droppedOut.push({ signal: m.signal, reason: 'already_relayed', card: m.target, card_state: targetState });
        appendEvent(qdir, 'signal_dropped', { signal: m.signal.id, reason: 'already_relayed', card: m.target, card_state: targetState, via: 'merge' });
        continue;
      }
      appendEvent(qdir, 'signal_relayed', { signal: m.signal.id, card: m.target, card_state: targetState, via: 'merge' });
    } catch (e) {
      warnings.push(`归并信号追加失败（${m.target}）：${String(e?.message ?? e).slice(0, 120)}——回落为开卡`);
      writeCard(m.signal);
    }
  }

  // 每轮 scan 一条总账（永不静默）：raw=本轮信号总数（含既有卡去重跳过与直通回落）
  if (!dry) {
    appendEvent(qdir, 'scan_filtered', {
      raw: candidates.length,
      keep: sem.cards.length,
      relayed: relayedOut.length,
      dropped: droppedOut.length,
      merged_away: sem.merges.length,
      smart_filter: smartState, // off | on（配置了但无候选） | ran | skipped | fallback
    });
  }

  if (relayedOut.length) warnings.push(`同源信号直通在途卡 ${relayedOut.length} 条（事件 signal_relayed，不重复开卡）`);
  if (droppedOut.length) warnings.push(`信号去重丢弃 ${droppedOut.length} 条（事件 signal_dropped）`);
  if (sem.merges.length) warnings.push(`同根因信号归并 ${sem.merges.length} 条进保留卡`);
  return {
    created,
    skipped,
    warnings,
    relayed: relayedOut,
    dropped: droppedOut,
    filter: { raw: candidates.length, keep: sem.cards.length, relayed: relayedOut.length, dropped: droppedOut.length, merged_away: sem.merges.length },
  };
}
