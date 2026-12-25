// orchestrator 测试辅助：构造带最小 .agents 结构的临时 git 仓库，
// 让真实 feature-branch.mjs + orchestrator.mjs（mock 后端）在里面跑完整闭环。
// 注意文件名不是 *.test.ts：vitest 只收集 test/**/*.test.ts（docs 7 章评审项）。

import { execFileSync, execSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { format } from 'node:util'
// 进程内直调入口（runOrchInproc 用）：orchestrator 主入口 + 可注入致命出口 + 仓库根定位。
// 直调后 orchestrator.mjs 及其 30 个子模块成为全进程共享单例（vitest isolate:false 单池），
// 因此 runOrchInproc 文档注释立规：禁止对 orchestrator.* 做 vi.mock。
import { main as orchMain, setFatalExit, findRepoRoot as orchFindRepoRoot } from '../../.dockmaster/scripts/orchestrator.mjs'
// 跨平台进程树终止（编排器自带工具，熔断/孤儿清理同款）：rmRfRetry 的 EPERM 补杀复用，
// 不在测试侧重写 taskkill /T /F 逻辑（Windows 无信号语义，杀树走系统工具是仓库既有约定）。
import { killTree } from '../../.dockmaster/scripts/orchestrator/kill-tree.mjs'

const WORKTREE_ROOT = path.resolve(process.cwd()) // vitest 的 cwd = 仓库根（worktree 内）

export function git(repo: string, args: string): string {
  return execSync(`git ${args}`, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

export interface TestRepo {
  root: string
  cleanup: () => void
}

/** 网关观测适配器契约夹具（卡 4 obs 键，与生产 workflow.json 同形）：进程内直调的 cfg
 *  注入（fetchSeaSnapshot/probeProviderCapacity/provisionTaskHarness 等的 cfg/ga 参数）
 *  与 mkRepo 的 workflow.json 都用它——消费者测试经配置注入解耦，零引擎缺省假设。 */
export const OBS_FIXTURE = {
  apiPrefix: '/_modeldock',
  adminHeader: 'x-modeldock-admin',
  homeDir: '.modeldock',
  homeEnvs: ['MODELRDOCK_FAKE_HOME', 'MODELRDOCK_HOME'],
  displayName: 'ModelDock',
} as const

// mkRepo 的 .dockmaster/scripts 模板缓存（预研 B1，docs/archive/test-orch-inproc-presearch.md §六）：
// B1 估全量套件 mkRepo 332 次 × cpSync ≈ 12s 花在从 WORKTREE_ROOT 反复读同一份源树上。
// 改为每进程只从 WORKTREE_ROOT 构建一次模板目录（os.tmpdir() 下，按 WORKTREE_ROOT 键控的
// 惰性单例），之后每仓库 cpSync 从模板复制——CI 上 /tmp 常为 tmpfs（内存盘读源，免磁盘
// I/O）；本机 APFS 同卷实测单次 15.5ms→15.0ms（收益小，不回退）。每仓库仍拿到独立完整
// 副本，结果语义不变。测试只在各仓库副本里改 scripts（policy-dispatch / agent-init /
// fleet-console 均如此），源目录运行期不可变，模板不会过期。best-effort 进程退出清理：
// 失败忽略，OS 临时目录自清兜底。
const scriptsTemplates = new Map<string, string>()
function getScriptsTemplate(): string {
  const cached = scriptsTemplates.get(WORKTREE_ROOT)
  if (cached) return cached
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-scripts-tpl-'))
  fs.cpSync(path.join(WORKTREE_ROOT, '.dockmaster', 'scripts'), path.join(dir, 'scripts'), { recursive: true })
  scriptsTemplates.set(WORKTREE_ROOT, dir)
  process.once('exit', () => {
    for (const d of scriptsTemplates.values()) {
      try {
        fs.rmSync(d, { recursive: true, force: true })
      } catch {
        /* best-effort：退出钩子里失败不阻断，OS 临时目录自清兜底 */
      }
    }
  })
  return dir
}

/** 建一个最小可跑 orchestrator 的临时仓库：develop 分支 + 初始 commit。
 *  卡 3（dockmaster-fixture-matrix）扩展两个可选参（缺省行为不变，descriptor-v2 回归锚）：
 *  - extraFiles：初始 commit 前种入项目形态文件（键 = POSIX 相对路径，内部 path.join 落盘，
 *    三平台一致）——Python/C++ 等非 node 夹具的项目面（pyproject.toml、CMakeLists.txt…）
 *    必须进初始 commit，闭环 run 建的 worktree 才带得走；
 *  - omitPkgJson：不写 package.json（非 node 夹具）——项目名派生回落目录名、deps 兜底
 *    无 package-lock 直接跳过，验证引擎对非 npm 仓库零假设。 */
export function mkRepo(opts?: {
  testCmd?: string
  uiCheckCmd?: string
  workerBackend?: string
  baseBranch?: string
  extra?: Record<string, unknown>
  extraFiles?: Record<string, string>
  omitPkgJson?: boolean
}): TestRepo {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-test-'))
  const g = (args: string) => git(root, args)
  const baseBranch = opts?.baseBranch ?? 'develop'
  // git init -b 需要 git ≥2.28（本机 2.23）；symbolic-ref 全版本可用
  g('init')
  g(`symbolic-ref HEAD refs/heads/${baseBranch}`)
  g('config user.email test@local')
  g('config user.name test')

  // 真实工具链整目录复制进来：零依赖、可移植（.agents 设计即如此）。
  // 必须含 orchestrator.mjs 及其全部子模块——drain 的 run 子进程按
  // repoRoot/.dockmaster/scripts/orchestrator.mjs 解析，缺文件会退码 1 而任务不动，
  // pickNextCard 下轮再选中它 → 死循环（实测踩中）。
  // 复制源走上方模板缓存（预研 B1：332 次 × 36ms ≈ 12s 收益），每仓库仍是独立完整副本。
  fs.mkdirSync(path.join(root, '.dockmaster', 'workflows'), { recursive: true })
  fs.cpSync(path.join(getScriptsTemplate(), 'scripts'), path.join(root, '.dockmaster', 'scripts'), { recursive: true })
  const workflow: Record<string, unknown> = {
    baseBranch,
    testCmd: opts?.testCmd ?? 'node -e "process.exit(0)"',
    // 账本红线（descriptor v2 归键，2026-12-05）：夹具与 ModelDock 生产同形——planner/
    // propose prompt 的账本条目注入与 scanKnownIssues 信号都以 knownIssuesDoc 为数据源
    knownIssuesDoc: 'docs/ops/known-issues.md',
    // 网关观测适配器契约（卡 4 obs 键）：与生产 workflow.json 同形——E2E（runOrch 子进程）
    // 的 admin 数据面 / 同步桥 / 网关日志 env 重定向都从这把钥匙取寻址；键缺失 = 观测全关
    obs: OBS_FIXTURE,
    // 产品面（descriptor v2 归键，2026-12-05 卡 2）：release-propose 的产品/基建分类以
    // productPaths 为数据源，缺省 [] = 全部按产品面计（保守缺省）——夹具与生产同形，
    // 否则「仅基建改动无可发内容」等分类断言失去意义
    productPaths: ['src/', 'scripts/tray/', 'scripts/installer/', 'package.json', 'package-lock.json', 'sea-config.json'],
    // autoApprove（D6.5）夹具缺省关：生产缺省开（3 分钟超时自动批示），但集成测试的
    // awaiting-human 落位会拉起 detached sweep（睡满窗口后可能真的把卡合并掉）——
    // 不关会让既有测试出现 90s 级孤儿进程与中途卡片迁移。需要测超时委托的用例
    // 在 extra 里显式 autoApprove: { enabled: true, ... }。
    autoApprove: { enabled: false },
    ...opts?.extra,
  }
  if (opts?.uiCheckCmd) workflow.uiCheckCmd = opts.uiCheckCmd
  if (opts?.workerBackend) workflow.worker = { backend: opts.workerBackend }
  fs.writeFileSync(path.join(root, '.dockmaster', 'workflow.json'), JSON.stringify(workflow))
  fs.writeFileSync(path.join(root, '.dockmaster', 'workflows', 'feature-branch.md'), '# feature-branch（stub）\n\n测试占位。')
  fs.writeFileSync(
    path.join(root, 'AGENTS.md'),
    '# 测试仓库 AGENTS\n\n最小约定：路径走 paths、写盘走 atomicWrite、端口 8687/8890 红线。\n',
  )
  fs.writeFileSync(path.join(root, 'README.md'), '# 测试仓库\n')
  // tsc_build 门禁跑 npm run build：给个空脚本（omitPkgJson = 非 node 夹具，不写）
  if (!opts?.omitPkgJson) {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'orch-it', version: '0.0.0', scripts: { build: 'node -e "process.exit(0)"' } }))
  }
  // 项目形态文件（Python/C++ 夹具面）：初始 commit 前落盘，worktree 才带得走
  for (const [rel, text] of Object.entries(opts?.extraFiles ?? {})) {
    const abs = path.join(root, ...rel.split('/'))
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, text)
  }
  // .dockmaster/worktrees/ 与真实仓库的 .gitignore 对齐：漏了它，任何对主仓库的 add -A
  // 都会把 task worktree 当 embedded git repo 收进提交（gitlink），finish 的脏检查随即误报
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n.dockmaster/worktrees/\n.dockmaster/state/queue/\n.dockmaster/state/logs/\n.dockmaster/state/push-review/\n')
  g('add -A')
  g('commit -m init')
  return { root, cleanup: () => rmRfRetry(root) }
}

/** EPERM/EBUSY 兜底补杀（win32 only）：mkRepo 仓库的 detached 孤儿还活着且 cwd 在仓库内
 *  （如 run 落位 awaiting-human 拉起的 autoapprove --sleep-first sweep——unref 后父进程退出
 *  不管它，睡满拍板窗口才退），rmSync 删的正是它的 cwd，等多久都是 EPERM。按命令行含
 *  仓库根路径精确匹配补杀（mkdtemp 6 位随机后缀，路径前缀不会撞别的仓库；vitest 自身
 *  命令行不含该路径，pid 排除自身外加一道保险）。枚举一次的成本（PowerShell 冷启动秒级）
 *  只在删除已失败时支付，happy path 零开销。unix 上 open cwd 不阻塞 rmdir、从无此红，
 *  不枚举（killTree 的 unix 分支对非进程组进程也不适用）。 */
function killRepoStrayProcesses(root: string): void {
  if (process.platform !== 'win32') return
  let out: string
  try {
    out = execFileSync(
      'powershell',
      ['-NoProfile', '-Command',
        'Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" | ForEach-Object { "{0}`t{1}" -f $_.ProcessId, $_.CommandLine }'],
      { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] },
    )
  } catch {
    return // 枚举失败（PS 不可用/超时）：放弃补杀，交给退避重试兜底
  }
  const needle = (root + path.sep).toLowerCase()
  for (const line of String(out).split('\n')) {
    const tab = line.indexOf('\t')
    if (tab <= 0) continue
    const pid = Number(line.slice(0, tab))
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue
    const cmdline = line.slice(tab + 1).toLowerCase().replace(/\//g, '\\')
    if (cmdline.includes(needle)) {
      try { killTree(pid) } catch { /* 已死/权限不足：忽略，下轮 rmSync 重试见分晓 */ }
    }
  }
}

/** git 对象落盘/异步收尾可能在 rmSync 瞬间仍在进行：ENOTEMPTY/EBUSY 退避重试
 *  （与主 test/helpers.ts 的 rmRfWithRetry 同策略；CI 实测高负载下偶发 ENOTEMPTY）。
 *  win 的 EPERM 类失败大头不是瞬时句柄滞后而是 detached 孤儿持 cwd（见 killRepoStrayProcesses）
 *  ——首次失败即补杀一次再退避，纯等退避（旧 6 档 ~1.9s）对 3.5min 的 sweep 毫无意义。 */
function rmRfRetry(p: string): void {
  const backoffMs = [10, 50, 100, 250, 500, 1000, 2000, 4000]
  let straysKilled = false
  for (let i = 0; ; i++) {
    try {
      fs.rmSync(p, { recursive: true, force: true })
      return
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? ''
      if (!['ENOTEMPTY', 'EBUSY', 'EPERM', 'EACCES'].includes(code) || i >= backoffMs.length) throw e
      if (!straysKilled) {
        straysKilled = true
        killRepoStrayProcesses(p)
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, backoffMs[i])
    }
  }
}

/** 生成任务卡 markdown。plan 非空时追加「# 航次计划」段（缺省不带，兼容旧四段卡用例）。 */
export function cardText(overrides: Record<string, unknown> = {}, body = '', plan = ''): string {
  const meta: Record<string, unknown> = {
    id: 'test-task',
    type: 'bugfix',
    priority: 'normal',
    created_at: '2026-10-01T10:00:00+08:00',
    created_by: 'human',
    files_hint: ['mock-worker-output.txt'],
    workflows: ['feature-branch'],
    gate: 'L3',
    ...overrides,
  }
  const fm: string[] = []
  for (const [k, v] of Object.entries(meta)) {
    if (v === null || typeof v !== 'object') {
      fm.push(`${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    } else if (Array.isArray(v)) {
      // 内联数组（frontmatter 子集支持 [a, b] 形式）
      fm.push(`${k}: ${JSON.stringify(v)}`)
    } else {
      fm.push(`${k}:`)
      for (const [bk, bv] of Object.entries(v as Record<string, unknown>)) fm.push(`  ${bk}: ${JSON.stringify(bv)}`)
    }
  }
  return (
    `---\n${fm.join('\n')}\n---\n\n# 目标\n${body || '测试任务目标。'}\n\n# 验收标准\n- 通过（npx vitest run 全绿）\n` +
    (plan ? `\n# 航次计划\n${plan}\n` : '')
  )
}

/** 在临时仓库里跑 orchestrator CLI（子进程，行为由 env 注入）。 */
export function runOrch(
  repo: string,
  args: string,
  env: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  const orch = path.join(WORKTREE_ROOT, '.dockmaster', 'scripts', 'orchestrator.mjs')
  const r = execSync(`node "${orch}" ${args}`, {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 240_000, // drain 一条命令跑多个任务（每个含 git worktree + 门禁），60s 不够
    maxBuffer: 32 * 1024 * 1024, // drain 逐任务输出（含 feature-branch start 等），1MB 默认会 ENOBUFS
  })
  return { status: 0, stdout: r ?? '', stderr: '' }
}

/** runOrch 的允许失败版本（orchestrator 用 exit 1 + stderr 报业务错误）。 */
export function tryOrch(repo: string, args: string, env: Record<string, string> = {}): { status: number; stdout: string; stderr: string } {
  try {
    return runOrch(repo, args, env)
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string }
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

/** die 注入后的致命退出（携带退出码），由 runOrchInproc 捕获换算成 status。 */
class OrchExitError extends Error {
  constructor(public readonly code: number) {
    super(`orchestrator exit ${code}`)
  }
}

/**
 * runOrch 的进程内直调版（阶段 1：只接轻命令用例——submit/status/logs/stats/reconcile
 * 等无孙进程输出断言的调用；run/drain/sail 等重链路仍走 execSync 版 runOrch/tryOrch）。
 * 免掉每次 execSync 一个完整 node 子进程的 CLI boot（实测 ~165-200ms/次）。
 *
 * ⛔ 立规：禁止对 orchestrator.*（orchestrator.mjs 及 orchestrator/ 子模块）做 vi.mock——
 * 直调 import 后它们是全进程共享单例（vitest isolate:false + singleFork），谁 mock 谁污染
 * 全进程，表现为「单独跑绿、一起跑红」。同理本函数的 console 捕获 / setFatalExit 注入
 * 必须在 finally 全部还原，失败用例不得泄漏到后续文件。
 *
 * 语义对齐（预研 §四）：
 * - 返回值 = tryOrch 语义内建：die → { status: code }，正常返回 → { status: 0 }，不抛出；
 *   未捕获异常与 CLI 尾部 main().catch(die) 同链路（stderr 记栈 + status 1）；
 * - stdout/stderr 来自 console.log/error/warn 拦截（log() 是 console.log 包装的咽喉）；
 *   ⚠️ stdio:inherit 孙进程（run/finish/worker 链路 ~10 处）直写宿主 fd，绕过拦截——
 *   这是阶段 1 只接轻命令的原因，断言孙进程输出的用例不得使用本函数；
 * - env 双通道：① 写入真实 process.env（调用期间，finally 逐键还原）——mock.mjs 等
 *   子模块直读 process.env（execSync 时代靠子进程 env 注入可见，直调后必须真写）；
 *   ② 经 main(io.env) 入口快照透传（orchestrator.mjs 内部真实读取走 orchEnv）。
 *   ⚠️ 模块加载时读取的旋钮（如 mock.mjs 的 ORCH_MOCK_REVIEW_PARAPHRASE_ONCE）在
 *   直调单例下首载即冻结——依赖这类「加载时」旋钮的用例仍须走 execSync 版。
 * - cwd 经 io.cwd 定位仓库根。
 *
 * 边界（阶段 1 已知不覆盖，勿用于这些命令）：push-review（有自己的本地 die 硬
 * process.exit）、run/drain（holdExit 缺省 process.exit + inherit 孙进程）。
 */
export async function runOrchInproc(
  repo: string,
  args: string,
  env: Record<string, string> = {},
): Promise<{ status: number; stdout: string; stderr: string }> {
  // 防御断言（预研 §五-1）：main(io.cwd) 的仓库根解析若漏参数化，会回落 vitest cwd
  // （主/工作仓库），submit/run 将写穿真实 .dockmaster/state/queue/。repo 本身是
  // git 根（mkRepo git init），正常必解析为 repo 自身且 ≠ vitest cwd。
  const resolved = path.resolve(orchFindRepoRoot(repo))
  if (resolved !== path.resolve(repo) || resolved === WORKTREE_ROOT) {
    throw new Error(
      `runOrchInproc 防御断言失败：repoRoot 解析为 ${resolved}（repo=${repo}，vitest cwd=${WORKTREE_ROOT}）——` +
        'cwd 参数化可能失效，拒绝执行以防写穿主仓库队列。检查 orchestrator.mjs findRepoRoot/main(io.cwd) 透传。',
    )
  }
  const argv = splitOrchArgs(args)
  const out: string[] = []
  const err: string[] = []
  const origLog = console.log
  const origError = console.error
  const origWarn = console.warn
  console.log = (...a: unknown[]) => {
    out.push(format(...a) + '\n')
  }
  console.error = (...a: unknown[]) => {
    err.push(format(...a) + '\n')
  }
  console.warn = console.error // Node 语义：warn 写 stderr
  // 注入 env 真写 process.env（mock/backends 子模块直读），finally 逐键还原防泄漏
  const savedEnv: Array<[string, string | undefined]> = []
  for (const [k, v] of Object.entries(env)) {
    savedEnv.push([k, process.env[k]])
    process.env[k] = v
  }
  setFatalExit((code: number) => {
    throw new OrchExitError(code)
  })
  try {
    await orchMain(argv, { env: { ...process.env, ...env }, cwd: repo })
    return { status: 0, stdout: out.join(''), stderr: err.join('') }
  } catch (e) {
    if (e instanceof OrchExitError) return { status: e.code, stdout: out.join(''), stderr: err.join('') }
    // 与 CLI 尾部 main().catch(die) 同链路：未捕获异常 → stderr「[orchestrator] <stack>」+ exit 1
    //（直调时尾部守卫不跑，这里必须补上等价语义，否则业务 throw 会以未捕获异常炸穿 vitest）
    err.push(`[orchestrator] ${(e as Error)?.stack ?? String(e)}\n`)
    return { status: 1, stdout: out.join(''), stderr: err.join('') }
  } finally {
    console.log = origLog
    console.error = origError
    console.warn = origWarn
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    setFatalExit((code: number) => process.exit(code)) // 还原缺省出口，防泄漏到后续用例
  }
}

/** execSync 版 runOrch 走 shell 分词（引号括路径如 `submit "${cardFile}"`）；直调没有
 * shell，这里做等价的引号感知分词（全套件 args 无 shell 元字符，已普查核实）。 */
function splitOrchArgs(s: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur)
        cur = ''
      }
    } else {
      cur += ch
    }
  }
  if (cur) out.push(cur)
  return out
}

export interface NoNodeRun {
  status: number | null
  output: string
  /** spawnSync 顶层的 error.code（如 ETIMEDOUT）；正常退出为 undefined */
  errorCode?: string
}

/**
 * 确定性「node 不可解析」注入（T15③ 根修，2026-11）：不再从 PATH 剔除 node 所在目录——
 * 那依赖真实 PATH 结构（Windows 的进程搜索会先看 node.exe 自身所在目录，剔除可能失效；
 * Linux CI 的 node 又常在 /usr/local/bin 这类不含 "node" 字样的目录，剔除后仍可解析），
 * 两端都造不出确定性 ENOENT。这里反向构造：drain 父进程换成 node 二进制的**临时副本**
 * （改名，任何平台的「应用目录/父进程可执行文件目录」搜索都命中不了 node），PATH 指向
 * os.tmpdir() 造的空目录——内层 spawnSync('node') 在三平台都必然 ENOENT，与机器无关。
 * 副本与空 PATH 目录在返回前清理（spawnSync 同步等子进程退出，Windows 句柄已释放）。
 */
export function runDrainWithoutNode(repo: string, args: string[], timeoutMs = 120_000): NoNodeRun {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-nonode-'))
  const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-nonode-path-'))
  const copyPath = path.join(base, process.platform === 'win32' ? 'nbcopy.exe' : 'nbcopy')
  fs.copyFileSync(process.execPath, copyPath)
  if (process.platform !== 'win32') {
    try { fs.chmodSync(copyPath, 0o755) } catch { /* copyFileSync 通常已保留 mode；失败也照样试跑 */ }
  }
  const orch = path.join(WORKTREE_ROOT, '.dockmaster', 'scripts', 'orchestrator.mjs')
  try {
    const r = spawnSync(copyPath, [orch, ...args], {
      cwd: repo,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, PATH: emptyPath },
    })
    return { status: r.status, output: `${r.stdout ?? ''}${r.stderr ?? ''}`, errorCode: (r.error as NodeJS.ErrnoException | undefined)?.code }
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
    fs.rmSync(emptyPath, { recursive: true, force: true })
  }
}

export function readCard(repo: string, state: string, id: string): string {
  return fs.readFileSync(path.join(repo, '.dockmaster', 'state', 'queue', state, `${id}.md`), 'utf8')
}

export function eventsOf(repo: string, id: string): Array<Record<string, unknown>> {
  const f = path.join(repo, '.dockmaster', 'state', 'logs', id, 'events.jsonl')
  if (!fs.existsSync(f)) return []
  return fs
    .readFileSync(f, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
}
