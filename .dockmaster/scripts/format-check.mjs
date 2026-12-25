#!/usr/bin/env node
// format-check.mjs — diff 级 C/C++ 格式门禁（clang-format，零第三方依赖）。
//
// 只检查「相对基准分支的改动 + 工作树未提交改动」里的 C/C++ 文件，避免存量代码全仓
// 重排产生巨型 diff。作为 workflow.json 的 lintCmd 或人工命令使用。
//
// 用法：
//   node .dockmaster/scripts/format-check.mjs              # 检查改动文件（默认）
//   node .dockmaster/scripts/format-check.mjs --fix        # 就地格式化改动文件
//   node .dockmaster/scripts/format-check.mjs --all        # 全仓已跟踪 C/C++ 文件（摸底）
//   node .dockmaster/scripts/format-check.mjs --base develop
//   node .dockmaster/scripts/format-check.mjs --files a.cpp,b.h
//
// 定位顺序：环境变量 CLANG_FORMAT → PATH（where/which）→ 常见 LLVM/VS 路径。
// 找不到 clang-format 或仓库根没有 .clang-format 时按 skipped 处理（退出 0，与
// buildCmd 缺省语义一致）；格式违规退出 1；工具/参数错误退出 2。
//
// 零第三方依赖（.dockmaster/ 工具链红线）；Windows 优先，跨平台兜底。

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadWorkflowConfig } from './workflow-config.mjs';

/** clang-format 能处理的扩展名（与项目 codeExts 取交集后生效）。 */
export const FORMAT_EXTS = new Set(['.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx', '.m', '.mm']);

/** 单批文件数：摊薄进程启动开销，又不触发 Windows 命令行长度上限。 */
export const CHUNK_SIZE = 20;

function splitList(v) {
  return String(v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 解析 CLI 参数（纯函数，便于单测）。 */
export function parseArgs(argv = []) {
  const out = { fix: false, all: false, base: null, files: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fix') out.fix = true;
    else if (a === '--all') out.all = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--base') out.base = argv[++i] ?? null;
    else if (a.startsWith('--base=')) out.base = a.slice('--base='.length);
    else if (a === '--files') out.files = splitList(argv[++i]);
    else if (a.startsWith('--files=')) out.files = splitList(a.slice('--files='.length));
    else return { ...out, error: `未知参数：${a}` };
  }
  return out;
}

/** 只保留 C/C++ 文件；配置了 codeExts 时再取交集（避免把 .py 等误送进来）。 */
export function filterFormatFiles(files, { codeExts } = {}) {
  const configured = Array.isArray(codeExts) && codeExts.length
    ? new Set(codeExts.map((e) => String(e).toLowerCase()))
    : null;
  const out = [];
  const seen = new Set();
  for (const f of files ?? []) {
    const rel = String(f ?? '').replace(/\\/g, '/').trim();
    if (!rel || seen.has(rel)) continue;
    const ext = path.extname(rel).toLowerCase();
    if (!FORMAT_EXTS.has(ext)) continue;
    if (configured && !configured.has(ext)) continue;
    seen.add(rel);
    out.push(rel);
  }
  return out;
}

function gitLines(repoRoot, args) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 30000,
    })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** 待检查文件：显式 --files 优先；--all 取已跟踪全集；默认取 diff + 未跟踪。 */
export function collectChangedFiles(repoRoot, { all = false, base = null, files = null } = {}) {
  if (Array.isArray(files) && files.length) return files;
  if (all) return gitLines(repoRoot, ['ls-files']);
  const out = new Set();
  for (const f of gitLines(repoRoot, ['diff', '--name-only', '--diff-filter=ACMR', 'HEAD'])) out.add(f);
  for (const f of gitLines(repoRoot, ['ls-files', '--others', '--exclude-standard'])) out.add(f);
  if (base && base !== 'HEAD' && gitLines(repoRoot, ['rev-parse', '--verify', '--quiet', base]).length) {
    for (const f of gitLines(repoRoot, ['diff', '--name-only', '--diff-filter=ACMR', `${base}...HEAD`])) out.add(f);
  }
  return [...out];
}

/** 定位 clang-format：环境变量 → PATH → 常见 LLVM/VS 安装路径。找不到返回 null。 */
export function findClangFormat(env = process.env, { execFn = execFileSync } = {}) {
  const candidates = [];
  if (env.CLANG_FORMAT) candidates.push(env.CLANG_FORMAT);
  const probe = process.platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFn(probe, ['clang-format'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    const first = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)[0];
    if (first) candidates.push(first);
  } catch {
    /* PATH 上没有 */
  }
  if (process.platform === 'win32') {
    const pf = env.ProgramFiles ?? 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    candidates.push(path.join(pf, 'LLVM', 'bin', 'clang-format.exe'));
    candidates.push(path.join(pf86, 'LLVM', 'bin', 'clang-format.exe'));
    try {
      const vsPath = execFn(
        path.join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe'),
        ['-latest', '-products', '*', '-property', 'installationPath'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 },
      )
        .trim()
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)[0];
      if (vsPath) candidates.push(path.join(vsPath, 'VC', 'Tools', 'Llvm', 'x64', 'bin', 'clang-format.exe'));
    } catch {
      /* 无 vswhere / 未装 Clang 工具集 */
    }
  } else {
    candidates.push('/usr/bin/clang-format', '/usr/local/bin/clang-format');
  }
  for (const c of candidates) {
    try {
      if (c && fs.statSync(c).isFile()) return c;
    } catch {
      /* 不存在 */
    }
  }
  return null;
}

/** clang-format 主版本号；解析失败返回 null。 */
export function clangFormatVersion(exe, { execFn = execFileSync } = {}) {
  try {
    const out = execFn(exe, ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    const m = /clang-format version (\d+)/.exec(out) ?? /(\d+)\.\d+/.exec(out);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function chunkArray(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** `clang-format --dry-run --Werror`；旧版本不支持时返回 { unsupported: true }。 */
function runDryRun(exe, files, repoRoot) {
  const r = spawnSync(exe, ['--dry-run', '--Werror', '--style=file', ...files], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120000,
  });
  if (r.error) return { ok: false, error: r.error.message };
  if (r.status === 0) return { ok: true };
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (/unknown (command line )?argument/i.test(out) && /dry-?run/i.test(out)) return { unsupported: true };
  return { ok: false, output: out };
}

/** 旧版回落：`--output-replacements-xml` 有 <replacement 即违规。 */
function runReplacementsProbe(exe, file, repoRoot) {
  const r = spawnSync(exe, ['--style=file', '--output-replacements-xml', file], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120000,
  });
  if (r.error) return { ok: false, error: r.error.message };
  if (r.status !== 0) return { ok: false, output: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  return { ok: !/<replacement\b/.test(r.stdout ?? '') };
}

function lineSummary(text, max = 6) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
    .slice(0, max)
    .map((l) => `      ${l}`)
    .join('\n');
}

function findRepoRoot(cwd = process.cwd()) {
  try {
    return (
      execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 10000,
      }).trim() || null
    );
  } catch {
    let dir = cwd;
    for (;;) {
      if (fs.existsSync(path.join(dir, '.git'))) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  }
}

/** 入口：返回退出码。 */
export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.error) {
    console.error(`✗ ${args.error}`);
    return 2;
  }
  if (args.help) {
    console.log('用法：node .dockmaster/scripts/format-check.mjs [--fix] [--all] [--base <ref>] [--files a.cpp,b.h]');
    return 0;
  }

  const repoRoot = findRepoRoot();
  if (!repoRoot) {
    console.error('✗ 不在 git 仓库内');
    return 2;
  }
  if (!fs.existsSync(path.join(repoRoot, '.clang-format'))) {
    console.warn('⚠ 仓库根没有 .clang-format：跳过格式检查');
    return 0;
  }
  const exe = findClangFormat();
  if (!exe) {
    console.warn('⚠ 未找到 clang-format：跳过格式检查（IDE/编辑器仍会读取 .clang-format）');
    return 0;
  }
  const version = clangFormatVersion(exe);
  if (version !== null && version < 15) {
    console.warn(`⚠ clang-format ${version} < 15：InsertBraces 等键不会生效（建议升级）`);
  }

  let cfg = {};
  try {
    cfg = loadWorkflowConfig(repoRoot);
  } catch {
    /* 配置坏不阻断格式检查 */
  }
  const base = args.base || cfg.baseBranch || 'develop';
  const files = filterFormatFiles(collectChangedFiles(repoRoot, { all: args.all, base, files: args.files }), {
    codeExts: cfg.layout?.codeExts,
  });
  const existing = files.filter((f) => {
    try {
      return fs.statSync(path.join(repoRoot, f)).isFile();
    } catch {
      return false;
    }
  });
  if (!existing.length) {
    console.log('✓ 没有需要检查的 C/C++ 改动文件');
    return 0;
  }

  if (args.fix) {
    const failure = [];
    for (const chunk of chunkArray(existing, CHUNK_SIZE)) {
      const r = spawnSync(exe, ['-i', '--style=file', ...chunk], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 120000,
      });
      if (r.error || r.status !== 0) failure.push(chunk.join(', '));
    }
    if (failure.length) {
      console.error(`✗ 格式化失败：${failure.join('；')}`);
      return 2;
    }
    console.log(`✓ 已格式化 ${existing.length} 个文件`);
    return 0;
  }

  const violations = [];
  const fallback = [];
  for (const chunk of chunkArray(existing, CHUNK_SIZE)) {
    const r = runDryRun(exe, chunk, repoRoot);
    if (r.ok) continue;
    if (r.unsupported) {
      fallback.push(...chunk);
      continue;
    }
    if (r.error) {
      console.error(`✗ clang-format 执行失败：${r.error}`);
      return 2;
    }
    // 失败时逐文件复跑，定位到具体文件
    for (const f of chunk) {
      const one = runDryRun(exe, [f], repoRoot);
      if (!one.ok && !one.unsupported) violations.push({ file: f, output: one.output });
    }
  }
  for (const f of fallback) {
    const r = runReplacementsProbe(exe, f, repoRoot);
    if (!r.ok) violations.push({ file: f, output: r.output });
  }

  if (!violations.length) {
    console.log(`✓ 格式检查通过（${existing.length} 个文件）`);
    return 0;
  }
  console.error(`✗ 格式检查失败：${violations.length} 个文件不符合 .clang-format`);
  for (const v of violations) {
    console.error(`  - ${v.file}`);
    const summary = lineSummary(v.output);
    if (summary) console.error(summary);
  }
  console.error('修复：node .dockmaster/scripts/format-check.mjs --fix');
  return 1;
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isMain) process.exit(main());
