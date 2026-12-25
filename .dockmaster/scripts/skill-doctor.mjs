#!/usr/bin/env node
// skill-doctor.mjs — 技能面静态校验（零依赖，秒级）。
//
// 为什么存在：宿主（DSH / Claude Code）对 SKILL.md 的 frontmatter 是**静默跳过**语义——
// YAML 解析失败、name 不合规、描述超长，模型侧只表现为「这条技能不存在」，没有任何报错。
// 实测事故：`description: 甲 Use when: 乙` 这种裸标量里的 ": " 会让 YAML 把后半截当映射，
// 整条 frontmatter 解析失败 → 技能在会话目录里彻底消失，而人眼看上去完全正常。
// 本脚本把那套宿主规则前移成门禁。
//
// 用法：
//   node .dockmaster/scripts/skill-doctor.mjs           # 人读输出，有 error 退 1
//   node .dockmaster/scripts/skill-doctor.mjs --json    # 机器读，便于 CI / 编排器
//
// 校验项（error = 宿主会跳过或引用失效；warn = 能跑但违背渐进披露预算）：
//   1. frontmatter 以 --- 起始、可解析、description 非裸标量含 ": "
//   2. name 为 kebab-case，且等于目录名 / 文件名
//   3. description ≤ 500 字符（宿主 catalog 上限；>480 先 warn 留余量）
//   4. 正文提到的 references/ templates/ assets/ scripts/ 路径必须真实存在
//   5. 正文行数 ≤160、字节 ≤8KB（超出 warn：命中一次就整篇进 tool history）
//   6. 技能目录在 engine-manifest.json 的 engine/project 清单中登记（未登记 error）
//   7. 同名技能不得重复（rank 高的会遮蔽 rank 低的，重复即歧义）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AGENTS_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(AGENTS_DIR, '..');
const MANIFEST = path.join(AGENTS_DIR, 'engine-manifest.json');

/** 技能根（相对仓库根）：项目面在前，便于同优先级口径统一。 */
const SKILL_ROOTS = ['.dockmaster/skills', '.dockmaster/project/skills'];

const CATALOG_DESC_MAX = 500;
const DESC_SOFT_MAX = 480;
const BODY_LINE_SOFT_MAX = 160;
const BODY_BYTE_SOFT_MAX = 8 * 1024;
const RESOURCE_DIRS = ['references/', 'templates/', 'assets/', 'scripts/'];
const ALLOWED_KEYS = new Set([
  'name',
  'description',
  'whenToUse',
  'metadata',
  'disable-model-invocation',
  'user-invocable',
  'version',
]);
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function readText(file) {
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
}

function listSkills() {
  const found = [];
  for (const relRoot of SKILL_ROOTS) {
    const root = path.join(REPO_ROOT, relRoot);
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const file = path.join(root, entry.name, 'SKILL.md');
        if (fs.existsSync(file)) found.push({ name: entry.name, root: relRoot, dir: path.dirname(file), file, kind: 'dir' });
        continue;
      }
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.md') && entry.name.toLowerCase() !== 'readme.md') {
        const file = path.join(root, entry.name);
        found.push({ name: entry.name.replace(/\.md$/i, ''), root: relRoot, dir: root, file, kind: 'flat' });
      }
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

/** 拆 frontmatter：返回顶层键的原始值（保留续行），以及正文起点（行号）。 */
function splitFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return { error: 'frontmatter 未以 --- 起始（宿主会当作无 frontmatter 跳过）' };
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end < 0) return { error: 'frontmatter 缺少结束的 ---' };

  const fields = new Map();
  const unknown = [];
  let current = null;
  for (let i = 1; i < end; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (/^\s/.test(line)) {
      if (current) current.raw += `\n${line}`;
      continue;
    }
    const m = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s?(.*)$/.exec(line);
    if (!m) return { error: `frontmatter 第 ${i + 1} 行无法解析：${line.slice(0, 60)}` };
    const key = m[1];
    if (!ALLOWED_KEYS.has(key)) unknown.push(key);
    current = { key, raw: m[2] };
    fields.set(key, current);
  }
  return { fields, unknown, bodyLines: lines.slice(end + 1), totalLines: lines.length };
}

/** 把字段原始值解析成字符串；裸标量含 ": " 直接判死（这是 YAML 抛错、宿主静默跳过的根因）。 */
function resolveScalar(key, field) {
  const lines = field.raw.split('\n');
  const first = lines[0].trim();
  const continuation = lines.slice(1).map((l) => l.trim());

  if (/^[>|][+-]?$/.test(first)) {
    const fold = first.startsWith('>');
    const body = continuation.filter((l) => l !== '');
    return { value: body.join(fold ? ' ' : '\n').trim() };
  }
  if (/^".*"$/.test(first)) return { value: first.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\') };
  if (/^'.*'$/.test(first)) return { value: first.slice(1, -1).replace(/''/g, "'") };

  const joined = [first, ...continuation].filter(Boolean).join(' ').trim();
  if (joined === '') return { value: '', error: `${key} 为空` };
  if (/:\s/.test(joined) || /:$/.test(joined)) {
    return {
      value: joined,
      error:
        `${key} 是裸标量且含 ": "（YAML 会把它当嵌套映射，整条 frontmatter 解析失败，宿主静默跳过该技能）` +
        `——改用 ">" 折叠块或加引号，中文冒号「：」不受影响`,
    };
  }
  return { value: joined };
}

function collectResourceRefs(body) {
  const refs = new Set();
  const patterns = [/\]\(([^)\s]+)\)/g, /`([^`\s]+)`/g];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(body)) !== null) {
      const p = m[1].split('#')[0].trim();
      if (!p) continue;
      if (RESOURCE_DIRS.some((d) => p.startsWith(d))) refs.add(p);
    }
  }
  return [...refs];
}

function manifestPaths() {
  const out = [];
  let doc;
  try {
    doc = JSON.parse(readText(MANIFEST));
  } catch {
    return out;
  }
  for (const plane of ['engine', 'project']) {
    const group = doc?.[plane];
    if (!group || typeof group !== 'object') continue;
    for (const list of Object.values(group)) {
      if (Array.isArray(list)) for (const rel of list) if (typeof rel === 'string') out.push(rel.replace(/\\/g, '/'));
    }
  }
  return out;
}

function isRegistered(relDir, entries) {
  const target = relDir.replace(/\\/g, '/').replace(/\/$/, '');
  return entries.some((e) => {
    const entry = e.replace(/\/$/, '');
    return target === entry || target.startsWith(`${entry}/`) || entry.startsWith(`${target}/`);
  });
}

/**
 * 校验一个技能目录。
 * @returns {{errors: object[], warnings: object[], info: object}}
 */
export function checkSkill(skill, context = {}) {
  const errors = [];
  const warnings = [];
  const err = (code, message) => errors.push({ skill: skill.name, code, message });
  const warn = (code, message) => warnings.push({ skill: skill.name, code, message });

  const text = readText(skill.file);
  const fm = splitFrontmatter(text);
  if (fm.error) {
    err('frontmatter', fm.error);
    return { errors, warnings, info: { name: skill.name, path: skill.file } };
  }

  for (const key of fm.unknown) warn('frontmatter.unknown-key', `未知字段 ${key}（宿主忽略；拼错会静默失效）`);

  const nameField = fm.fields.get('name');
  const descField = fm.fields.get('description');
  if (!nameField) err('frontmatter.name', '缺少 name');
  if (!descField) err('frontmatter.description', '缺少 description（宿主必需项）');

  let name = skill.name;
  if (nameField) {
    const r = resolveScalar('name', nameField);
    if (r.error) err('frontmatter.name', r.error);
    else {
      name = r.value.trim();
      if (!NAME_RE.test(name)) err('frontmatter.name', `name "${name}" 非 kebab-case（小写字母数字与连字符）`);
      if (name !== skill.name) err('frontmatter.name', `name "${name}" 与目录/文件名 "${skill.name}" 不一致`);
    }
  }

  let descLength = 0;
  if (descField) {
    const r = resolveScalar('description', descField);
    if (r.error) err('frontmatter.description', r.error);
    else {
      descLength = r.value.length;
      if (descLength > CATALOG_DESC_MAX) {
        err('description.length', `description ${descLength} 字符 > 宿主 catalog 上限 ${CATALOG_DESC_MAX}（尾部会被截断，防抢跑/边界条款可能丢失）`);
      } else if (descLength > DESC_SOFT_MAX) {
        warn('description.length', `description ${descLength} 字符，接近上限 ${CATALOG_DESC_MAX}，建议压到 ${DESC_SOFT_MAX} 以内`);
      }
      if (descLength < 20) warn('description.short', `description 只有 ${descLength} 字符，路由信息可能不足`);
    }
  }

  const body = fm.bodyLines.join('\n');
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  if (fm.totalLines > BODY_LINE_SOFT_MAX) warn('body.lines', `正文 ${fm.totalLines} 行 > 预算 ${BODY_LINE_SOFT_MAX}（命中即整篇进 tool history，建议下沉 references/）`);
  if (bodyBytes > BODY_BYTE_SOFT_MAX) warn('body.bytes', `正文 ${(bodyBytes / 1024).toFixed(1)}KB > 预算 ${BODY_BYTE_SOFT_MAX / 1024}KB`);

  for (const ref of collectResourceRefs(body)) {
    const abs = path.join(skill.dir, ref);
    if (!fs.existsSync(abs)) err('body.resource', `正文引用的资源不存在：${ref}`);
  }

  if (context.manifestEntries) {
    const relDir = path.relative(REPO_ROOT, skill.dir).split(path.sep).join('/');
    if (!isRegistered(relDir, context.manifestEntries)) {
      err('manifest.unregistered', `未在 engine-manifest.json 登记（engine/project 任一清单中补 "${relDir}/"）`);
    }
  }

  return {
    errors,
    warnings,
    info: { name, path: path.relative(REPO_ROOT, skill.file).split(path.sep).join('/'), descLength, bodyLines: fm.totalLines, bodyBytes },
  };
}

/** 校验全部技能。返回 {ok, errors, warnings, skills}。 */
export function checkSkills(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const skills = options.skills ?? listSkills();
  const entries = options.manifestEntries ?? manifestPaths();
  const errors = [];
  const warnings = [];
  const infos = [];

  for (const skill of skills) {
    const r = checkSkill(skill, { manifestEntries: entries });
    errors.push(...r.errors);
    warnings.push(...r.warnings);
    infos.push(r.info);
  }

  const seen = new Map();
  for (const info of infos) {
    const key = info.name;
    if (seen.has(key)) {
      errors.push({ skill: key, code: 'duplicate', message: `同名技能重复定义：${seen.get(key)} 与 ${info.path}` });
    } else {
      seen.set(key, info.path);
    }
  }

  return { ok: errors.length === 0, errors, warnings, skills: infos, repoRoot };
}

function main() {
  const json = process.argv.includes('--json');
  const skills = listSkills();
  const result = checkSkills({ skills });

  if (json) {
    process.stdout.write(
      `${JSON.stringify({ ok: result.ok, errors: result.errors, warnings: result.warnings, skills: result.skills }, null, 2)}\n`,
    );
    return result.ok ? 0 : 1;
  }

  const lines = [];
  lines.push(`[skill-doctor] ${skills.length} 个技能`);
  for (const info of result.skills) {
    const bad = result.errors.filter((e) => e.skill === info.name).length;
    const tag = bad ? 'FAIL' : 'ok  ';
    lines.push(
      `  ${tag} ${info.name.padEnd(28)} ${String(info.bodyLines).padStart(4)} 行 ${(info.bodyBytes / 1024).toFixed(1).padStart(5)}KB  desc ${info.descLength}`,
    );
  }
  for (const e of result.errors) lines.push(`  [error] ${e.skill}: ${e.message}`);
  for (const w of result.warnings) lines.push(`  [warn ] ${w.skill}: ${w.message}`);
  lines.push(`[skill-doctor] RESULT: ${result.ok ? 'GREEN' : 'RED'} (${result.errors.length} error, ${result.warnings.length} warn)`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
