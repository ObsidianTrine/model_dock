/**
 * DSH 分支守卫（Host 插件）：把 Claude Code 的 PreToolUse hook 平移到 DSH。
 *
 * DSH 没有 hook 脚本协议，等价点在工具注册表：`ctx.tools.guard()` 的求值时机是
 * 「参数已解析、审批与 tools/pre-execute 已完成、工具体尚未执行」，返回原因即拒绝
 * （见 @deepseek-ai/dsh-tools 的 ToolGuard）。因此这里只做两件事：
 *
 *   1. 把 DSH 的写类工具调用翻译成 guard-base.mjs 认识的 stdin JSON；
 *   2. 把它的退出码翻译回守卫裁决：0 放行、2 拒绝（stderr 作为模型可见原因）。
 *
 * 裁决本身不复制：分支矩阵、仓库取证、审计日志全部仍由
 * .dockmaster/hooks/guard-base.mjs / .dockmaster/scripts/policy.mjs 提供，
 * 于是 Claude Code、ZCode、DSH 三个宿主看到的是同一条策略、同一份审计。
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Cordis 插件名（loader 诊断用）。 */
export const name = 'agents-branch-guard'

/** 需要 tools 注册守卫；需要 workingDirectory 把相对路径还原成绝对路径。 */
export const inject = ['tools', 'workingDirectory']

/** 单次 hook 调用的兜底超时：正常 0.2–0.5s，超时按放行处理并告警。 */
const DEFAULT_TIMEOUT_MS = 20_000

/** 默认守卫的写类工具；未注册的名字不会触发，列上无害。 */
const DEFAULT_TOOLS = ['write', 'edit', 'apply_patch', 'str_replace_editor']

/**
 * 默认「命令类」工具：与 Claude Code 项目级 Bash hook（`.dockmaster/hooks/policy-audit.mjs`）
 * 行为对齐——**只审计不拦截**。命中的命令交给同一份 policy-audit 裁决，命中红线时只写
 * 审计账并在宿主日志提示一次，永不阻断；硬拦截仍只在编排器 worker 侧（policy-worker）。
 */
const DEFAULT_COMMAND_TOOLS = ['pwsh', 'bash']

/** 本包目录（.../.dockmaster/dsh/branch-guard），用于定位同仓库的 hook 脚本。 */
const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url))

/**
 * DSH 工具名 → Claude Code hook 的 tool_name。apply_patch 按「逐文件 Edit」送检，
 * 这样 hook 的多文件语义与单文件语义保持一致。
 */
const CLAUDE_TOOL = {
  write: 'Write',
  edit: 'Edit',
  apply_patch: 'Edit',
  str_replace_editor: 'Edit',
}

/** 剥掉 Windows 的 \\?\ 扩展前缀：git 不接受该前缀，路径比对也会因此失配。 */
function stripExt(p) {
  if (!p || process.platform !== 'win32') return p
  if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice(8)}`
  return p.startsWith('\\\\?\\') ? p.slice(4) : p
}

/** 最近的已存在目录：Write 新建嵌套文件时目标目录可能还不存在。 */
function nearestExistingDir(p) {
  for (let cur = stripExt(path.resolve(p)); ;) {
    try {
      fs.statSync(cur)
      return cur
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return cur
      cur = parent
    }
  }
}

/** 从 apply_patch 的补丁文本里取出全部涉及的文件路径。 */
function patchPaths(text) {
  const found = []
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line)
      || /^\*\*\* Move to: (.+)$/.exec(line)
    if (m !== null && m[1].trim() !== '') found.push(m[1].trim())
  }
  return found
}

/** 一次工具调用要送检的路径列表（绝对化之前）。 */
function targetPaths(args) {
  if (args === null || typeof args !== 'object') return []
  const single = typeof args.file_path === 'string' ? args.file_path
    : typeof args.path === 'string' ? args.path : ''
  if (single.trim() !== '') return [single]
  if (typeof args.input === 'string') return patchPaths(args.input)
  return []
}

/** 子进程运行方式：优先用宿主自身运行时，PATH 里的 node 作为兜底。 */
let runtimes

function runtimeAttempts() {
  if (runtimes !== undefined) return runtimes
  runtimes = []
  if (process.versions.electron === undefined) runtimes.push({ command: process.execPath, env: process.env })
  else runtimes.push({ command: process.execPath, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
  runtimes.push({ command: 'node', env: process.env })
  return runtimes
}

/**
 * 对单个文件跑一次 hook。
 * @returns 拒绝原因；放行或无法判定时返回 undefined。
 */
function hookVerdict(hookPath, claudeTool, absPath, timeoutMs, onError) {
  const cwd = nearestExistingDir(path.dirname(absPath))
  const input = JSON.stringify({ tool_name: claudeTool, tool_input: { file_path: absPath } })
  let lastError
  for (const { command, env } of runtimeAttempts()) {
    try {
      execFileSync(command, [hookPath], {
        cwd,
        env,
        input,
        encoding: 'utf8',
        stdio: ['pipe', 'ignore', 'pipe'],
        timeout: timeoutMs,
        windowsHide: true,
      })
      return undefined
    } catch (error) {
      // 退出码 2 才是「拒绝」；其余（ENOENT、超时、被杀）先换运行时再判放行。
      if (error !== null && typeof error === 'object' && error.status === 2) {
        const stderr = typeof error.stderr === 'string' ? error.stderr.trim() : ''
        return stderr !== '' ? stderr : `[branch guard] 拒绝写入 ${absPath}（guard-base.mjs 退出码 2）`
      }
      lastError = error
      if (error !== null && typeof error === 'object' && error.code === 'ETIMEDOUT') break
    }
  }
  onError(absPath, lastError)
  return undefined
}

/**
 * 命令审计：把 DSH 的命令工具调用翻译成 policy-audit.mjs 的 stdin JSON 并执行。
 * 恒放行（返回 void），任何异常只提示一次——与 policy-audit.mjs 的 fail-open 语义一致。
 */
function auditCommand(auditScriptPath, command, cwd, timeoutMs, onError) {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command } })
  for (const { command: runtime, env } of runtimeAttempts()) {
    try {
      execFileSync(runtime, [auditScriptPath], {
        cwd,
        env,
        input,
        encoding: 'utf8',
        stdio: ['pipe', 'ignore', 'ignore'],
        timeout: timeoutMs,
        windowsHide: true,
      })
      return
    } catch (error) {
      // policy-audit 恒 exit 0；非零多为运行时不可用，换下一个；超时直接放弃（不阻断）。
      if (error !== null && typeof error === 'object' && error.code === 'ETIMEDOUT') break
    }
  }
  onError()
}

/** 读取插件配置（无 Config 导出，手工归一化，保持本包零依赖）。 */
function normalizeConfig(config) {
  const cfg = config !== null && typeof config === 'object' ? config : {}
  return {
    hookScript: typeof cfg.hookScript === 'string' && cfg.hookScript.trim() !== ''
      ? cfg.hookScript.trim()
      : '.dockmaster/hooks/guard-base.mjs',
    tools: Array.isArray(cfg.tools) && cfg.tools.length > 0 ? cfg.tools.map(String) : DEFAULT_TOOLS,
    commandTools: Array.isArray(cfg.commandTools) && cfg.commandTools.length > 0
      ? cfg.commandTools.map(String)
      : DEFAULT_COMMAND_TOOLS,
    auditScript: typeof cfg.auditScript === 'string' && cfg.auditScript.trim() !== ''
      ? cfg.auditScript.trim()
      : '.dockmaster/hooks/policy-audit.mjs',
    timeoutMs: Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0 ? cfg.timeoutMs : DEFAULT_TIMEOUT_MS,
  }
}

/** 注册守卫：hook 脚本存在才有守卫，缺失时保持放行并只告警一次。 */
export function apply(ctx, config) {
  const cfg = normalizeConfig(config)
  const warned = new Set()

  const warnOnce = (key, message) => {
    if (warned.has(key)) return
    warned.add(key)
    if (typeof ctx.logger?.warn === 'function') ctx.logger.warn(message)
  }

  /** hook 脚本候选：包内相对定位（同仓库装法）、会话目录相对定位（配置覆盖）。 */
  const candidateScript = (script, cwd) => {
    if (path.isAbsolute(script)) return [script]
    const basename = path.basename(script)
    return [
      path.resolve(PACKAGE_ROOT, '..', '..', 'hooks', basename),
      path.resolve(cwd, script),
    ]
  }

  ctx.tools.guard((exec) => {
    let cwd = process.cwd()
    try {
      if (exec.agent !== undefined) cwd = stripExt(ctx.workingDirectory.get(exec.agent.session))
    } catch {
      // 工作目录不可读时退回宿主 cwd：写类工具本身会给出更准确的文件系统错误。
    }

    // 命令类工具：与 Claude Code 项目级 Bash hook 对齐（policy-audit：只审计、恒放行）。
    if (cfg.commandTools.includes(exec.name)) {
      const command = typeof exec.arguments?.command === 'string'
        ? exec.arguments.command
        : (typeof exec.arguments?.input === 'string' ? exec.arguments.input : '')
      if (command.trim() === '') return undefined
      const auditPath = candidateScript(cfg.auditScript, cwd).find(candidate => fs.existsSync(candidate))
      if (auditPath === undefined) {
        warnOnce('missing-audit', `[branch guard] 未找到 ${cfg.auditScript}，本次命令未审计（放行）`)
        return undefined
      }
      auditCommand(auditPath, command, cwd, cfg.timeoutMs, () => warnOnce(
        'audit-error',
        '[branch guard] 命令审计未能完成（放行）：策略层或运行时不可用',
      ))
      return undefined
    }

    if (!cfg.tools.includes(exec.name)) return undefined

    const hookPath = candidateScript(cfg.hookScript, cwd).find(candidate => fs.existsSync(candidate))
    if (hookPath === undefined) {
      warnOnce('missing-hook', `[branch guard] 未找到 ${cfg.hookScript}，本次放行：本机没有该仓库的分支策略`)
      return undefined
    }

    const paths = targetPaths(exec.arguments)
    if (paths.length === 0) return undefined

    const denials = []
    for (const raw of paths) {
      const absPath = path.isAbsolute(raw) ? stripExt(raw) : path.resolve(cwd, raw)
      const reason = hookVerdict(
        hookPath,
        CLAUDE_TOOL[exec.name] ?? 'Edit',
        absPath,
        cfg.timeoutMs,
        (target, error) => warnOnce(
          `error:${target}`,
          `[branch guard] ${target} 的分支检查未能完成（${error && error.message ? error.message : String(error)}），本次放行`,
        ),
      )
      if (reason !== undefined) denials.push(reason)
    }
    if (denials.length === 0) return undefined

    return {
      reason: denials.join('\n\n'),
      info: { name: 'BranchGuardError', code: 'BRANCH_GUARD_DENIED' },
    }
  })
}
