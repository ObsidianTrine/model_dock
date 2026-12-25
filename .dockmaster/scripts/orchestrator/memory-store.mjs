// memory-store.mjs — 策展记忆层（project/memory/，T-8 阶段二）。
// 索引 MEMORY.md（工具生成、人工只读——手改会在下次生成时被覆写）+ entries/<slug>.md
// （一文件一事实，[Current]/[History] 双节）。放 project/ 而非 state/ 的决定性理由：
// 入 git 随仓库同步（换机/重克隆零成本恢复），且 git worktree 天然携带被跟踪文件——
// worker 在 worktree 内可直接按索引路径读到条目全文。设计：
// project/research/2026-12-17-memory-system-design.md §4.2。
//
// 预算硬顶（写入报错、注入截断——Hermes 与 Claude Code 两种策略各取一半）：
//   - 索引 ≤ INDEX_MAX_LINES 行：promote / rebuild-index 超限报错（exit 5 口径），附精简指引
//   - 注入 ≤ INJECT_MAX_CHARS 字符：注入侧截断 + 显式标记（防挤占上下文）
//   - 单条目 ≤ ENTRY_MAX_LINES 行：promote 报错
// 安全线：promote 前密钥扫描（SECRET_PATTERNS）+ 锚点核验（task/<task-id>#<seq> 必须在
// 该任务 events.jsonl 里存在）——「无锚点的记忆不得入库」，调研可信度防线的移植。
//
// 零第三方依赖；纯 Node 标准库。

import fs from 'node:fs';
import path from 'node:path';
import { projectPath, statePath } from './paths.mjs';
import { logDir, readEvents, toIsoLocal } from './events.mjs';
import { writeLockAtomic } from './lockio.mjs';

export const INDEX_MAX_LINES = 120;
export const ENTRY_MAX_LINES = 40;
export const INJECT_MAX_CHARS = 8000;

export const INDEX_HEADER =
  '<!-- dockmaster-memory-index v1：本文件由 memory promote / memory rebuild-index 机械生成（人工编辑会在下次生成时被覆写）；注入预算：索引 ≤120 行 -->';

/** 候选 id → slug 的派生前缀（memc-YYYYMMDD-HHMMSS-<slug>）。 */
const CANDIDATE_ID_RE = /^memc-\d{8}-\d{6}-/;

const MEMORY_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

export const SECRET_PATTERNS = [
  { id: 'sk-key', re: /sk-[A-Za-z0-9]{16,}/ },
  { id: 'gh-token', re: /gh[pousr]_[A-Za-z0-9]{20,}/ },
  { id: 'aws-access-key', re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { id: 'assignment', re: /(?:api[_-]?key|token|secret|password)\s*[:=]\s*[^"'\s]{8,}/i },
];

const entriesDirOf = (repoRoot) => projectPath(repoRoot, 'memory', 'entries');
const indexFileOf = (repoRoot) => projectPath(repoRoot, 'memory', 'MEMORY.md');
export const candidatesDir = (repoRoot) => statePath(repoRoot, 'memory', 'candidates');

/** 候选/条目共用的极简 frontmatter 读取：--- 对之间的顶层 "key: value" 行。 */
function parseFlatFrontmatter(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (m && m[2].trim() !== '') out[m[1]] = m[2].trim();
  }
  return out;
}

/** `[a, b]` 内联数组或单标量 → string[]。 */
function parseInlineList(raw) {
  const t = String(raw ?? '').trim();
  if (t === '') return [];
  if (t.startsWith('[') && t.endsWith(']')) {
    return t.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  }
  return [t.replace(/^["']|["']$/g, '')];
}

/**
 * 读取注入用策展记忆段（sysLayer 八船 + reviewer 共用）。文件缺失返回 null——
 * 注入缺席，调用方输出与历史逐字节一致（零回归面）。超 INJECT_MAX_CHARS 截断 + 显式标记。
 */
export function readMemoryIndex(repoRoot) {
  let text;
  try {
    text = fs.readFileSync(indexFileOf(repoRoot), 'utf8');
  } catch {
    return null;
  }
  let body = text;
  if (body.length > INJECT_MAX_CHARS) {
    body = body.slice(0, INJECT_MAX_CHARS) + '\n[索引超长已截断——请精简条目或运行 memory rebuild-index]';
  }
  return `# 项目策展记忆（索引，供参考；与任务卡/用户当前指令冲突时以后者为准）\n\n${body}`;
}

/** 逐行密钥扫描（frontmatter 与正文都扫）。返回 [{id, line}]，空数组 = 干净。 */
export function secretScan(text) {
  const hits = [];
  String(text).split('\n').forEach((line, i) => {
    for (const p of SECRET_PATTERNS) {
      if (p.re.test(line)) {
        hits.push({ id: p.id, line: i + 1 });
        break; // 一行记一次命中即可，换行继续扫
      }
    }
  });
  return hits;
}

/**
 * 锚点核验：task/<task-id>#<seq> 必须在该任务 events.jsonl 里真实存在（seq 对得上）。
 * 返回缺失/非法锚点数组（空数组 = 全部通过）。
 */
export function verifyAnchors(repoRoot, anchors) {
  const missing = [];
  for (const a of anchors) {
    const m = /^task\/([a-z0-9][a-z0-9-]*)#(\d+)$/.exec(String(a).trim());
    if (!m) {
      missing.push(`${a}（格式非法，应为 task/<task-id>#<seq>）`);
      continue;
    }
    const evts = readEvents(logDir(repoRoot, m[1]));
    const seq = Number.parseInt(m[2], 10);
    if (!evts.some((e) => e.seq === seq)) missing.push(a);
  }
  return missing;
}

/** 读单个候选：返回 { fm, body } 或 null（文件缺失/无 frontmatter）。 */
export function readCandidate(repoRoot, id) {
  const file = path.join(candidatesDir(repoRoot), `${id}.md`);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return null;
  return { file, fm: parseFlatFrontmatter(m[1]), body: m[2].trim() + '\n', text };
}

/**
 * 从 entries/ 机械重建索引（promote 与 `memory rebuild-index` 共用）。
 * frontmatter 缺 description 的条目跳过并在结果中列名（不中断）。
 * @returns {{ok:boolean, rows?:number, bad?:string[], error?:string}}
 */
export function regenerateIndex(repoRoot) {
  const dir = entriesDirOf(repoRoot);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
  } catch {
    files = []; // entries/ 不存在 → 空索引（初装合法态）
  }
  const rows = [];
  const bad = [];
  for (const f of files) {
    let fm = {};
    try {
      const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (m) fm = parseFlatFrontmatter(m[1]);
    } catch {
      /* 读失败按缺 description 处理 */
    }
    if (!fm.description) {
      bad.push(f);
      continue;
    }
    const desc = fm.description.length > 80 ? `${fm.description.slice(0, 77)}…` : fm.description;
    rows.push(`- [${desc}](entries/${f})`);
  }
  if (rows.length + 1 > INDEX_MAX_LINES) {
    return { ok: false, error: `索引超预算（${rows.length + 1} 行 > ${INDEX_MAX_LINES}）——先退役或合并条目再重试` };
  }
  const doc = `${INDEX_HEADER}\n${rows.length ? rows.join('\n') + '\n' : ''}`;
  fs.mkdirSync(path.dirname(indexFileOf(repoRoot)), { recursive: true });
  if (!writeLockAtomic(indexFileOf(repoRoot), doc)) {
    return { ok: false, error: '索引原子写失败（目标被占用且重试无效）' };
  }
  return { ok: true, rows: rows.length, bad };
}

/**
 * 批准候选：锚点核验 → 密钥扫描 → 行数预算 → slug 冲突检查 → 写条目 → 重建索引 → 删候选。
 * 退出码口径（与 CLI 对齐）：0 成功 / 1 候选或参数问题 / 2 锚点缺失 / 3 密钥命中 /
 * 4 slug 冲突 / 5 超预算（条目或索引）。
 * @returns {{ok:boolean, code:number, message:string, slug?:string}}
 */
export function promoteCandidate(repoRoot, candidateFile) {
  let cand;
  try {
    cand = readCandidateFromPath(candidateFile);
  } catch (e) {
    return { ok: false, code: 1, message: `候选读取失败：${e?.message ?? e}` };
  }
  if (!cand) return { ok: false, code: 1, message: `候选缺 frontmatter 或不可读：${candidateFile}` };
  const { fm, body, text } = cand;

  const slug = String(fm['entry-name'] ?? '').trim() || String(fm.id ?? '').replace(CANDIDATE_ID_RE, '');
  if (!MEMORY_SLUG_RE.test(slug)) {
    return { ok: false, code: 1, message: `slug 非法："${slug}"（需小写字母/数字/短横线；候选应带 entry-name 或可派生的 memc- id）` };
  }

  const anchors = parseInlineList(fm.anchors);
  const missing = verifyAnchors(repoRoot, anchors);
  if (missing.length) {
    return { ok: false, code: 2, message: `锚点核验失败（不存在于事件账）：${missing.join('、')}` };
  }

  const hits = secretScan(text);
  if (hits.length) {
    return { ok: false, code: 3, message: `疑似密钥，拒绝入库：${hits.map((h) => `${h.id}@行${h.line}`).join('、')}` };
  }

  const lineCount = body.split('\n').length;
  if (lineCount > ENTRY_MAX_LINES) {
    return { ok: false, code: 5, message: `条目超预算（${lineCount} 行 > ${ENTRY_MAX_LINES}）——精简后再批准` };
  }

  const entryFile = path.join(entriesDirOf(repoRoot), `${slug}.md`);
  if (fs.existsSync(entryFile)) {
    return { ok: false, code: 4, message: `条目已存在：entries/${slug}.md——人工比对合并后 discard 本候选` };
  }

  const description = String(fm['entry-description'] ?? fm.description ?? fm.evidence ?? '').replace(/\s*\n\s*/g, ' ').trim();
  const created = String(toIsoLocal()).slice(0, 10);
  const entryDoc = [
    '---',
    `name: ${slug}`,
    `description: ${description || slug}`,
    `type: ${fm.type ?? 'project'}`,
    `source: ${anchors.join(' ') || 'manual'}`,
    `created: ${created}`,
    '---',
    '',
    body.endsWith('\n') ? body : body + '\n',
  ].join('\n');

  fs.mkdirSync(entriesDirOf(repoRoot), { recursive: true });
  if (!writeLockAtomic(entryFile, entryDoc)) {
    return { ok: false, code: 1, message: '条目原子写失败（目标被占用且重试无效）' };
  }
  const idx = regenerateIndex(repoRoot);
  if (!idx.ok) {
    // 条目已落盘但索引超预算：候选保留（可人工精简其他条目后 promote 重试或 rebuild-index）
    return { ok: false, code: 5, message: `条目已写入但${idx.error}（候选保留：${candidateFile}）` };
  }
  fs.rmSync(candidateFile, { force: true });
  return { ok: true, code: 0, message: `已入库 entries/${slug}.md（索引 ${idx.rows} 条）`, slug };
}

function readCandidateFromPath(candidateFile) {
  const text = fs.readFileSync(candidateFile, 'utf8');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return null;
  return { fm: parseFlatFrontmatter(m[1]), body: m[2].trim() + '\n', text };
}

/** 丢弃候选（文件不存在返回 false）。 */
export function discardCandidate(repoRoot, id) {
  const file = path.join(candidatesDir(repoRoot), `${id}.md`);
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file, { force: true });
  return true;
}

/** 列候选（一行一候选的原始数据；CLI 负责排版）。 */
export function listCandidates(repoRoot) {
  const dir = candidatesDir(repoRoot);
  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
  } catch {
    return [];
  }
  return files.map((f) => {
    const cand = readCandidateFromPath(path.join(dir, f));
    const fm = cand?.fm ?? {};
    const anchors = parseInlineList(fm.anchors);
    return {
      id: f.slice(0, -3),
      type: fm.type ?? '—',
      evidence: String(fm.evidence ?? '').slice(0, 60),
      anchorCount: anchors.length,
    };
  });
}
