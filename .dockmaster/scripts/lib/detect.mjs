// detect.mjs — 项目形态探测（init 的只读输入层）。
// 目标：拷贝 .dockmaster/ 后不靠人问答也能知道「这是什么样的项目」。探测结果只用于
// 生成建议/补缺失键，永远不覆盖已有 workflow.json。
//
// 零第三方依赖；纯 Node 标准库，跨三平台。

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** 读 .dockmaster/profiles/*.json 与 .dockmaster/project/profiles/*.json；项目画像按 id 覆盖引擎画像。 */
export function loadProfileDefs(repoRoot) {
  const dirs = [path.join(repoRoot, '.dockmaster', 'profiles'), path.join(repoRoot, '.dockmaster', 'project', 'profiles')];
  /** @type {Map<string, any>} */
  const map = new Map();
  for (const dir of dirs) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
    } catch {
      continue;
    }
    for (const name of entries) {
      try {
        const def = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8').replace(/^﻿/, ''));
        if (def && typeof def.id === 'string' && def.id.trim()) map.set(def.id.trim(), { ...def, _file: path.join(dir, name) });
      } catch {
        /* 单条画像损坏：跳过，doctor 会另行报告 */
      }
    }
  }
  return map;
}

/** 根目录 glob（只支持无斜杠的 * / ? 通配；够用于 *.pro / *.sln 这类标记）。 */
function globRoot(repoRoot, pattern) {
  if (pattern.includes('/')) return fs.existsSync(path.join(repoRoot, pattern));
  let names;
  try {
    names = fs.readdirSync(repoRoot);
  } catch {
    return false;
  }
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
  return names.some((n) => re.test(n));
}

/** 单个画像是否命中：all 全在 + any 任一在 + anyGlobs 任一命中 + none 全不在。 */
export function matchProfile(repoRoot, def) {
  const det = def?.detect;
  if (!det || typeof det !== 'object') return false;
  const exists = (rel) => fs.existsSync(path.join(repoRoot, rel));
  const all = Array.isArray(det.all) ? det.all : [];
  const any = Array.isArray(det.any) ? det.any : [];
  const anyGlobs = Array.isArray(det.anyGlobs) ? det.anyGlobs : [];
  const none = Array.isArray(det.none) ? det.none : [];
  if (all.some((m) => !exists(m))) return false;
  if (none.some((m) => exists(m))) return false;
  if (any.length === 0 && anyGlobs.length === 0) return false;
  return any.some((m) => exists(m)) || anyGlobs.some((m) => globRoot(repoRoot, m));
}

/** 探测命中的画像 id（按 profiles 读取顺序；项目画像已覆盖同名引擎画像）。 */
export function detectProfiles(repoRoot, defs = loadProfileDefs(repoRoot)) {
  const hits = [];
  for (const [id, def] of defs) {
    if (matchProfile(repoRoot, def)) hits.push(id);
  }
  return hits;
}

/** 仓库环境探测：包管理器 / package.json / 分支 / CI / 已知问题账本 / lint 工具。 */
export function detectRepo(repoRoot) {
  const out = {
    pm: null,
    pkgName: null,
    testScript: null,
    buildScript: null,
    branch: null,
    hasGithubWorkflows: false,
    ciWorkflow: null,
    knownIssuesDoc: null,
    lintCmd: null,
    typecheckCmd: null,
  };

  for (const [pm, lock] of [
    ['npm', 'package-lock.json'],
    ['pnpm', 'pnpm-lock.yaml'],
    ['yarn', 'yarn.lock'],
    ['bun', 'bun.lockb'],
  ]) {
    if (fs.existsSync(path.join(repoRoot, lock))) {
      out.pm = pm;
      break;
    }
  }

  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8').replace(/^﻿/, ''));
    if (typeof pkg.name === 'string' && pkg.name.trim()) out.pkgName = pkg.name.trim();
    if (pkg.scripts && typeof pkg.scripts.test === 'string' && pkg.scripts.test.trim() && !/no test specified/i.test(pkg.scripts.test)) {
      out.testScript = pkg.scripts.test.trim();
    }
    if (pkg.scripts && typeof pkg.scripts.build === 'string' && pkg.scripts.build.trim()) out.buildScript = pkg.scripts.build.trim();
  } catch {
    /* 非 Node 项目：走画像/问答缺省 */
  }

  try {
    out.branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    /* 无 git：缺省 develop */
  }

  const wfDir = path.join(repoRoot, '.github', 'workflows');
  try {
    const files = fs.readdirSync(wfDir).filter((n) => /\.ya?ml$/i.test(n));
    out.hasGithubWorkflows = files.length > 0;
    // 优先选 test/ci/build 语义的工作流名
    const preferred = files.find((n) => /^(test|ci|build|pr)\.ya?ml$/i.test(n));
    out.ciWorkflow = preferred ? preferred.replace(/\.ya?ml$/i, '') : files[0]?.replace(/\.ya?ml$/i, '') ?? null;
  } catch {
    /* 无 CI：保持关闭 */
  }

  for (const rel of ['docs/ops/known-issues.md', 'docs/known-issues.md', 'KNOWN_ISSUES.md']) {
    if (fs.existsSync(path.join(repoRoot, rel))) {
      out.knownIssuesDoc = rel;
      break;
    }
  }

  // lint/typecheck：只在检测到配置时建议，不臆造命令
  const read = (rel) => {
    try {
      return fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    } catch {
      return '';
    }
  };
  const pyproject = read('pyproject.toml');
  if (fs.existsSync(path.join(repoRoot, 'ruff.toml')) || fs.existsSync(path.join(repoRoot, '.ruff.toml')) || /\[tool\.ruff/.test(pyproject)) {
    out.lintCmd = 'ruff check .';
  }
  if (
    fs.existsSync(path.join(repoRoot, 'mypy.ini')) ||
    fs.existsSync(path.join(repoRoot, '.mypy.ini')) ||
    /\[mypy\]/.test(read('setup.cfg')) ||
    /\[tool\.mypy/.test(pyproject)
  ) {
    out.typecheckCmd = 'mypy .';
  }

  return out;
}

/** 给 doctor/初始化用的摘要对象。 */
export function detectSummary(repoRoot) {
  const defs = loadProfileDefs(repoRoot);
  const ids = detectProfiles(repoRoot, defs);
  return { profiles: ids.map((id) => ({ id, title: defs.get(id)?.title ?? id })), repo: detectRepo(repoRoot) };
}
