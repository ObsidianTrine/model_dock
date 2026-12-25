// cpp-syntax.mjs — C++ 语法门禁（cpp_syntax，2026-12-07 质量专项 P0-1）。
// 背景：核心 C++/Qt 产品此前无任何机器验证门禁——testCmd 只覆盖 Python，
// worker 对 C++ 改动只能静态自查，"修改→验证→修复"收敛循环在主战场不存在。本模块补上
// 最轻一档机器验证：语法检查（不求全量构建——worktree 无 VS 环境，reviewNotes 既有约定）。
//
// 设计：
//   - MSVC：vswhere 定位 installationPath → vcvars64.bat && cl /nologo /Zs /utf-8 ...
//     （/Zs 仅语法检查，不产 obj，秒级/文件；无链接无 PDB，不会碰 worktree 产物）；
//   - 回落 clang/clang++ -fsyntax-only -std=c++17（PATH 探测）；
//   - 都没有 → skipped（缺编译器不阻塞派发——验收标准须含人工编译验证项，契约不变）；
//   - 错误分级：C1083（找不到包括文件）= 环境缺件，降级 warning 不判 fail——语法门禁
//     不被 Qt/SDK 头缺件误伤；其余 error* = fatal 判 fail 进调试子循环；
//   - include 目录：改动 .cpp/.h 所在目录 + cfg.gates.cppSyntax.extraIncludes；cl 对
//     #include "..." 自动先搜包含文件同目录，兄弟头天然生效；
//   - 上限：改动 C++ 文件 > maxChangedFiles（缺省 20）→ skipped 建议拆卡（防语法门禁
//     退化成全量构建）。
// 零第三方依赖（.dockmaster/ 工具链红线）；Windows 专用仓（win32 主路径），clang 回落跨平台。

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { GateError } from './gates.mjs';

export const CPP_EXTS = ['.cpp', '.cc', '.cxx'];
export const CPP_HEADER_EXTS = ['.h', '.hpp'];
export const DEFAULT_MAX_CHANGED_FILES = 20;
/** 单批 cl 调用的文件数上限（摊薄 vcvars 开销 vs 输出可控）。 */
export const CL_CHUNK_SIZE = 10;
/** 默认每批超时（ms）：语法检查秒级/文件，10 文件 × 60s 富余。 */
export const CPP_CHUNK_TIMEOUT_MS = 10 * 60_000;

const VSWHERE = path.join(
  process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
  'Microsoft Visual Studio',
  'Installer',
  'vswhere.exe',
);

/**
 * 编译器探测（分层降级）：
 *   1. vswhere（要求 VC.Tools.x86.x64 工作负载）→ vcvars64.bat 存在即用 MSVC；
 *   2. PATH 上 clang++ / clang → 用 clang；
 *   3. 都没有 → null（调用方 skipped）。
 * execFn 注入（测试替身）；探测自身失败一律静默降级，绝不抛错阻断门禁。
 */
export function detectCppCompiler({ execFn = execFileSync } = {}) {
  try {
    const out = execFn(
      VSWHERE,
      ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000 },
    ).trim();
    const vsPath = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0];
    if (vsPath) {
      const vcvars = path.join(vsPath, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
      if (fs.existsSync(vcvars)) return { kind: 'msvc', vcvars };
    }
  } catch { /* vswhere 不存在/超时 → 落 clang 探测 */ }
  if (process.platform === 'win32') {
    for (const exe of ['clang++', 'clang']) {
      try {
        execFn('where', [exe], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 });
        return { kind: 'clang', exe };
      } catch { /* where 找不到 → 下一个 */ }
    }
  } else {
    for (const exe of ['clang++', 'clang']) {
      try {
        execFn('which', [exe], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 });
        return { kind: 'clang', exe };
      } catch { /* which 找不到 → 下一个 */ }
    }
  }
  return null;
}

/**
 * 诊断分级（纯函数）：C1083（找不到包括文件，含 clang 的 'file not found' 头错误）= 环境
 * 缺件降级 warning；其余 error = fatal。cl 错误行形如 `f.cpp(12): error C2065:`；clang
 * 形如 `f.cpp:12:5: error:`。含 'warning' 的行不算错误。返回 { fatal, includeOnly, fatalSample }。
 */
export function classifyCppDiagnostics(output) {
  const lines = String(output ?? '').split(/\r?\n/);
  let fatal = 0;
  let includeOnly = 0;
  const fatalSample = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || /warning/i.test(line)) continue;
    const isClErr = /:\s*(fatal\s+)?error\s+[A-Z]\d+/.test(line);
    const isClangErr = /:\d+:\d+:\s*error:/.test(line);
    if (!isClErr && !isClangErr) continue;
    if (/C1083|fatal error LNK/i.test(line) && /C1083/.test(line)) { includeOnly += 1; continue; }
    fatal += 1;
    if (fatalSample.length < 10) fatalSample.push(line.slice(0, 200));
  }
  return { fatal, includeOnly, fatalSample };
}

/** 改动文件 → C++ 语法门禁对象清单（纯函数）。overLimit = 超上限（调用方 skipped）。 */
export function pickCppFiles(changed, { maxFiles = DEFAULT_MAX_CHANGED_FILES } = {}) {
  const files = (changed ?? []).filter((f) => CPP_EXTS.includes(path.extname(f).toLowerCase()));
  return { files, overLimit: files.length > maxFiles };
}

/** include 目录集合：改动源文件目录 ∪ 改动头文件目录 ∪ 配置 extraIncludes。 */
export function collectIncludeDirs(changed, extraIncludes = []) {
  const dirs = new Set();
  for (const f of changed ?? []) {
    const ext = path.extname(f).toLowerCase();
    if (CPP_EXTS.includes(ext) || CPP_HEADER_EXTS.includes(ext)) dirs.add(path.dirname(f));
  }
  for (const i of extraIncludes ?? []) dirs.add(String(i));
  return [...dirs];
}

/** 拼单条 cl/clang 命令（纯函数）。路径与 define 都加引号防空格。 */
export function buildChunkCommand({ compiler, vcvars, files, incDirs, defines, std }) {
  const q = (s) => `"${s}"`;
  if (compiler === 'msvc') {
    const inc = incDirs.map((d) => `/I${q(d)}`).join(' ');
    const def = (defines ?? []).map((d) => `/D${q(d)}`).join(' ');
    return `call ${q(vcvars)} && cl /nologo /Zs /utf-8 ${inc} ${def} ${files.map(q).join(' ')}`.replace(/\s+/g, ' ').trim();
  }
  const inc = incDirs.map((d) => `-I ${q(d)}`).join(' ');
  const def = (defines ?? []).map((d) => `-D${q(d)}`).join(' ');
  return `clang++ ${std ?? '-std=c++17'} -fsyntax-only ${inc} ${def} ${files.map(q).join(' ')}`.replace(/\s+/g, ' ').trim();
}

/**
 * 跑 C++ 语法门禁（async，与 runCmd 同形返回风格）：
 *   { ok:true, skipped:true, reason }                    —— 无改动/超限/无编译器
 *   { ok:true, checkedFiles, includeOnly, compiler }      —— 语法全绿（includeOnly = 降级警告数）
 *   throw GateError('cpp_syntax', ...)                    —— fatal 语法错误（进调试子循环）
 * runCmdFn 注入（gates.mjs runCmd；测试用假替身）。
 */
export async function runCppSyntaxGate({ worktree, changed, cppCfg = {}, runCmdFn, timeoutMs = CPP_CHUNK_TIMEOUT_MS } = {}) {
  const maxFiles = Number.isFinite(cppCfg.maxChangedFiles) && cppCfg.maxChangedFiles > 0 ? cppCfg.maxChangedFiles : DEFAULT_MAX_CHANGED_FILES;
  const { files, overLimit } = pickCppFiles(changed, { maxFiles });
  if (!files.length) return { ok: true, skipped: true, reason: 'no_cpp_changes' };
  if (overLimit) return { ok: true, skipped: true, reason: `too_many_files(>${maxFiles})——建议拆卡后分别验证` };
  const compiler = detectCppCompiler();
  if (!compiler) return { ok: true, skipped: true, reason: 'no_compiler——验收标准须含人工编译验证项' };

  const incDirs = collectIncludeDirs(changed, cppCfg.extraIncludes);
  const defines = Array.isArray(cppCfg.defines) ? cppCfg.defines : [];
  const abs = (f) => (path.isAbsolute(f) ? f : path.join(worktree, f));
  const absInc = incDirs.map((d) => (path.isAbsolute(d) ? d : path.join(worktree, d)));

  let allOutput = '';
  let checked = 0;
  let includeOnlyTotal = 0;
  for (let i = 0; i < files.length; i += CL_CHUNK_SIZE) {
    const chunk = files.slice(i, i + CL_CHUNK_SIZE).map(abs);
    const cmd = buildChunkCommand({
      compiler: compiler.kind,
      vcvars: compiler.vcvars,
      files: chunk,
      incDirs: absInc,
      defines,
      std: cppCfg.std,
    });
    const r = await runCmdFn(cmd, worktree, timeoutMs);
    allOutput += `${r.output ?? ''}\n`;
    if (r.timedOut) {
      throw new GateError('cpp_syntax', `语法检查超时（${Math.round(timeoutMs / 60000)}min）——环境卡死或文件异常`, allOutput.slice(-8000));
    }
    checked += chunk.length;
    const cls = classifyCppDiagnostics(r.output ?? '');
    includeOnlyTotal += cls.includeOnly;
    if (cls.fatal > 0) {
      const tail = allOutput.split(/\r?\n/).filter((l) => l.trim()).slice(-80).join('\n');
      throw new GateError(
        'cpp_syntax',
        `${cls.fatal} 个语法错误（另 ${includeOnlyTotal} 个 C1083 头文件缺失已降级 warning；环境缺件不判 fail）`,
        tail,
      );
    }
  }
  return { ok: true, checkedFiles: checked, includeOnly: includeOnlyTotal, compiler: compiler.kind };
}
