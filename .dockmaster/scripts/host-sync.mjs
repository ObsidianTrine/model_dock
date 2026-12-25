#!/usr/bin/env node
// host-sync.mjs — 宿主 hook 注册的单一真源同步器。
//
// 动机：`.dockmaster/` 是拷贝迁移的唯一单位，但 Claude Code / ZCode 只认各自项目根的固定路径
// （`.claude/settings.json`、`.zcode/config.json`），拷 `.dockmaster` 不会带来它们。历史上
// `.claude/settings.json` 被当成唯一副本手写维护，于是「忘拷 `.claude`」= 分支守卫静默失效。
// 本脚本把期望片段钉在 `.dockmaster/hosts/*.json`（真源），把宿主文件降级为**可再生产物**：
//
//   node .dockmaster/scripts/host-sync.mjs               # 写入/补齐（幂等；已存在则合并，绝不覆盖其他键）
//   node .dockmaster/scripts/host-sync.mjs --check       # 只校验：缺条目/缺文件即退 1（门禁用）
//   node .dockmaster/scripts/host-sync.mjs --print       # 打印合并后的期望内容，不落盘
//   node .dockmaster/scripts/host-sync.mjs --host zcode  # 只同步指定宿主（all / auto / 逗号分隔）
//   node .dockmaster/scripts/host-sync.mjs --prune       # 写入模式额外回收「悬空的引擎形态 hook」
//                                                    # （命令是 node <相对路径>/hooks/x.mjs 而脚本已不在盘上）
//   node .dockmaster/scripts/host-sync.mjs --install-machine
//                                                    # 机器级：拷 claude-dispatch.mjs 到 ~/.dockmaster/hooks/
//                                                    # 并合并进 ~/.claude/settings.json
//
// 合并语义（**已有配置一个字节都不许丢**，这是本脚本的硬约束）：
//   - 只碰描述文件声明的那个事件数组（`eventPath`），文件里其他键（env/model/permissions/
//     自定义 hook/其他事件）原样保留，键序也不动；
//   - 事件数组内按 `matcher` 找已有条目：找到就只往它的 `hooks` 数组追加缺失项（按 type+command
//     去重），找不到才新增条目——重复执行不产生重复项；
//   - `defaults` 里的键只在缺失时补（如 ZCode 的 `hooks.enabled`），已存在的不改；
//   - 目标文件存在但不是合法 JSON、或路径中间不是对象 / 事件不是数组时**拒绝写入**并报错，
//     绝不用「覆盖」把无法解析的用户配置清掉；
//   - 回收引擎名下的失效条目：命令指向 .dockmaster/hooks/ 下的脚本却不在描述文件期望集合里的，同步时
//     移除（引擎 hook 改名/搬家后不会留下每次工具调用都必败的旧命令）。宿主自己的 hook 不碰；
//     「悬空的引擎形态 hook」只在显式 --prune 时回收——它的脚本路径可能要到运行时才解析得出。
//
// 零第三方依赖（.dockmaster/ 工具链红线）；纯 Node 标准库，跨三平台。

import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const AGENTS_DIR = path.resolve(HERE, '..')

/** 宿主注册表：键 = --host 取值，值 = .dockmaster/hosts/ 下的描述文件名。
 *  新增宿主 = 在 .dockmaster/hosts/ 放一个描述文件 + 在此登记（描述文件可用 always/detect 控制 auto）。 */
export const HOSTS = {
  claude: 'claude.json',
  zcode: 'zcode.json',
  dsh: 'dsh.json',
}

/** 机器级描述（只经 --install-machine 使用，不参与项目级 --check）。 */
export const MACHINE_DESCRIPTOR = 'claude-machine.json'

function die(msg, code = 1) {
  console.error(`✗ [host-sync] ${msg}`)
  process.exit(code)
}

function parseArgs(argv) {
  const flags = new Map()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(key, next)
      i += 1
    } else {
      flags.set(key, true)
    }
  }
  return flags
}

/**
 * 仓库根 = **包含本脚本的那个 checkout**（不是主仓库）。
 * 用 `git rev-parse --show-toplevel` 问 HERE：在 linked worktree 里它返回 worktree 根，
 * 正是门禁要校验的那棵树（用 --git-common-dir 会指回主仓库，把 worktree 的改动当成
 * 主仓库的漂移）。git 不可用时从 HERE 向上找 .git（worktree 的 .git 是文件，existsSync 同样为真）。
 */
function findRepoRoot() {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: HERE,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    if (top) return path.resolve(top)
  } catch { /* 非 git 仓库：走下面的向上探测 */ }
  let dir = HERE
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return path.resolve(AGENTS_DIR, '..')
    dir = parent
  }
}

/** 读 JSON：容忍 BOM 与空文件；解析失败抛错（调用方据此拒绝覆盖）。 */
export function readJson(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  if (raw.trim() === '') return {}
  try {
    return JSON.parse(raw)
  } catch (e) {
    throw new Error(`${file} 不是合法 JSON（${e.message}）`)
  }
}

/**
 * 判断既有文件的缩进风格（2 空格 / 4 空格 / Tab）。
 * 目的：合并时只追加条目，不把用户整个文件重新格式化——否则首次同步会在他们仓库里
 * 炸出一整片无关 diff，掩盖真正的改动。
 */
export function detectIndent(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    const m = /^([ \t]+)(?=")/m.exec(text)
    if (m === null) return 2
    return m[1].startsWith('\t') ? '\t' : m[1].length
  } catch {
    return 2
  }
}

/** Windows 路径统一成正斜杠：JSON 里不必转义，node 在 Windows 也认。 */
function toPortablePath(p) {
  return p.split(path.sep).join('/')
}

/** `~/xxx` 展开；其余返回绝对路径。 */
function expandHome(p) {
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2))
  return p
}

/** 描述文件里的 `{{...}}` 占位符替换（只替换已知键，未知保留原文便于排查）。 */
function substitute(node, vars) {
  if (typeof node === 'string') {
    return node.replace(/\{\{([A-Z_]+)\}\}/g, (whole, key) => (key in vars ? vars[key] : whole))
  }
  if (Array.isArray(node)) return node.map((x) => substitute(x, vars))
  if (node !== null && typeof node === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(node)) out[k] = substitute(v, vars)
    return out
  }
  return node
}

/** matcher 归一：缺省与空串等价（两者都表示「全部工具」）。 */
function matcherOf(entry) {
  return entry !== null && typeof entry === 'object' && typeof entry.matcher === 'string' ? entry.matcher : ''
}

/** hook 项去重键：type + command 一致即同一条（env/timeout 等其余键不参与，避免重复追加）。 */
function hookKey(h) {
  return JSON.stringify([h?.type ?? '', h?.command ?? ''])
}

/** 沿键路径取容器；缺失则按需创建对象，遇到非对象拒绝（不覆盖用户结构）。 */
function ensureObjectAt(doc, keys, file) {
  let cur = doc
  for (const key of keys) {
    const value = cur[key]
    if (value === undefined || value === null) {
      cur[key] = {}
      cur = cur[key]
      continue
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${file} 的 ${keys.join('.')} 路径上 "${key}" 不是对象——请手工修正后再同步（本脚本不会覆盖无法合并的结构）`)
    }
    cur = value
  }
  return cur
}

/** 按点分键补默认值（仅缺失时补）。 */
function applyDefaults(doc, defaults, file) {
  let changed = false
  for (const [dotted, value] of Object.entries(defaults ?? {})) {
    const keys = dotted.split('.')
    const leaf = keys.pop()
    const parent = ensureObjectAt(doc, keys, file)
    if (parent[leaf] === undefined) {
      parent[leaf] = JSON.parse(JSON.stringify(value))
      changed = true
    }
  }
  return changed
}

/**
 * 把描述文件的 entries 合并进文档（就地修改），返回是否有改动。
 * @param doc 已解析的目标文档
 * @param descriptor {file, eventPath, defaults?, entries}
 */
export function mergeHostDoc(doc, descriptor, targetLabel, { baseDir = null, prune = false, removed = null } = {}) {
  const label = targetLabel ?? descriptor.file
  const eventPath = descriptor.eventPath
  if (!Array.isArray(eventPath) || eventPath.length === 0) {
    throw new Error('.dockmaster/hosts 描述文件缺少 eventPath（事件数组的键路径，如 ["hooks","PreToolUse"]）')
  }
  let changed = applyDefaults(doc, descriptor.defaults, label)

  const parent = ensureObjectAt(doc, eventPath.slice(0, -1), label)
  const leaf = eventPath[eventPath.length - 1]
  const current = parent[leaf]
  if (current !== undefined && current !== null && !Array.isArray(current)) {
    throw new Error(`${label} 的 ${eventPath.join('.')} 不是数组——请手工修正后再同步（本脚本不会覆盖无法合并的结构）`)
  }
  if (current === undefined || current === null) {
    parent[leaf] = []
    changed = true
  }
  const list = parent[leaf]

  for (const entry of Array.isArray(descriptor.entries) ? descriptor.entries : []) {
    const matcher = matcherOf(entry)
    let target = list.find((x) => matcherOf(x) === matcher)
    if (target === undefined) {
      const clone = JSON.parse(JSON.stringify(entry))
      if (!Array.isArray(clone.hooks)) clone.hooks = []
      list.push(clone)
      changed = true
      continue
    }
    if (!Array.isArray(target.hooks)) {
      target.hooks = []
      changed = true
    }
    for (const h of Array.isArray(entry.hooks) ? entry.hooks : []) {
      const key = hookKey(h)
      if (target.hooks.some((x) => hookKey(x) === key)) continue
      target.hooks.push(JSON.parse(JSON.stringify(h)))
      changed = true
    }
  }

  // 回收引擎名下的失效条目（2026-12-19 审查）：引擎 hook 改名/搬家后，目标文件里会留下指向旧脚本
  // 的命令——而「只增不删」的合并让它们永远清不掉，每次工具调用都先跑一条必败的 hook。
  // 自动回收的只有一种：命令指向引擎命名空间下的脚本（.dockmaster/hooks/）却不在本轮期望集合里
  // ——那是引擎自己的东西。宿主自己的 hook 一个不碰。两档：
  //   - 组的 matcher 是描述文件声明的：组内不在该组期望集合里的引擎 hook 删掉；
  //   - 组的 matcher 描述文件已不再声明：组里的引擎 hook 一律视为失效，摘干净后组若为空则整组移除。
  // 悬空判定（命令是引擎 hook 的调用形态、脚本却已不在盘上）只在显式 prune 时做：脚本路径可能要到
  // 运行时才解析得出（$CLAUDE_PROJECT_DIR/…、~/…、还没构建的 dist/hooks/…），同步时「找不到」不等于
  // 「是遗骸」——自动删会丢宿主自己的 hook（2026-12-19 审查阻塞项）。
  const expectedByMatcher = new Map()
  for (const entry of Array.isArray(descriptor.entries) ? descriptor.entries : []) {
    const set = expectedByMatcher.get(matcherOf(entry)) ?? new Set()
    for (const h of Array.isArray(entry.hooks) ? entry.hooks : []) set.add(hookKey(h))
    expectedByMatcher.set(matcherOf(entry), set)
  }
  const pruneDangling = prune === true && typeof baseDir === 'string'
  for (let i = list.length - 1; i >= 0; i--) {
    const group = list[i]
    if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) continue
    const expected = expectedByMatcher.get(matcherOf(group)) ?? new Set()
    const stale = (h) => (isEngineHook(h) || (pruneDangling && isDanglingEngineHook(h, baseDir))) && !expected.has(hookKey(h))
    const staleHooks = group.hooks.filter(stale)
    if (!staleHooks.length) continue
    for (const h of staleHooks) if (removed) removed.push({ matcher: matcherOf(group), command: String(h?.command ?? '') })
    const kept = group.hooks.filter((h) => !stale(h))
    if (kept.length === 0) list.splice(i, 1) // 因回收而清空的引擎遗留组：没有存在意义
    else group.hooks = kept
    changed = true
  }
  return changed
}

/** 引擎命名空间下的 hook 脚本（.dockmaster/hooks/<名字>.mjs）：命令指向它就归引擎。 */
const ENGINE_HOOK_RE = /\.dockmaster[\\/]hooks[\\/]([^\s'"]+)\.mjs/
const isEngineHook = (h) => ENGINE_HOOK_RE.test(String(h?.command ?? ''))
/** 引擎 hook 的调用形态：`node <相对路径>/hooks/<名字>.mjs`。路径限定纯相对路径——不含变量、家目录、
 *  环境变量、盘符这些要到运行时才展开的字符，同步时才判得出脚本在不在盘上。 */
const HOOK_INVOCATION_RE = /^node\s+((?!\S*[$%~:%{}^`])\S*[\\/]hooks[\\/][^\s'"]+\.mjs)\s*$/

/** 悬空的引擎形态 hook：命令是引擎 hook 的调用形态，脚本却已不在盘上（改名 / 搬家后的遗骸）。
 *  只在显式 prune 时使用；机器级目标不传 baseDir，不做判定。 */
function isDanglingEngineHook(h, baseDir) {
  const m = HOOK_INVOCATION_RE.exec(String(h?.command ?? '').trim())
  if (!m) return false
  const script = m[1].replace(/\\/g, '/')
  return !script.startsWith('/') && !fs.existsSync(path.join(baseDir, script))
}

/** 序列化：沿用目标文件既有的缩进风格（缺省 2 空格）+ 末尾换行。 */
export function stringify(doc, indent = 2) {
  return `${JSON.stringify(doc, null, indent)}\n`
}

// ── 技能投影（layout v4）────────────────────────────────────────────
// 引擎整体住 .dockmaster/（自有命名空间），但宿主只认 `.agents/skills/<name>/SKILL.md`
// 一层扫描（DSH project-agents 等），Claude Code 只认 `.claude/skills/`。投影 = 把引擎
// 技能**复制**到宿主扫描位：DockMaster 对宿主的 .agents/ 只有这一处写入（子目录模型，
// 不碰用户已有技能）。归属用 marker 文件判定：有 `.dockmaster-projection.json` = 我们
// 的产物（引擎升级后整体刷新）；没有且 SKILL.md 又与源不同 = 用户自有技能，永不覆盖。

const PROJECT_SKILL = 'dockmaster'
const PROJECTION_MARKER = '.dockmaster-projection.json'
const SKILL_PROJECTION_TARGETS = [
  { root: '.agents', label: '.agents/skills（DSH / 通用宿主扫描位）' },
  { root: '.claude', label: '.claude/skills（Claude Code 扫描位）' },
]

function hashTree(dir, stripMarker) {
  const out = {}
  let st
  try {
    st = fs.statSync(dir)
  } catch {
    return null
  }
  if (!st.isDirectory()) return null
  const walk = (cur, rel) => {
    for (const name of fs.readdirSync(cur)) {
      if (name === PROJECTION_MARKER && stripMarker) continue
      const abs = path.join(cur, name)
      const childRel = rel ? `${rel}/${name}` : name
      if (fs.statSync(abs).isDirectory()) walk(abs, childRel)
      else out[childRel] = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex')
    }
  }
  walk(dir, '')
  return out
}

function copyTree(src, dest) {
  fs.rmSync(dest, { recursive: true, force: true })
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.cpSync(src, dest, { recursive: true })
  fs.writeFileSync(
    path.join(dest, PROJECTION_MARKER),
    `${JSON.stringify({ projectedBy: 'dockmaster host-sync' }, null, 2)}\n`,
  )
}

/**
 * 引擎技能投影（write 落盘 / check 只查）。返回 { lines, drift }：
 * lines 给 init 直接打印；check 模式 drift=true 时 host-sync --check 退出 1（门禁兜底）。
 */
export function syncProjectSkills(repoRoot, { mode = 'write' } = {}) {
  const src = path.resolve(HERE, '..', 'skills', PROJECT_SKILL)
  if (!fs.existsSync(path.join(src, 'SKILL.md'))) return { lines: [], drift: false }
  const srcHash = hashTree(src, false)
  const lines = []
  let drift = false
  for (const { root, label } of SKILL_PROJECTION_TARGETS) {
    const destRel = path.join(root, 'skills', PROJECT_SKILL)
    const dest = path.join(repoRoot, root, 'skills', PROJECT_SKILL)
    const markerExists = fs.existsSync(path.join(dest, PROJECTION_MARKER))
    const destHash = hashTree(dest, true)
    const ours = markerExists || (destHash !== null && destHash['SKILL.md'] === srcHash['SKILL.md'])
    if (destHash === null) {
      if (mode === 'check') {
        lines.push(`[check] 技能投影缺失 → ${destRel}（${label}）`)
        drift = true
        continue
      }
      copyTree(src, dest)
      lines.push(`✓ 技能已投影 → ${destRel}（${label}）`)
      continue
    }
    const stale = JSON.stringify(destHash) !== JSON.stringify(srcHash)
    if (!stale) {
      lines.push(mode === 'check' ? `[check] 技能投影 → ${destRel}：已是最新` : `· 技能投影已是最新 → ${destRel}`)
      continue
    }
    if (!ours) {
      const msg = `${destRel} 已存在同名技能且非引擎投影（无 marker 且 SKILL.md 不同）——按用户自有物跳过，不覆盖`
      if (mode === 'check') {
        lines.push(`[check] ⚠ ${msg}`)
        drift = true
      } else lines.push(`⚠ ${msg}`)
      continue
    }
    if (mode === 'check') {
      lines.push(`[check] 技能投影过期 → ${destRel}（引擎技能已升级）`)
      drift = true
      continue
    }
    copyTree(src, dest)
    lines.push(`✓ 技能投影已刷新 → ${destRel}（引擎技能升级后同步）`)
  }
  return { lines, drift }
}

/** 原子写：同目录临时文件 + rename，避免半截文件被宿主读到。 */
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.host-sync.tmp`
  fs.writeFileSync(tmp, text)
  fs.renameSync(tmp, file)
}

/** 读描述文件（.dockmaster/hosts/<name>）。 */
export function loadDescriptor(repoRoot, name) {
  const file = path.join(repoRoot, '.dockmaster', 'hosts', name)
  if (!fs.existsSync(file)) die(`缺少描述文件 ${file}`)
  let doc
  try {
    doc = readJson(file)
  } catch (e) {
    die(String(e.message))
  }
  const manual = doc.type === 'plugin-bundle' || doc.install === 'manual'
  if (manual) {
    if (typeof doc.source !== 'string' || !doc.source.trim()) die(`${file} 缺少 source 字段（插件目录路径）`)
    return doc
  }
  if (typeof doc.file !== 'string' || !doc.file.trim()) die(`${file} 缺少 file 字段（目标文件路径）`)
  return doc
}

/**
 * 同步一个宿主（或机器级）。只计算并（write 模式下）落盘，不打印。
 * 描述符 type:
 *   - 缺省 / "json-merge"：合并进 file 的事件数组（Claude / ZCode）；
 *   - "plugin-bundle" / install:"manual"：宿主不是 JSON 配置（如 DSH 插件），本脚本
 *     只校验源目录存在并返回 manual 标记，安装动作由宿主插件管理器完成。
 * @returns {{target: string, existed: boolean, changed: boolean, manual?: boolean, hint?: string}}
 */
export function syncTarget({ repoRoot, descriptor, mode, vars, prune = false }) {
  if (descriptor.type === 'plugin-bundle' || descriptor.install === 'manual') {
    const src = path.resolve(repoRoot, String(descriptor.source ?? ''));
    const existed = fs.existsSync(src);
    const hint = descriptor.installHint ?? `按 ${descriptor.host} 的插件管理器安装 ${src}`;
    if (mode === 'print') console.log(`# ${descriptor.host} 是插件型宿主：${src}（安装：${hint}）`);
    return { target: src, existed, changed: false, manual: true, hint };
  }
  const target = path.resolve(repoRoot, expandHome(descriptor.file))
  const spec = substitute({ eventPath: descriptor.eventPath, defaults: descriptor.defaults, entries: descriptor.entries }, vars ?? {})
  const existed = fs.existsSync(target)
  let doc = {}
  if (existed) {
    try {
      doc = readJson(target)
    } catch (e) {
      die(String(e.message))
    }
  }
  const removed = []
  let changed
  try {
    // 项目级目标的相对路径以仓库根解析；机器级目标（绝对路径）的相对路径要到宿主运行时才解析。
    // 悬空回收只在写入模式且显式 --prune 时做（--check 不把悬空条目算作漂移）
    changed = mergeHostDoc(doc, spec, target, { baseDir: path.isAbsolute(expandHome(descriptor.file)) ? null : repoRoot, prune: prune && mode === 'write', removed })
  } catch (e) {
    die(`${String(e.message)}\n  目标：${target}\n  处理办法：手工把该结构改成对象/数组后重跑；本脚本不会覆盖它。`)
  }
  if (!existed) changed = true
  const indent = existed ? detectIndent(target) : 2
  if (mode === 'print') process.stdout.write(stringify(doc, indent))
  else if (mode === 'write' && changed) writeAtomic(target, stringify(doc, indent))
  return { target, existed, changed, removed }
}

function main() {
  const flags = parseArgs(process.argv.slice(2))
  const mode = flags.get('print') === true ? 'print' : flags.get('check') === true ? 'check' : 'write'
  const prune = flags.get('prune') === true
  if (prune && mode !== 'write') die('--prune 只用于写入模式（不带 --check / --print）：它会把悬空的引擎形态 hook 从宿主文件里移除')
  const repoRoot = findRepoRoot()

  if (flags.get('install-machine') === true) {
    const descriptor = loadDescriptor(repoRoot, MACHINE_DESCRIPTOR)
    const src = path.resolve(repoRoot, '.dockmaster', 'hooks', descriptor.copyFrom)
    if (!fs.existsSync(src)) die(`缺少 ${src}（机器级 dispatcher 源文件）`)
    const dest = path.resolve(expandHome(descriptor.installTo))
    const r = syncTarget({
      repoRoot,
      descriptor,
      mode,
      vars: { DISPATCH: toPortablePath(dest), REPO: toPortablePath(repoRoot) },
    })
    const copyStale = !fs.existsSync(dest) || fs.readFileSync(src).compare(fs.readFileSync(dest)) !== 0
    if (mode === 'print') return
    if (mode === 'check') {
      console.log(`[check] 机器级 → ${r.target}：${!r.existed ? '缺失（需新建）' : r.changed ? '与真源不一致（需同步）' : '已是最新'}`)
      console.log(`[check] 机器级 dispatcher → ${dest}：${copyStale ? '缺失或过期' : '已是最新'}`)
      if (r.changed || copyStale) process.exit(1)
      return
    }
    if (copyStale) {
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.copyFileSync(src, dest)
    }
    console.log(`${r.changed ? '✓ 已更新' : '· 无需改动'} 机器级 → ${r.target}`)
    console.log(`✓ dispatcher 已就位 → ${dest}`)
    return
  }

  const hostFlag = typeof flags.get('host') === 'string' ? flags.get('host').trim() : 'auto'
  let names
  if (hostFlag === 'all') names = Object.keys(HOSTS)
  else if (hostFlag === 'auto') {
    // 缺省：描述符声明 always:true 的宿主始终同步；其余按 detect 标记存在才同步，
    // 避免给不用某客户端的项目凭空造配置文件。
    names = Object.keys(HOSTS).filter((n) => {
      if (!fs.existsSync(path.join(repoRoot, '.dockmaster', 'hosts', HOSTS[n]))) return false // 旧项目可能没有新宿主描述文件
      const d = loadDescriptor(repoRoot, HOSTS[n])
      if (d.always === true) return true
      if (Array.isArray(d.detect) && d.detect.length) return d.detect.some((rel) => fs.existsSync(path.join(repoRoot, rel)))
      return n === 'claude' || fs.existsSync(path.join(repoRoot, `.${n}`))
    })
  } else {
    names = hostFlag.split(',').map((s) => s.trim()).filter(Boolean)
    for (const n of names) if (!HOSTS[n]) die(`未知宿主 "${n}"；可选：${Object.keys(HOSTS).join(' / ')} / all / auto`)
  }

  const results = []
  for (const n of names) {
    results.push({ host: n, ...syncTarget({ repoRoot, descriptor: loadDescriptor(repoRoot, HOSTS[n]), mode, prune }) })
  }
  if (mode === 'print') return
  for (const r of results) {
    for (const x of r.removed ?? []) console.log(`  · 已回收失效 hook [${r.host} / ${x.matcher}]：${x.command}`)
  }

  let drift = false
  for (const r of results) {
    const state = r.manual
      ? r.existed
        ? '插件目录就绪（安装由宿主完成）'
        : '插件目录缺失'
      : !r.existed
        ? '缺失（需新建）'
        : r.changed
          ? '与真源不一致（需同步）'
          : '已是最新'
    if (mode === 'check') {
      if (r.changed) drift = true
      console.log(`[check] ${r.host} → ${r.target}：${state}${r.manual && r.hint ? `（${r.hint}）` : ''}`)
    } else {
      console.log(`${r.manual ? '·' : r.changed ? '✓ 已更新' : '· 无需改动'} ${r.host} → ${r.target}${r.manual ? `（${state}）` : ''}`)
    }
  }

  // 技能投影（layout v4）：引擎住 .dockmaster/，宿主扫描位要一份副本；漂移与 hook 注册同等对待
  const proj = syncProjectSkills(repoRoot, { mode })
  for (const line of proj.lines) console.log(line)
  if (mode === 'check' && proj.drift) drift = true

  if (mode === 'check' && drift) {
    console.error('')
    console.error('✗ [host-sync] 宿主 hook 注册 / 技能投影与 .dockmaster/ 真源不一致。修复：')
    console.error('    node .dockmaster/scripts/host-sync.mjs')
    console.error('  期望片段在 .dockmaster/hosts/ 与 .dockmaster/skills/，改注册先改那里再同步——不要只手改宿主文件。')
    process.exit(1)
  }
}

// 被 import 时（init）不执行 CLI；直接运行时执行。
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
