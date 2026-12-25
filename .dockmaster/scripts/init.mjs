#!/usr/bin/env node
// init.mjs — 把 .dockmaster/ 工具链落地到项目的一键初始化 / 自检 / 升级入口。
//
// 子命令（默认 init）：
//   node .dockmaster/scripts/init.mjs [init] [--defaults] [--force] [--dry-run]
//       幂等初始化：探测技术栈 → 生成或**增量补齐** workflow.json → 注册宿主 hook →
//       补 AGENTS.md / .gitignore / 引擎锁。已存在的 workflow.json 默认原样保留，
//       只补缺失的可移植键；--force 才按问答重建（覆盖前写 .bak）。
//       检测到外来配置（projectName ≠ 目录名，即整目录拷来的母仓配置）时提示改用 new。
//   node .dockmaster/scripts/init.mjs new [--defaults] [--dry-run]
//       **新项目接入**（把整个 .dockmaster/ 拷进项目后的唯一入口）：项目面重置为骨架
//       （templates/project-skeleton → project/）→ 清空运行期（state/ + worktrees/）→
//       按问答/探测链重建 workflow.json → 宿主 hook 注册 + 技能投影。交互模式先确认。
//   node .dockmaster/scripts/init.mjs migrate [--dry-run]
//       配置增量迁移：补 onboardingDocs/productPaths/securityScan/ci/knownIssuesDoc/
//       engineGuard 等缺失键，不覆盖任何既有值。1.0.0 起没有旧布局迁移——只认
//       layout v4（.dockmaster/state/ + .dockmaster/project/）。
//   node .dockmaster/scripts/init.mjs profile [--json]
//       只探测不写盘：命中的技术栈画像 + 建议配置。
//   node .dockmaster/scripts/init.mjs doctor [--json]
//       自检：配置 schema/未知键、layout 目录、baseBranch、host 漂移、portability-lint、
//       引擎锁漂移、.gitignore、AGENTS.md。有 error 退出 1（可接 CI）。
//   node .dockmaster/scripts/init.mjs refresh-lock [--dry-run]
//       只重签引擎锁（.dockmaster/engine.lock.json），不碰任何其它文件。引擎面（hooks/ 与
//       scripts/policy.mjs 等红线本体）被**有意**改动并经人工确认后，用它把新指纹落盘；
//       日常开发期临时放行用环境变量 AGENTS_ALLOW_LOCK_DRIFT=1（doctor 把漂移降级为 warn）。
//   node .dockmaster/scripts/init.mjs upgrade --from <引擎源根或 .dockmaster 目录> [--dry-run]
//       用引擎源的引擎面覆盖本仓引擎面；项目面（workflow.json、project/ 等）永不删除。
//
// 其它开关：
//   --hooks-only       只补宿主 hook 注册，不碰 workflow.json / AGENTS.md
//   --skip-agents-md   不生成 AGENTS.md 骨架
//   --skip-templates   不落盘画像声明的格式/配置模板（.dockmaster/templates → 项目根）
//   字段覆盖：--project-name --base-branch --test-cmd --setup-cmd --build-cmd
//             --package-manager --protected-ports --core-paths --release-paths
//             --review-notes --ui-check-cmd --gateway-log-dir --env-prefix
//             （列表类用逗号分隔；单值 flag 优先于问答）
//
// 只影响项目级配置（.dockmaster/、.claude/、.zcode/），不写任何用户级/全局文件。
// 零第三方依赖（.dockmaster/ 工具链红线）；纯 Node 标准库，跨三平台。

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { HOSTS, loadDescriptor, syncTarget, syncProjectSkills } from './host-sync.mjs';
import { loadProfileDefs, detectProfiles, detectRepo } from './lib/detect.mjs';
import { ensureDevelopBranch, INTEGRATION_BRANCH } from './lib/branches.mjs';
import { mergeProfiles, suggestConfig } from './lib/profiles.mjs';
import { atomicWriteText, backupFile, buildAgentsMd, ensureGitignore, gitignoreMissing, ensureTemplateFile } from './lib/scaffold.mjs';
import { computeEngineLock, writeLock, verifyLock, readLock } from './lib/lock.mjs';
import { KNOWN_TOP_LEVEL_KEYS } from './workflow-config.mjs';
import { checkAgainstBaseline } from './portability-lint.mjs';
import { loadLayout, resetLayoutCache, stateRoot, projectPath } from './orchestrator/paths.mjs';

function die(msg, code = 1) {
  console.error(`✗ ${msg}`);
  process.exit(code);
}

function findRepoRoot() {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (top) return path.resolve(top);
  } catch {
    /* 非 git 仓库：从脚本位置向上找 */
  }
  // 非 git：脚本位于 <repo>/.dockmaster/scripts/，向上两级即仓库根。
  // 不要继续向上找 .git，否则无 git 的环境会一路走到盘符根（D:\）导致找不到 .dockmaster。
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/** git 输出（失败/非 git 仓库返回空串，调用方按空处理）。 */
function gitOut(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function parseArgs(argv) {
  const flags = new Map();
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }
  return { flags, positional };
}

function readJson(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** 项目环境探测 + 画像合并 + 建议配置（只读）。 */
function analyze(repoRoot) {
  const defs = loadProfileDefs(repoRoot);
  const ids = detectProfiles(repoRoot, defs);
  const repo = detectRepo(repoRoot);
  const merged = mergeProfiles(defs, ids);
  const suggested = suggestConfig(merged, repo);
  return { defs, ids, repo, merged, suggested };
}

/** 画像声明的格式模板落盘（.dockmaster/templates → 项目根）：只补缺、不覆盖。 */
function ensureFormatTemplates(repoRoot, { dryRun = false } = {}) {
  let merged;
  try {
    merged = analyze(repoRoot).merged;
  } catch {
    return [];
  }
  const entries = Array.isArray(merged.format) ? merged.format : [];
  const done = [];
  for (const entry of entries) {
    const r = ensureTemplateFile(repoRoot, entry, { dryRun });
    const relTo = path.relative(repoRoot, r.to).replace(/\\/g, '/');
    if (r.status === 'created') {
      console.log(`${dryRun ? '· [dry-run] 将落盘' : '✓ 已落盘'}格式模板：${relTo}（来自 .dockmaster/templates/${entry.template}）`);
    } else if (r.status === 'kept') {
      console.log(`· 格式模板已存在，保持不动：${relTo}`);
    } else if (r.status === 'missing') {
      console.warn(`⚠ 格式模板缺失，跳过：.dockmaster/templates/${entry.template}`);
    } else {
      console.warn(`⚠ 格式模板声明非法（to 必须是项目内相对路径），跳过：${JSON.stringify(entry)}`);
    }
    done.push(r);
  }
  return done;
}

/** 宿主 hook 注册：真源 .dockmaster/hosts/*.json，合并式写入；附带引擎技能投影。 */
function registerHooks(repoRoot) {
  const done = [];
  for (const [host, descriptorName] of Object.entries(HOSTS)) {
    if (!fs.existsSync(path.join(repoRoot, '.dockmaster', 'hosts', descriptorName))) continue; // 旧项目可能缺新宿主描述
    if (host !== 'claude' && !fs.existsSync(path.join(repoRoot, host === 'zcode' ? '.zcode' : `.${host}`))) continue;
    const descriptor = loadDescriptor(repoRoot, descriptorName);
    const r = syncTarget({ repoRoot, descriptor, mode: 'write' });
    console.log(`✓ 项目级 hook 已注册: ${r.target}${r.changed ? '' : '（已是最新）'}`);
    done.push(host);
  }
  for (const line of syncProjectSkills(repoRoot).lines) console.log(line);
  return done;
}

/**
 * 外来配置检测：projectName ≠ 目录名 = 多半是整目录拷贝带来的母仓/别的宿主配置。
 * init 不动它（幂等红线），只指路 new。
 */
function warnForeignConfig(repoRoot, wfPath) {
  let name = '';
  try {
    name = String(readJson(wfPath).projectName ?? '').trim();
  } catch {
    return; // 配置损坏由 doctor 报
  }
  const dirName = path.basename(repoRoot);
  if (name && name.toLowerCase() !== dirName.toLowerCase()) {
    console.warn(`⚠ workflow.json 的 projectName "${name}" ≠ 目录名 "${dirName}"——像整目录拷贝带来的外来配置（母仓的测试命令/分支红线会随它进来）。`);
    console.warn('  按新项目重建项目面：node .dockmaster/scripts/init.mjs new（--dry-run 可预览，不落盘）');
  }
}

/** 清目录内容（保留目录本身）；返回清理条数。 */
function cleanDirContents(dir, dryRun) {
  if (!fs.existsSync(dir)) return 0;
  let n = 0;
  for (const name of fs.readdirSync(dir)) {
    n += 1;
    if (!dryRun) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
  return n;
}

/**
 * new — 新项目接入：把整个 .dockmaster/ 拷进项目后的一条命令闭环。
 * 四步：项目面重置为骨架 → 清运行期 → 重建 workflow.json（复用 init --force 的探测链/问答）
 * → 宿主注册 + 技能投影（registerHooks 内）。项目面被替换的内容以 git 历史为备份，不另写 .bak。
 */
async function cmdNew(repoRoot, flags) {
  const dryRun = flags.get('dry-run') === true;
  const defaults = flags.get('defaults') === true;
  // 母仓保护放最前（比骨架检查还早）：new 用于宿主项目接入，在母仓里跑会打穿自举
  // 项目面（除非显式 --force）。目录名是最便宜的绊线，任何 checkout 都先过这一关。
  if (path.basename(repoRoot).toLowerCase() === 'dockmaster' && !flags.get('force')) {
    die('这是引擎母仓（目录名 Dockmaster）。new 用于宿主项目接入；确要在母仓重置项目面请加 --force。');
  }
  const skeleton = path.join(repoRoot, '.dockmaster', 'templates', 'project-skeleton');
  if (!fs.existsSync(path.join(skeleton, 'gate', 'test-gate.mjs'))) {
    die(`项目骨架缺失：${skeleton}（引擎发行面应自带 templates/project-skeleton/）`);
  }
  if (!defaults && !dryRun && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      console.log('new 将执行：① project/ 重置为骨架（替换现有内容）② 清空 state/ + worktrees/ ③ 重建 workflow.json ④ 宿主注册 + 技能投影');
      const ans = (await rl.question('继续? [y/N]: ')).trim().toLowerCase();
      if (ans !== 'y' && ans !== 'yes') {
        console.log('· 已取消（未做任何改动）');
        return;
      }
    } finally {
      rl.close();
    }
  }

  console.log('── 1/4 项目面重置（templates/project-skeleton → project/）──');
  const projectDir = projectPath(repoRoot);
  if (!dryRun) fs.rmSync(projectDir, { recursive: true, force: true });
  const copied = [];
  copyRecursive(skeleton, projectDir, dryRun, copied, repoRoot);
  console.log(`${dryRun ? '· [dry-run] 将重置' : '✓ 已重置'}项目面：${copied.length} 个骨架文件${dryRun ? '' : '（原内容移除，可从 git 历史找回）'}`);

  console.log('── 2/4 清空运行期（state/ + worktrees/）──');
  const layout = loadLayout(repoRoot);
  const nState = cleanDirContents(path.join(repoRoot, layout.state), dryRun);
  const nWt = cleanDirContents(path.join(repoRoot, layout.worktrees), dryRun);
  console.log(`${dryRun ? '· [dry-run] 将清理' : '✓ 已清理'} state/ ${nState} 项、worktrees/ ${nWt} 项（母仓的队列/日志/worktree 残留不再被误认）`);

  console.log('── 3/4 重建 workflow.json（探测链 + 问答）──');
  const newFlags = new Map(flags);
  newFlags.set('force', true);
  await cmdInit(repoRoot, newFlags);

  console.log('── 4/4 收尾 ──');
  // 引擎锁已在上一步 cmdInit 里落位（只补缺、不重签，见 ensureEngineLock）
  console.log('');
  console.log('✓ 新项目接入完成。下一步：');
  console.log('  node .dockmaster/scripts/init.mjs doctor    # 自检（按提示补 testCmd / protectedPorts）');
  console.log('  project/goals.md 是你的目标罗盘——把骨架占位换成项目真实目标。');
}

function ensureAgentsMd(repoRoot, ctx, { dryRun = false } = {}) {
  const agentsPath = path.join(repoRoot, 'AGENTS.md');
  if (fs.existsSync(agentsPath)) {
    console.log('✓ AGENTS.md 已存在，保持不动');
    return false;
  }
  if (!dryRun) atomicWriteText(agentsPath, buildAgentsMd(ctx));
  console.log(`${dryRun ? '· [dry-run] 将生成' : '✓'} AGENTS.md 骨架${dryRun ? '' : '（按项目实际填充）'}`);
  return true;
}

function syncHostsOrReport(repoRoot, dryRun) {
  if (!dryRun) return registerHooks(repoRoot);
  console.log('· [dry-run] 将同步项目级宿主 hook 注册（.dockmaster/hosts/*.json）');
  return [];
}

/** 从项目名/端口派生 engineGuard（只用于新建或缺失时补齐，不覆盖既有）。
 *  通用词（app/test/core…）不自动进 banned：它们会命中大量引擎通用文案。 */
const GENERIC_PROJECT_NAMES = new Set(['app', 'test', 'tests', 'core', 'main', 'api', 'web', 'cli', 'docs', 'src', 'lib', 'tool', 'tools', 'demo', 'project', 'service', 'server', 'client']);
function deriveEngineGuard(cfg) {
  const literals = [];
  const name = typeof cfg.projectName === 'string' ? cfg.projectName.trim() : '';
  if (name.length >= 3 && !GENERIC_PROJECT_NAMES.has(name.toLowerCase())) literals.push(name);
  for (const p of Array.isArray(cfg.protectedPorts) ? cfg.protectedPorts : []) {
    const s = String(p).trim();
    if (s) literals.push(s);
  }
  return {
    bannedLiterals: [...new Set(literals)],
    // 历史兼容项是项目数据：需要时由项目自己在 workflow.json 的 engineGuard.allowlist 登记。
    allowlist: [],
  };
}

/** 增量迁移：只补缺失的可移植键，不覆盖任何既有值。 */
function migrateConfig(repoRoot, { dryRun = false } = {}) {
  const wfPath = path.join(repoRoot, '.dockmaster', 'workflow.json');
  if (!fs.existsSync(wfPath)) return { ok: false, reason: 'workflow.json 不存在（先跑 init）', added: [] };
  let cfg;
  try {
    cfg = readJson(wfPath);
  } catch (e) {
    return { ok: false, reason: `workflow.json 解析失败：${e.message}`, added: [] };
  }
  if (!isPlainObject(cfg)) return { ok: false, reason: 'workflow.json 顶层不是对象', added: [] };

  const { suggested } = analyze(repoRoot);
  const added = [];
  const add = (key, value) => {
    if (hasOwn(cfg, key)) return;
    cfg[key] = value;
    added.push(key);
  };

  if (suggested.layout && Object.values(suggested.layout).some((v) => Array.isArray(v) && v.length)) add('layout', suggested.layout);
  add('onboardingDocs', ['AGENTS.md']);
  if (Array.isArray(suggested.productPaths) && suggested.productPaths.length) add('productPaths', suggested.productPaths);
  if (suggested.securityScan) add('securityScan', suggested.securityScan);
  if (suggested.ci) add('ci', suggested.ci);
  if (suggested.knownIssuesDoc) add('knownIssuesDoc', suggested.knownIssuesDoc);

  const guard = isPlainObject(cfg.engineGuard) ? cfg.engineGuard : null;
  if (!guard) {
    cfg.engineGuard = deriveEngineGuard(cfg);
    added.push('engineGuard');
  } else {
    if (!Array.isArray(guard.bannedLiterals)) {
      guard.bannedLiterals = deriveEngineGuard(cfg).bannedLiterals;
      added.push('engineGuard.bannedLiterals');
    }
    if (!Array.isArray(guard.allowlist)) {
      guard.allowlist = deriveEngineGuard(cfg).allowlist;
      added.push('engineGuard.allowlist');
    }
  }

  if (!added.length) return { ok: true, added: [] };
  const bak = dryRun ? null : backupFile(wfPath);
  if (!dryRun) atomicWriteText(wfPath, `${JSON.stringify(cfg, null, 2)}\n`);
  return { ok: true, added, backup: bak, dryRun };
}

function writeEngineLock(repoRoot, { dryRun = false } = {}) {
  const manifestPath = path.join(repoRoot, '.dockmaster', 'engine-manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  let manifest;
  try {
    manifest = readJson(manifestPath);
  } catch {
    return null;
  }
  const lock = computeEngineLock(repoRoot, manifest);
  if (!dryRun) writeLock(repoRoot, lock);
  return lock;
}

/**
 * init / new 路径的引擎锁落位（2026-12-19 审查收口）：只在锁文件缺失时生成（首次落位，没有
 * 基线可被洗白）；锁已在时只校验、不重签——重签是「人工确认引擎面改动」的动作，只属于显式的
 * refresh-lock（见 cmdRefreshLock 的注释：刻意不做成 init 的副作用）。此前这三条路径都顺手
 * writeEngineLock，任何一次 init 都会把引擎面漂移洗成新基线，doctor 的漂移判红形同虚设。
 * 返回 { status: 'none' | 'written' | 'ok' | 'drift', lock?, detail? }。
 */
function ensureEngineLock(repoRoot, { dryRun = false } = {}) {
  const manifestPath = path.join(repoRoot, '.dockmaster', 'engine-manifest.json');
  if (!fs.existsSync(manifestPath)) return { status: 'none' };
  let manifest;
  try {
    manifest = readJson(manifestPath);
  } catch {
    return { status: 'none' };
  }
  if (readLock(repoRoot)) {
    const v = verifyLock(repoRoot, manifest);
    return v.ok
      ? { status: 'ok', lock: v.lock }
      : { status: 'drift', detail: `missing=${v.missing.length} changed=${v.changed.length} extra=${v.extra.length}` };
  }
  const lock = computeEngineLock(repoRoot, manifest);
  if (!dryRun) writeLock(repoRoot, lock);
  return { status: 'written', lock };
}

function reportEngineLock(result, dryRun) {
  if (result.status === 'none') return;
  const n = Object.keys(result.lock?.files ?? {}).length;
  if (result.status === 'written') {
    console.log(`${dryRun ? '· [dry-run] 将写' : '✓ 已生成'}引擎锁（此前缺失；${n} 个文件）`);
  } else if (result.status === 'ok') {
    console.log(`✓ 引擎锁与引擎文件一致（${n} 个文件；未重签——重签只属于 refresh-lock）`);
  } else {
    console.warn(`⚠ 引擎锁漂移（${result.detail}）：未重签——确认引擎面 diff 无误后跑 node .dockmaster/scripts/init.mjs refresh-lock；doctor 会把漂移判红`);
  }
}

/**
 * refresh-lock：只重签引擎锁，不碰任何其它文件（2026-12-07 架构审查配套）。
 * doctor 把引擎锁漂移当 error 后，引擎面的**有意**改动需要一条明确的「人工确认后重签」
 * 通道——刻意不做成 init 的副作用，避免重签动作被顺手带过。
 */
function cmdRefreshLock(repoRoot, flags) {
  const dryRun = flags.get('dry-run') === true;
  const lock = writeEngineLock(repoRoot, { dryRun });
  if (!lock) die('未找到 .dockmaster/engine-manifest.json，无法计算引擎锁');
  const n = Object.keys(lock.files ?? {}).length;
  console.log(`${dryRun ? '· [dry-run] 将写' : '✓ 已重签'}引擎锁：.dockmaster/engine.lock.json（${n} 个文件，engine ${lock.engine?.version ?? '?'}）`);
  console.log('提示：重签 = 承认引擎面（含 hooks/ 与 scripts/policy.mjs 红线本体）的当前内容为基线，请先确认 diff。');
}

/** 生成/补全 workflow.json 的问答流程。 */
async function generateConfig(repoRoot, flags) {
  const defaults = flags.get('defaults') === true;
  const { repo, merged, suggested } = analyze(repoRoot);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (flagKey, prompt, def) => {
    const explicit = flags.get(flagKey);
    if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
    if (defaults || !process.stdin.isTTY) return String(def ?? '');
    const ans = (await rl.question(`${prompt} [${def ?? ''}]: `)).trim();
    return ans || String(def ?? '');
  };

  try {
    const projectName = await ask('project-name', '项目展示名（通知标题/调度任务名）', repo.pkgName ?? path.basename(repoRoot));
    // 合并目标缺省 = 集成分支 develop（引擎不变量：活跃开发分支固定叫 develop；生产分支
    // main/master 由 productionBranch 管）。旧宿主显式改过基准的照旧尊重，问答里可覆盖。
    const baseBranch = await ask('base-branch', '合并目标分支（feature 分支的落点；缺省 develop，不存在会自动创建）', INTEGRATION_BRANCH);
    const testCmdRaw = await ask(
      'test-cmd',
      '验证命令（finish 与门禁都会跑；逗号分隔多条）',
      repo.testScript ?? (merged.ambiguous.testCmd ? '' : suggested.testCmd ?? ''),
    );
    const setupCmd = await ask(
      'setup-cmd',
      '环境准备命令（worktree 建好后自动跑；留空跳过）',
      repo.pm ? ({ npm: 'npm ci', pnpm: 'pnpm install --frozen-lockfile', yarn: 'yarn install --frozen-lockfile', bun: 'bun install --frozen-lockfile' }[repo.pm] ?? '') : suggested.setupCmd ?? '',
    );
    const buildCmd = await ask('build-cmd', '构建命令（留空 = 跳过 build 门禁）', repo.buildScript ?? suggested.buildCmd ?? '');
    const packageManager = await ask('package-manager', '包管理器（npm 系才启用 native addon 扫描）', repo.pm ?? suggested.packageManager ?? 'none');
    const protectedPorts = await ask('protected-ports', '受保护端口（逗号分隔，缺省不启用端口红线）', '');
    const reviewNotes = await ask('review-notes', '审查红线一句话（注入独立审查/spec 提示词，可留空）', '');
    const corePaths = await ask('core-paths', '核心路径（逗号分隔，改动即人工）', (suggested.corePaths ?? []).join(','));
    const releasePaths = await ask('release-paths', '发布流水线路径前缀（逗号分隔）', (suggested.releasePaths ?? []).join(','));
    const uiCheckCmd = await ask('ui-check-cmd', 'UI 冒烟命令（留空 = 不启用 ui_check）', '');
    const gatewayLogDir = await ask('gateway-log-dir', '网关请求日志目录（留空 = 关闭对账）', '');
    const envPrefix = await ask('env-prefix', '通知环境变量前缀（缺省 AGENTS）', 'AGENTS');

    const cfg = { version: 1, projectName, baseBranch };
    if (testCmdRaw) cfg.testCmd = testCmdRaw.includes(',') ? testCmdRaw.split(',').map((s) => s.trim()).filter(Boolean) : testCmdRaw;
    if (setupCmd) cfg.setupCmd = setupCmd;
    if (buildCmd) cfg.buildCmd = buildCmd;
    if (packageManager && packageManager !== 'none') cfg.packageManager = packageManager;
    if (protectedPorts) cfg.protectedPorts = protectedPorts.split(',').map((s) => s.trim()).filter(Boolean);
    if (Array.isArray(corePaths) && corePaths.length) cfg.corePaths = corePaths;
    if (Array.isArray(releasePaths) && releasePaths.length) cfg.releasePaths = releasePaths;
    if (reviewNotes) cfg.reviewNotes = reviewNotes;
    if (uiCheckCmd) cfg.uiCheckCmd = uiCheckCmd;
    if (gatewayLogDir) cfg.gatewayLogDir = gatewayLogDir;
    if (envPrefix && envPrefix !== 'AGENTS') cfg.envPrefix = envPrefix;
    if (suggested.layout && Object.values(suggested.layout).some((v) => Array.isArray(v) && v.length)) cfg.layout = suggested.layout;
    cfg.onboardingDocs = ['AGENTS.md'];
    if (Array.isArray(suggested.productPaths) && suggested.productPaths.length) cfg.productPaths = suggested.productPaths;
    if (suggested.securityScan) cfg.securityScan = suggested.securityScan;
    if (suggested.ci) cfg.ci = suggested.ci;
    if (suggested.knownIssuesDoc) cfg.knownIssuesDoc = suggested.knownIssuesDoc;
    cfg.engineGuard = deriveEngineGuard(cfg);
    return cfg;
  } finally {
    rl.close();
  }
}

function printHandoff() {
  console.log('');
  console.log('════════ 手工收尾清单 ════════');
  console.log('1. 高级字段按需补进 .dockmaster/workflow.json：corePaths（改动即人工）/ releasePaths（发布流水线）/');
  console.log('   worker、review（执行与审查引擎）/ tiers（任务等级凭据）/ obs（网关观测适配器，未配置=观测全关）。');
  console.log('   字段说明见 .dockmaster/reference/orch-config.md 与 .dockmaster/docs/portability.md。');
  console.log('2. 修剪 playbook：.dockmaster/workflows/ 里项目专属手册按本项目重写；');
  console.log('   feature-branch / code-review / docs-sync / worktree-rescue / orchestrator 是通用手册，可留用。');
  console.log('3. 把 .claude/settings.json 一起提交进仓库——团队成员 clone 后开箱即受守卫保护。');
  console.log('   注册真源在 .dockmaster/hosts/*.json；改注册改那里再跑 node .dockmaster/scripts/host-sync.mjs。');
  console.log('4. headless worker 的 Bash 红线 hook 需用户级/机器级注册（见 .dockmaster/workflows/orchestrator.md）。');
  console.log('5. 自检：node .dockmaster/scripts/init.mjs doctor');
  console.log('6. nightly 定时巡检（可选）：node .dockmaster/scripts/orchestrator.mjs schedule install --dry-run');
}

function cmdInit(repoRoot, flags) {
  const hooksOnly = flags.get('hooks-only') === true;
  const force = flags.get('force') === true;
  const skipAgentsMd = flags.get('skip-agents-md') === true;
  const skipTemplates = flags.get('skip-templates') === true;
  const dryRun = flags.get('dry-run') === true;

  if (hooksOnly) {
    syncHostsOrReport(repoRoot, dryRun);
    console.log('');
    console.log(`${dryRun ? '· [dry-run] 将' : '✓ 已'}仅同步项目级宿主 hook 注册（workflow.json 与 AGENTS.md 未改动）`);
    return;
  }

  const wfPath = path.join(repoRoot, '.dockmaster', 'workflow.json');
  const exists = fs.existsSync(wfPath);

  if (exists && !force) {
    console.log(`· ${wfPath} 已存在，原样保留（要按问答重建请加 --force，覆盖前会写 .bak 备份）`);
    warnForeignConfig(repoRoot, wfPath);
    const m = migrateConfig(repoRoot, { dryRun });
    if (m.ok && m.added.length) console.log(`${dryRun ? '· [dry-run] 将补齐' : '✓ 已补齐'}可移植配置键：${m.added.join(', ')}${m.backup ? `（备份 ${m.backup}）` : ''}`);
    else if (m.ok) console.log('· 可移植配置键已齐备');
    else console.warn(`⚠ ${m.reason}`);

    const gi = ensureGitignore(repoRoot, undefined, { dryRun });
    if (gi.changed) console.log(`${dryRun ? '· [dry-run] 将补 .gitignore：' : '✓ 已补 .gitignore：'}${gi.added.join(', ')}`);
    if (!skipTemplates) ensureFormatTemplates(repoRoot, { dryRun });
    syncHostsOrReport(repoRoot, dryRun);
    if (!skipAgentsMd) {
      let cfg = {};
      try {
        cfg = readJson(wfPath);
      } catch {
        /* 配置损坏时由 doctor 报错；init 不因读不到而崩 */
      }
      const a = analyze(repoRoot);
      ensureAgentsMd(repoRoot, {
        projectName: typeof cfg.projectName === 'string' && cfg.projectName.trim() ? cfg.projectName.trim() : path.basename(repoRoot),
        setupCmd: cfg.setupCmd ?? '',
        buildCmd: cfg.buildCmd ?? '',
        testCmd: cfg.testCmd ?? '',
        ports: Array.isArray(cfg.protectedPorts) ? cfg.protectedPorts : [],
        profiles: a.ids,
        layout: cfg.layout ?? a.suggested.layout,
        format: a.merged.format,
      }, { dryRun });
    }
    const lock = ensureEngineLock(repoRoot, { dryRun });
    reportEngineLock(lock, dryRun);
    printHandoff();
    return;
  }

  // 生成路径：无 workflow.json，或显式 --force
  return generateConfig(repoRoot, flags).then((cfg) => {
    if (exists && !dryRun) {
      const bak = backupFile(wfPath);
      console.log(`✓ 原 workflow.json 已备份: ${bak}`);
    }
    if (!dryRun) atomicWriteText(wfPath, `${JSON.stringify(cfg, null, 2)}\n`);
    console.log(`${dryRun ? '· [dry-run] 将生成' : '✓ 已生成'} ${wfPath}`);
    if (!cfg.testCmd) console.log('⚠ testCmd 未配置（探测与问答均未给出验证命令）——请确认验证方式后补进 workflow.json。');

    // 集成分支不变量：新配置的合并目标是 develop 时，develop 必须真实存在（生产分支可以叫
    // main 或 master，由 productionBranch 管）。宿主只有 main 是常态——这里不建，迁移场景的
    // 第一次 start/finish 就会被基准分支卡死。显式配置的非 develop 基准不代建（doctor 报）。
    const baseName = cfg.baseBranch || INTEGRATION_BRANCH;
    if (baseName === INTEGRATION_BRANCH) {
      const r = ensureDevelopBranch(repoRoot, { productionBranch: cfg.productionBranch ?? 'main', dryRun });
      if (!r.ok) console.warn(`⚠ 集成分支 ${INTEGRATION_BRANCH} 未能就位：${r.reason}——手工 git branch ${INTEGRATION_BRANCH} <main/master> 后重跑 doctor`);
      else if (r.created) console.log(`${dryRun ? `· [dry-run] 将创建集成分支 ${INTEGRATION_BRANCH}（自 ${r.source}）` : `✓ 集成分支 ${INTEGRATION_BRANCH} 已自 ${r.source} 创建${r.switched ? `，主检出已切到 ${INTEGRATION_BRANCH}` : `（主检出未切换，请手工 git checkout ${INTEGRATION_BRANCH}）`}`}`);
    }

    const gi = ensureGitignore(repoRoot, undefined, { dryRun });
    if (gi.changed) console.log(`${dryRun ? '· [dry-run] 将补 .gitignore：' : '✓ 已补 .gitignore：'}${gi.added.join(', ')}`);
    if (!skipTemplates) ensureFormatTemplates(repoRoot, { dryRun });
    syncHostsOrReport(repoRoot, dryRun);
    if (!skipAgentsMd) {
      ensureAgentsMd(repoRoot, {
        projectName: cfg.projectName,
        setupCmd: cfg.setupCmd ?? '',
        buildCmd: cfg.buildCmd ?? '',
        testCmd: cfg.testCmd ?? '',
        ports: cfg.protectedPorts ?? [],
        profiles: analyze(repoRoot).ids,
        layout: cfg.layout,
        format: analyze(repoRoot).merged.format,
      }, { dryRun });
    }
    reportEngineLock(ensureEngineLock(repoRoot, { dryRun }), dryRun);
    printHandoff();
  });
}

function cmdMigrate(repoRoot, flags) {
  const dryRun = flags.get('dry-run') === true;
  const r = migrateConfig(repoRoot, { dryRun });
  if (!r.ok) die(r.reason);
  if (!r.added.length) console.log('· 无需迁移：可移植配置键已齐备');
  else console.log(`${dryRun ? '· [dry-run] 将补齐' : '✓ 已补齐'}：${r.added.join(', ')}${r.backup ? `（备份 ${r.backup}）` : ''}`);
}

function cmdProfile(repoRoot, flags) {
  const a = analyze(repoRoot);
  const out = {
    profiles: a.ids.map((id) => ({ id, title: a.defs.get(id)?.title ?? id })),
    repo: a.repo,
    suggestions: a.suggested,
    ambiguous: a.merged.ambiguous,
    notes: a.merged.notes,
  };
  if (flags.get('json') === true) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  console.log(`命中的技术栈画像：${out.profiles.map((p) => `${p.id}（${p.title}）`).join('、') || '（无——需问答/项目画像）'}`);
  if (Object.keys(a.merged.ambiguous).length) console.log(`⚠ 多画像命令冲突（不会自动选）：${JSON.stringify(a.merged.ambiguous)}`);
  console.log('建议配置：');
  console.log(JSON.stringify(out.suggestions, null, 2));
}

function cmdDoctor(repoRoot, flags) {
  const checks = [];
  const add = (id, level, message) => checks.push({ id, level, message });
  const json = flags.get('json') === true;

  // 1) manifest
  let manifest = null;
  try {
    manifest = readJson(path.join(repoRoot, '.dockmaster', 'engine-manifest.json'));
    add('manifest', 'ok', 'engine-manifest.json 可读');
  } catch (e) {
    add('manifest', 'error', `engine-manifest.json 不可读：${e.message}`);
  }

  // 2) workflow.json
  const wfPath = path.join(repoRoot, '.dockmaster', 'workflow.json');
  let raw = null;
  if (!fs.existsSync(wfPath)) {
    add('config', 'error', '.dockmaster/workflow.json 不存在（先跑 init init）');
  } else {
    try {
      raw = readJson(wfPath);
      if (!isPlainObject(raw)) throw new Error('顶层不是对象');
      add('config', 'ok', 'workflow.json 可解析');
    } catch (e) {
      add('config', 'error', `workflow.json 不可解析：${e.message}`);
    }
  }

  // 3) 未知顶层键
  if (raw) {
    const unknown = Object.keys(raw).filter((k) => !KNOWN_TOP_LEVEL_KEYS.has(k));
    add('config.keys', unknown.length ? 'warn' : 'ok', unknown.length ? `未知顶层键：${unknown.join(', ')}（拼写错误会导致功能静默关闭）` : '顶层键全部已知');
  }

  // 4) 轻量类型校验 + 命令/layout 提示
  if (raw) {
    const typeChecks = [
      ['protectedPorts', (v) => Array.isArray(v)],
      ['corePaths', (v) => Array.isArray(v)],
      ['releasePaths', (v) => Array.isArray(v)],
      ['layout', (v) => isPlainObject(v)],
      ['engineGuard', (v) => isPlainObject(v)],
    ];
    for (const [key, ok] of typeChecks) {
      if (hasOwn(raw, key) && !ok(raw[key])) add(`config.type.${key}`, 'error', `${key} 类型不正确`);
    }
    if (!hasOwn(raw, 'testCmd')) add('config.testCmd', 'warn', 'testCmd 未配置：finish 会跳过验证步骤');
    if (!Array.isArray(raw.protectedPorts) || !raw.protectedPorts.length) add('config.protectedPorts', 'warn', 'protectedPorts 为空：端口红线未启用');
    if (isPlainObject(raw.layout)) {
      for (const key of ['codeRoots', 'testRoots', 'docRoots']) {
        for (const rel of Array.isArray(raw.layout[key]) ? raw.layout[key] : []) {
          if (!fs.existsSync(path.join(repoRoot, rel))) add(`layout.${key}:${rel}`, 'warn', `layout.${key} 指向的目录不存在：${rel}`);
        }
      }
    } else if (!hasOwn(raw, 'layout')) {
      add('config.layout', 'warn', 'layout 未配置：分级/巡检/端口扫描回落 node-ts 形态（src/、/test/、// 注释）');
    }
    if (!hasOwn(raw, 'engineGuard')) add('config.engineGuard', 'warn', 'engineGuard 未配置：可移植门禁没有项目字面量清单');
  }

  // 5) baseBranch 是否存在（显式配置原样校验；未配置缺省 develop——集成分支不变量，
  //    正常由 init/new/feature-branch 自动创建，缺失即提示补建）
  if (raw) {
    const cfgBase = typeof raw.baseBranch === 'string' && raw.baseBranch.trim() ? raw.baseBranch.trim() : null;
    const effective = cfgBase ?? INTEGRATION_BRANCH;
    try {
      const branches = execFileSync('git', ['branch', '--list', '--format=%(refname:short)'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (branches.includes(effective)) {
        add('git.baseBranch', 'ok', cfgBase ? `baseBranch ${effective} 存在` : `baseBranch 未配置，缺省 ${effective} 已存在`);
      } else {
        const hint = cfgBase
          ? `baseBranch ${effective} 不存在（当前分支：${branches.join(', ') || '无'}）——修正 workflow.json 或先建分支`
          : `baseBranch 未配置，缺省 ${effective} 不存在——init/new 会自动创建，或手工 git branch ${effective} main`;
        add('git.baseBranch', 'warn', hint);
      }
    } catch {
      add('git.baseBranch', 'skip', 'git 不可用，跳过分支检查');
    }
  }

  // 6) host 漂移
  try {
    const r = spawnSync(process.execPath, [path.join(repoRoot, '.dockmaster', 'scripts', 'host-sync.mjs'), '--check'], { cwd: repoRoot, encoding: 'utf8' });
    add('hosts', r.status === 0 ? 'ok' : 'error', r.status === 0 ? '宿主 hook 注册与 .dockmaster/hosts/*.json 一致' : `宿主 hook 注册漂移：${(r.stdout || r.stderr || '').trim().split(/\r?\n/).slice(-3).join(' / ')}`);
  } catch (e) {
    add('hosts', 'skip', `host-sync 不可用：${e.message}`);
  }

  // 7) portability-lint（双向棘轮：超基线违规、低于基线棘轮已松，都判红）
  try {
    const r = checkAgainstBaseline(repoRoot);
    const loose = r.loosened?.length ?? 0;
    const bad = r.violations.length + loose;
    add('portability', bad ? 'error' : 'ok', bad
      ? `基线失守：${r.violations.length} 个模式超出基线、${loose} 个低于基线（项目字面量只许住 workflow.json；低于基线跑 portability-lint --update-baseline 下调）`
      : `通过（${r.hits.length} 处存量在基线内）`);
  } catch (e) {
    add('portability', 'error', `portability-lint 失败：${e.message}`);
  }

  // 8) 引擎锁漂移（2026-12-07 架构审查：此前只 warn，「引擎面只读」在机器门禁上不成立——
  //    被篡改的 hooks/policy.mjs（红线本体）合并后门禁仍绿。现在漂移 = error，
  //    开发期临时放行 AGENTS_ALLOW_LOCK_DRIFT=1（降级 warn），有意改动经人工确认后
  //    用 `init.mjs refresh-lock` 重签。）
  if (manifest) {
    const lock = readLock(repoRoot);
    const allowDrift = process.env.AGENTS_ALLOW_LOCK_DRIFT === '1';
    if (!lock) {
      add('engine.lock', allowDrift ? 'warn' : 'error', `引擎锁缺失——跑 node .dockmaster/scripts/init.mjs refresh-lock 生成（开发期临时放行：AGENTS_ALLOW_LOCK_DRIFT=1）`);
    } else {
      const v = verifyLock(repoRoot, manifest);
      if (v.ok) {
        add('engine.lock', 'ok', `引擎锁与文件一致（${lock.engine?.version ?? '?'}）`);
      } else {
        const detail = `missing=${v.missing.length} changed=${v.changed.length} extra=${v.extra.length}`;
        const tail = allowDrift
          ? '（AGENTS_ALLOW_LOCK_DRIFT=1 已降级为 warn）'
          : '——引擎面（hooks/ 与 scripts/policy.mjs 是红线本体）被改动即视为授权面被改：确认 diff 无误后跑 node .dockmaster/scripts/init.mjs refresh-lock 重签；开发期临时放行 AGENTS_ALLOW_LOCK_DRIFT=1';
        add('engine.lock', allowDrift ? 'warn' : 'error', `引擎锁漂移：${detail}${tail}`);
      }
    }
  }

  // 9) .gitignore / AGENTS.md
  const missing = gitignoreMissing(repoRoot);
  add('gitignore', missing.length ? 'warn' : 'ok', missing.length ? `.gitignore 缺运行期目录：${missing.join(', ')}` : '.gitignore 覆盖运行期目录');
  add('agents-md', fs.existsSync(path.join(repoRoot, 'AGENTS.md')) ? 'ok' : 'warn', fs.existsSync(path.join(repoRoot, 'AGENTS.md')) ? 'AGENTS.md 存在' : 'AGENTS.md 缺失');

  // 9c) 格式/配置模板：画像声明 format 时，项目根应已落盘（只 warn，不阻断存量项目）
  try {
    const entries = analyze(repoRoot).merged.format;
    if (!Array.isArray(entries) || !entries.length) {
      add('templates', 'skip', '当前项目画像未声明格式模板');
    } else {
      const missingTargets = [];
      const notes = [];
      for (const entry of entries) {
        const src = path.join(repoRoot, '.dockmaster', 'templates', String(entry.template ?? ''));
        const toFile = path.join(repoRoot, String(entry.to ?? ''));
        if (!fs.existsSync(src)) {
          notes.push(`引擎模板缺失 ${entry.template}`);
          continue;
        }
        if (!fs.existsSync(toFile)) {
          missingTargets.push(String(entry.to ?? ''));
          continue;
        }
        let same = false;
        try {
          same = fs.readFileSync(src).equals(fs.readFileSync(toFile));
        } catch {
          /* 读取失败按「不同」处理，不影响判定 */
        }
        notes.push(same ? `${entry.to} 已落盘` : `${entry.to} 已按项目定制`);
      }
      const templateBroken = notes.some((n) => n.startsWith('引擎模板缺失'));
      const parts = [];
      if (missingTargets.length) parts.push(`缺少 ${missingTargets.join('、')}（跑 init init 落盘）`);
      parts.push(...notes);
      add('templates', missingTargets.length || templateBroken ? 'warn' : 'ok', parts.join('；'));
    }
  } catch (e) {
    add('templates', 'warn', `格式模板检查失败：${e.message}`);
  }

  // 9b) 布局（layout v4）：状态面唯一、不被跟踪、项目面被 manifest 覆盖
  const layout = loadLayout(repoRoot);
  const stateDir = path.join(repoRoot, layout.state);
  const relState = path.relative(repoRoot, stateDir).replace(/\\/g, '/');
  add('layout', 'ok', fs.existsSync(stateDir) ? `状态面 ${relState}（layout v${layout.version || 4}）` : `状态面待创建：${relState}`);

  const trackedState = gitOut(repoRoot, ['ls-files', relState]);
  if (trackedState) add('layout.state-tracked', 'error', `状态面有 ${trackedState.split(/\r?\n/).length} 个文件被 git 跟踪（运行期产物不入库）`);

  if (manifest && isPlainObject(manifest.project)) {
    const roots = ['config', 'code', 'docs', 'evals'].flatMap((k) => (Array.isArray(manifest.project[k]) ? manifest.project[k] : []));
    const uncovered = [];
    const walkProject = (dir) => {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) walkProject(abs);
        else {
          const rel = path.relative(repoRoot, abs).replace(/\\/g, '/');
          if (!roots.some((r) => rel === r || rel.startsWith(r.endsWith('/') ? r : `${r}/`))) uncovered.push(rel);
        }
      }
    };
    walkProject(path.join(repoRoot, layout.project));
    add('layout.project', uncovered.length ? 'warn' : 'ok', uncovered.length ? `project/ 下有 ${uncovered.length} 个文件未被 manifest.project 覆盖：${uncovered.slice(0, 5).join(', ')}` : '项目面文件全部被 manifest.project 覆盖');
  }

  // 10) 画像信息
  try {
    const a = analyze(repoRoot);
    add('profiles', a.ids.length ? 'ok' : 'warn', a.ids.length ? `命中画像：${a.ids.join(', ')}` : '未命中任何内置画像（需问答或项目画像）');
  } catch (e) {
    add('profiles', 'warn', `画像探测失败：${e.message}`);
  }

  const errors = checks.filter((c) => c.level === 'error');
  if (json) {
    console.log(JSON.stringify({ ok: errors.length === 0, checks }, null, 2));
  } else {
    for (const c of checks) console.log(`${c.level === 'ok' ? '✓' : c.level === 'warn' ? '⚠' : c.level === 'skip' ? '·' : '✗'} [${c.id}] ${c.message}`);
    console.log(errors.length ? `\n✗ doctor 失败：${errors.length} 个 error` : '\n✓ doctor 通过');
  }
  process.exit(errors.length ? 1 : 0);
}

function copyRecursive(src, dest, dryRun, copied, root) {
  let st;
  try {
    st = fs.statSync(src);
  } catch {
    return;
  }
  if (st.isDirectory()) {
    if (!dryRun) fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (name.startsWith('.') && name !== '.dockmaster') continue; // 跳过 .git 等
      copyRecursive(path.join(src, name), path.join(dest, name), dryRun, copied, root);
    }
    return;
  }
  if (!dryRun) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
  copied.push(path.relative(root, dest).replace(/\\/g, '/'));
}

function cmdUpgrade(repoRoot, flags) {
  const from = typeof flags.get('from') === 'string' ? flags.get('from').trim() : '';
  if (!from) die('缺少 --from <引擎源根或 .dockmaster 目录>');
  const dryRun = flags.get('dry-run') === true;
  const fromAbs = path.resolve(repoRoot, from);
  const srcAgents = fromAbs.endsWith('.dockmaster') ? fromAbs : path.join(fromAbs, '.dockmaster');
  if (!fs.existsSync(path.join(srcAgents, 'engine-manifest.json'))) die(`${srcAgents} 不是引擎模板（缺 engine-manifest.json）`);

  const srcManifest = readJson(path.join(srcAgents, 'engine-manifest.json'));

  // 引擎源的锁先过校验，再动目标的任何文件（2026-12-19 审查：此前「拒绝升级」发生在所有写入之后，
  // 目标已被改成半完成状态）：
  //   - 没有锁 = 不是完整的引擎发行面（完整的发行面自带锁），不能当基线；
  //   - 锁与源自己的引擎文件不一致 = 源改过未重签，同样不能当基线——否则 upgrade 就成了
  //     把任意改动盖成新基线的通道。
  const srcRoot = path.dirname(srcAgents);
  const srcLock = readLock(srcRoot);
  if (!srcLock) {
    die(`${srcAgents} 没有 engine.lock.json——不是完整的引擎发行面，拒绝升级。先在引擎源里生成锁（node .dockmaster/scripts/init.mjs refresh-lock）再试。`);
  }
  const sv = verifyLock(srcRoot, srcManifest);
  if (!sv.ok) {
    die(`引擎源自身的锁与引擎文件不一致（missing=${sv.missing.length} changed=${sv.changed.length} extra=${sv.extra.length}），拒绝以它为基线升级。先在引擎源里确认 diff 并重签（node .dockmaster/scripts/init.mjs refresh-lock），或换一个干净的引擎源。`);
  }

  let dstManifest = null;
  try {
    dstManifest = readJson(path.join(repoRoot, '.dockmaster', 'engine-manifest.json'));
  } catch {
    dstManifest = null;
  }

  // 项目面保护：目标 manifest 的 project 路径一律不覆盖
  const protectedPaths = [];
  for (const key of ['config', 'code', 'docs', 'evals']) {
    for (const rel of Array.isArray(dstManifest?.project?.[key]) ? dstManifest.project[key] : []) protectedPaths.push(rel);
  }
  const isProtected = (rel) => protectedPaths.some((p) => rel === p || rel.startsWith(p.endsWith('/') ? p : `${p}/`));

  const copied = [];
  const skipped = [];
  for (const key of ['code', 'templates', 'tests', 'docs']) {
    for (const rel of Array.isArray(srcManifest.engine?.[key]) ? srcManifest.engine[key] : []) {
      const src = path.join(srcAgents, rel.replace(/^\.dockmaster\//, ''));
      const destRel = rel;
      if (isProtected(destRel)) {
        skipped.push(destRel);
        continue;
      }
      copyRecursive(src, path.join(repoRoot, destRel), dryRun, copied, repoRoot);
    }
  }
  // manifest 合并：引擎面/版本取源，project 段与基线路径保留目标自己的
  // （project 段是项目数据；整文件覆盖会把源项目的门禁/手册路径带过来）
  const mergedManifest = {
    ...srcManifest,
    project: dstManifest?.project ?? { config: ['.dockmaster/workflow.json'] },
    portabilityLint: {
      ...(srcManifest.portabilityLint ?? {}),
      baseline: dstManifest?.portabilityLint?.baseline ?? srcManifest.portabilityLint?.baseline ?? '.dockmaster/portability-baseline.json',
    },
  };
  const manifestRel = '.dockmaster/engine-manifest.json';
  if (!dryRun) atomicWriteText(path.join(repoRoot, manifestRel), `${JSON.stringify(mergedManifest, null, 2)}\n`);
  copied.push(manifestRel);

  console.log(`${dryRun ? '· [dry-run] 将更新' : '✓ 已更新'}引擎面 ${copied.length} 个文件（来自 ${srcAgents}）`);
  if (skipped.length) console.log(`· 跳过项目面 ${skipped.length} 项：${skipped.slice(0, 8).join(', ')}${skipped.length > 8 ? '…' : ''}`);

  // 引擎换完：配置增量迁移 + 宿主同步 + 锁
  const m = migrateConfig(repoRoot, { dryRun });
  if (m.ok && m.added.length) console.log(`${dryRun ? '· [dry-run] 将补齐' : '✓ 已补齐'}配置键：${m.added.join(', ')}`);
  if (!dryRun) registerHooks(repoRoot);
  // 锁的基线取引擎源的 files，只把 manifest 这一项换成目标合并后 manifest 的哈希：目标的
  // manifest = 源的引擎面 + 目标自己的 project 段与基线路径，与源的 manifest 不是同一份，而锁把
  // manifest 自身也哈希了（2026-12-19 审查：原样照抄源的锁，升级后 doctor 必红）。其余条目保持
  // 源的——拷贝不完整时 doctor 会报 missing，而不是被「对目标现算」盖成新基线。
  const manifestHash = computeEngineLock(repoRoot, mergedManifest).files[manifestRel];
  if (!dryRun) writeLock(repoRoot, { ...srcLock, generatedAt: new Date().toISOString(), files: { ...srcLock.files, [manifestRel]: manifestHash } });
  console.log(`${dryRun ? '· [dry-run] 将写' : '✓ 已写'}引擎锁（基线取自引擎源；${Object.keys(srcLock.files ?? {}).length} 个文件）`);
  console.log('下一步：node .dockmaster/scripts/init.mjs doctor');
}

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  const command = positional[0] ?? 'init';
  const repoRoot = findRepoRoot();
  if (!fs.existsSync(path.join(repoRoot, '.dockmaster'))) die(`未找到 ${repoRoot}/.dockmaster（请在项目根目录运行）`);

  switch (command) {
    case 'init':
      await cmdInit(repoRoot, flags);
      break;
    case 'new':
      await cmdNew(repoRoot, flags);
      break;
    case 'migrate':
      cmdMigrate(repoRoot, flags);
      break;
    case 'profile':
      cmdProfile(repoRoot, flags);
      break;
    case 'doctor':
      cmdDoctor(repoRoot, flags);
      break;
    case 'refresh-lock':
      cmdRefreshLock(repoRoot, flags);
      break;
    case 'upgrade':
      cmdUpgrade(repoRoot, flags);
      break;
    default:
      die(`未知子命令 "${command}"；可用：new / init / migrate / profile / doctor / refresh-lock / upgrade`);
  }
}

await main();
