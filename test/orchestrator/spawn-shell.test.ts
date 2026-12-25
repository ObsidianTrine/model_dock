// spawn-shell（agents-crossplatform-spawn）定向回归：
// 1) Windows .cmd 包装命令（npm/claude）的 spawn shell 分支——纯函数断言，任意 OS 可跑；
// 2) findRepoRoot 双实现统一（--git-common-dir 语义）——linked worktree 内跑真实脚本，
//    断言 queue/worktree 都锚在主仓库而非 worktree（--show-toplevel 旧行为会锚进 worktree）。

import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { buildClaudeArgs, claudeSpawnInvocation } from '../../.dockmaster/scripts/orchestrator/backends/claude-headless.mjs'
import { quoteArgsForShell, shellCommandline, shellSpawnOptions } from '../../.dockmaster/scripts/orchestrator/spawn-shell.mjs'
import { git, mkRepo } from './helpers.js'

describe('spawn-shell > shellCommandline DEP0190 整串化', () => {
  it('useShell（win32）把 cmd+args 拼整串、spawn argv 只剩命令（与 Node 内部 shell 拼行等价，消 DEP0190）；unix 原样', () => {
    expect(shellCommandline('npm', ['audit', '--json'], true)).toEqual(['npm audit --json', []])
    expect(shellCommandline('claude', ['-p', 'x y'], false)).toEqual(['claude', ['-p', 'x y']])
    // 含空格的 cmd（node 直跑桩 seam 走 process.execPath 全路径）必须整段包引号——
    // 裸拼被 cmd.exe 断在第一个空格，spawn e2e exit 1（2026-11-10 win 机实证）
    expect(shellCommandline('D:\\Program Files\\node.exe', ['exec'], true)).toEqual(['"D:\\Program Files\\node.exe" exec', []])
  })
})

describe('spawn-shell > shellSpawnOptions 平台分支', () => {
  it('win32 补 shell: true；unix 不加（sh -c 会改变进程组/信号语义，杀树依赖进程组）', () => {
    const base = { cwd: '/x', stdio: 'inherit' }
    expect(shellSpawnOptions('win32', base)).toEqual({ cwd: '/x', stdio: 'inherit', shell: true })
    expect(shellSpawnOptions('linux', base)).toEqual({ cwd: '/x', stdio: 'inherit' })
    expect(shellSpawnOptions('darwin', base)).toEqual({ cwd: '/x', stdio: 'inherit' })
    expect(shellSpawnOptions('win32')).toEqual({ shell: true })
  })
})

describe('spawn-shell > claudeSpawnInvocation 双分支', () => {
  it('win32：整串命令行（shell: true + 引号包装）+ detached 关；unix：无 shell + detached + args 原样', () => {
    const args = buildClaudeArgs({ maxTurns: 5, settingsFile: '/tmp/dir with space/settings.json' })
    const win = claudeSpawnInvocation('win32', args, { cwd: '/wt', envPatch: { TEST_TOKEN: 'tk' } })
    expect(win.options.shell).toBe(true)
    expect(win.options.detached).toBe(false)
    expect(win.options.cwd).toBe('/wt')
    expect(win.options.stdio).toEqual(['pipe', 'pipe', 'pipe'])
    expect(win.options.env).toEqual(expect.objectContaining({ TEST_TOKEN: 'tk' }))
    // DEP0190 整串化：spawn argv 只剩命令本身，引号包装后的参数并进整串
    expect(win.args).toEqual([])
    expect(win.cmd.startsWith('claude ')).toBe(true)
    // --allowedTools 的 "Bash(git add:*)" 族与 --settings 路径含空格 → 包引号（否则拼行被拆）
    expect(win.cmd).toContain('--settings "/tmp/dir with space/settings.json"')
    expect(win.cmd).toContain('"Bash(git add:*)"')

    const unix = claudeSpawnInvocation('darwin', args, { cwd: '/wt', envPatch: { TEST_TOKEN: 'tk' } })
    expect('shell' in unix.options).toBe(false)
    expect(unix.options.detached).toBe(true)
    expect(unix.args).toEqual(args)
  })

  it('quoteArgsForShell：不含空格/引号的参数原样；内部引号转义', () => {
    expect(quoteArgsForShell(['-p', 'stream-json', '--verbose'], false)).toEqual(['-p', 'stream-json', '--verbose'])
    expect(quoteArgsForShell(['a b', 'c'], true)).toEqual(['"a b"', 'c'])
    expect(quoteArgsForShell(['he"llo'], true)).toEqual(['"he\\"llo"'])
  })
})

/** 清掉测试构造的 worktree（remove + 删分支；失败吞掉——cleanup 尽力而为）。 */
function cleanupWt(repoRoot: string, wt: string, branch: string): void {
  try { git(repoRoot, `worktree remove --force "${wt}"`) } catch { /* 已不在则忽略 */ }
  try { git(repoRoot, `branch -D ${branch}`) } catch { /* 已不在则忽略 */ }
}

describe('findRepoRoot 统一 > linked worktree 内锚定主仓库根', () => {
  it('orchestrator status：queue 锚在主仓库，不落进 worktree', () => {
    const repo = mkRepo()
    const wt = path.join(repo.root, '.dockmaster', 'worktrees', 'probe-wt')
    try {
      git(repo.root, `worktree add "${wt}" -b feature/probe-wt develop`)
      const orch = path.join(repo.root, '.dockmaster', 'scripts', 'orchestrator.mjs')
      const r = spawnSync('node', [orch, 'status'], { cwd: wt, encoding: 'utf8' })
      expect(r.status).toBe(0)
      expect(fs.existsSync(path.join(repo.root, '.dockmaster', 'state', 'queue', 'pending'))).toBe(true)
      expect(fs.existsSync(path.join(wt, '.dockmaster', 'state', 'queue'))).toBe(false)
    } finally {
      cleanupWt(repo.root, wt, 'feature/probe-wt')
      repo.cleanup()
    }
  })

  it('feature-branch start：新 worktree 建在主仓库的 worktrees 目录', () => {
    const repo = mkRepo()
    const wt = path.join(repo.root, '.dockmaster', 'worktrees', 'probe-wt')
    try {
      git(repo.root, `worktree add "${wt}" -b feature/probe-wt develop`)
      const fb = path.join(repo.root, '.dockmaster', 'scripts', 'feature-branch.mjs')
      const r = spawnSync('node', [fb, 'start', 'probe-anchor'], { cwd: wt, encoding: 'utf8' })
      expect(r.status).toBe(0)
      expect(fs.existsSync(path.join(repo.root, '.dockmaster', 'worktrees', 'probe-anchor'))).toBe(true)
      expect(fs.existsSync(path.join(wt, '.dockmaster', 'worktrees', 'probe-anchor'))).toBe(false)
    } finally {
      // start 的 worktree 无提交：finish 对零提交显式失败不清场（防假合并收口），实际清场由下方 cleanupWt 完成
      spawnSync('node', [path.join(repo.root, '.dockmaster', 'scripts', 'feature-branch.mjs'), 'finish', 'probe-anchor'], {
        cwd: repo.root, encoding: 'utf8',
      })
      cleanupWt(repo.root, wt, 'feature/probe-wt')
      repo.cleanup()
    }
  })
})
