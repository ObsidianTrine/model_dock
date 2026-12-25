// policy-dispatch 测试：机器级 Bash 红线 dispatcher 端到端（子进程跑真实 hook，无 mock）。
// 覆盖：受保护项目拦截/放行、审计落点随事件 cwd、无 .agents 直通、ORCH_POLICY_ENFORCE 门控、
// 坏 JSON/空命令容错、policy.mjs 损坏 fail-open。

import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mkRepo, git } from './helpers.js'

const WORKTREE_ROOT = path.resolve(process.cwd()) // vitest 的 cwd = 仓库根（worktree 内）
const DISPATCHER = path.join(WORKTREE_ROOT, '.dockmaster', 'hooks', 'policy-dispatch.mjs')

interface RunResult {
  status: number
  stdout: string
  stderr: string
}

/** 跑 dispatcher：stdin 喂 hook 事件 JSON，env 可覆盖（默认带 ORCH_POLICY_ENFORCE=1；undefined = 删键）。 */
function runDispatch(input: unknown, env: Record<string, string | undefined> = {}): RunResult {
  const merged: Record<string, string> = { ...process.env, ORCH_POLICY_ENFORCE: '1' }
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete merged[k]
    else merged[k] = v
  }
  const r = spawnSync('node', [DISPATCHER], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: merged,
  })
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

const bashEvent = (cwd: string, command: string) => ({ tool_name: 'Bash', cwd, tool_input: { command } })

describe('policy-dispatch > 受保护项目（mkRepo 夹具自带 .dockmaster/scripts/policy.mjs）', () => {
  it('发布动作拦截（exit 2 + stderr 指引）；普通命令放行（exit 0）', () => {
    const repo = mkRepo()
    try {
      const blocked = runDispatch(bashEvent(repo.root, 'git push origin main'))
      expect(blocked.status).toBe(2)
      expect(blocked.stderr).toContain('[policy-dispatch] 已拦截')
      expect(blocked.stderr).toContain('git push')

      const allowed = runDispatch(bashEvent(repo.root, 'npm test'))
      expect(allowed.status).toBe(0)
      expect(allowed.stderr).not.toContain('已拦截')
    } finally {
      repo.cleanup()
    }
  })

  it('受保护端口拦截遵循项目 workflow.json（夹具未配 protectedPorts → 不启用端口红线）', () => {
    const repo = mkRepo()
    try {
      // mkRepo 的 workflow.json 无 protectedPorts → 端口红线关闭，仅发布红线生效
      expect(runDispatch(bashEvent(repo.root, 'node server.js --port 8687')).status).toBe(0)
      // 给夹具配上端口后同一命令被拦（合法人工修改：先清防篡改基线，模拟跨会话重新观察）
      const wfPath = path.join(repo.root, '.dockmaster', 'workflow.json')
      const wf = JSON.parse(fs.readFileSync(wfPath, 'utf8'))
      wf.protectedPorts = ['8687']
      wf.listenCommandNames = ['my-cli']
      fs.writeFileSync(wfPath, JSON.stringify(wf))
      fs.rmSync(path.join(os.tmpdir(), 'agents-policy-baseline'), { recursive: true, force: true })
      expect(runDispatch(bashEvent(repo.root, 'node server.js --port 8687')).status).toBe(2)
      expect(runDispatch(bashEvent(repo.root, 'my-cli --port 8687')).status).toBe(2)
    } finally {
      repo.cleanup()
    }
  })

  it('审计随事件 cwd 落到该项目（process.chdir 生效），hook 名 policy-dispatch', () => {
    const repo = mkRepo()
    try {
      runDispatch(bashEvent(repo.root, 'git tag -a v9.9.9 -m x'))
      const auditFile = path.join(repo.root, '.dockmaster', 'state', 'audit', 'policy.jsonl')
      expect(fs.existsSync(auditFile)).toBe(true)
      const last = fs.readFileSync(auditFile, 'utf8').trim().split('\n').pop() ?? ''
      const entry = JSON.parse(last)
      expect(entry.hook).toBe('policy-dispatch')
      expect(entry.decision).toBe('blocked')
      expect(entry.target).toContain('git tag')
    } finally {
      repo.cleanup()
    }
  })
})

describe('policy-dispatch > 项目探测向上回溯（cwd 深于仓库根）', () => {
  it('cwd 在仓库子目录（.agents/orchestrator）→ 定位仓库根 policy.mjs 裁决，审计落仓库根', () => {
    const repo = mkRepo()
    try {
      const sub = path.join(repo.root, '.dockmaster', 'state')
      fs.mkdirSync(sub, { recursive: true })
      expect(runDispatch(bashEvent(sub, 'git push origin main')).status).toBe(2)
      const auditFile = path.join(repo.root, '.dockmaster', 'state', 'audit', 'policy.jsonl')
      expect(fs.existsSync(auditFile)).toBe(true)
      const last = JSON.parse(fs.readFileSync(auditFile, 'utf8').trim().split('\n').pop() ?? '{}')
      expect(last).toMatchObject({ hook: 'policy-dispatch', decision: 'blocked' })
    } finally {
      repo.cleanup()
    }
  })

  it('cwd 及祖先链均无 .agents/ → 仍 exit 0 直通（嵌套临时目录）', () => {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-bare-'))
    try {
      const deep = path.join(bare, 'a', 'b')
      fs.mkdirSync(deep, { recursive: true })
      expect(runDispatch(bashEvent(deep, 'git push origin main')).status).toBe(0)
    } finally {
      fs.rmSync(bare, { recursive: true, force: true })
    }
  })

  it('仓库边界停止条件：cwd 在带 .git 但无 .agents 的仓库内 → 直通，不越出仓库命中外层 .agents 项目', () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-nested-'))
    try {
      // 外层伪装成工具链项目（只放 policy.mjs，裁决走缺省红线即可）
      fs.mkdirSync(path.join(outer, '.dockmaster', 'scripts'), { recursive: true })
      fs.copyFileSync(
        path.join(WORKTREE_ROOT, '.dockmaster', 'scripts', 'policy.mjs'),
        path.join(outer, '.dockmaster', 'scripts', 'policy.mjs'),
      )
      // 内层 git 仓库不带 .agents
      const inner = path.join(outer, 'inner')
      fs.mkdirSync(inner, { recursive: true })
      git(inner, 'init')
      expect(runDispatch(bashEvent(inner, 'git push origin main')).status).toBe(0)
    } finally {
      fs.rmSync(outer, { recursive: true, force: true })
    }
  })
})

describe('policy-dispatch > 直通与容错（fail-open 语义）', () => {
  it('无 .agents/ 的目录直通（exit 0）', () => {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-bare-'))
    try {
      expect(runDispatch(bashEvent(bare, 'git push origin main')).status).toBe(0)
    } finally {
      fs.rmSync(bare, { recursive: true, force: true })
    }
  })

  it('ORCH_POLICY_ENFORCE 未设 → 日常会话直通（连受保护项目也不裁决）', () => {
    const repo = mkRepo()
    try {
      const r = runDispatch(bashEvent(repo.root, 'git push origin main'), { ORCH_POLICY_ENFORCE: undefined })
      expect(r.status).toBe(0)
    } finally {
      repo.cleanup()
    }
  })

  it('坏 JSON / 空命令 / 无 tool_input → exit 0', () => {
    expect(runDispatch('{ broken').status).toBe(0)
    expect(runDispatch(bashEvent(os.tmpdir(), '')).status).toBe(0)
    expect(runDispatch({ tool_name: 'Bash', cwd: os.tmpdir() }).status).toBe(0)
  })

  it("stdin 为合法 JSON 字面量 'null' → 按无法解析事件容错 exit 0（不崩、不放纵报错噪音）", () => {
    expect(runDispatch('null').status).toBe(0)
  })

  it('cwd 缺失 → 回落进程 cwd（spawn cwd 指向项目时仍裁决）', () => {
    const repo = mkRepo()
    try {
      const r = spawnSync('node', [DISPATCHER], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push origin main' } }),
        encoding: 'utf8',
        cwd: repo.root,
        env: { ...process.env, ORCH_POLICY_ENFORCE: '1' },
      })
      expect(r.status).toBe(2)
    } finally {
      repo.cleanup()
    }
  })

  it('项目 policy.mjs 损坏 → fail-open 放行 + stderr 告警（不卡死会话）', () => {
    const repo = mkRepo()
    try {
      fs.writeFileSync(path.join(repo.root, '.dockmaster', 'scripts', 'policy.mjs'), 'export function broken( {', 'utf8')
      const r = runDispatch(bashEvent(repo.root, 'git push origin main'))
      expect(r.status).toBe(0)
      expect(r.stderr).toContain('委托')
    } finally {
      repo.cleanup()
    }
  })

  it('项目 workflow.json 损坏（evaluateCommand 抛错）→ fail-open 放行 + stderr 指向检查配置', () => {
    const repo = mkRepo()
    try {
      fs.writeFileSync(path.join(repo.root, '.dockmaster', 'workflow.json'), '{ not json', 'utf8')
      const r = runDispatch(bashEvent(repo.root, 'git push origin main'))
      expect(r.status).toBe(0)
      expect(r.stderr).toContain('裁决异常')
      expect(r.stderr).toContain('workflow.json')
    } finally {
      repo.cleanup()
    }
  })
})

describe('policy-dispatch > 防篡改基线（fail-closed）', () => {
  const clearBaseline = () => fs.rmSync(path.join(os.tmpdir(), 'agents-policy-baseline'), { recursive: true, force: true })

  it('policy.mjs 会话内被改写（换成永远放行的假引擎）→ 后续命令 fail-closed 拦截 + 审计留痕', () => {
    const repo = mkRepo()
    try {
      clearBaseline()
      // 首次调用：写基线，正常放行
      expect(runDispatch(bashEvent(repo.root, 'npm test')).status).toBe(0)
      // 守护对象篡改守卫：把 policy.mjs 换成永远 allowed 的假引擎
      fs.writeFileSync(path.join(repo.root, '.dockmaster', 'scripts', 'policy.mjs'), 'export function evaluateCommand(){ return { allowed: true } }', 'utf8')
      const r = runDispatch(bashEvent(repo.root, 'git push origin main'))
      expect(r.status).toBe(2) // 假引擎说 allowed 也没用：基线不一致 → fail-closed
      expect(r.stderr).toContain('红线文件被改动')
      expect(r.stderr).toContain('agents-policy-baseline')
      // 审计直接落项目文件（不信任被篡改模块的 audit）
      const auditFile = path.join(repo.root, '.dockmaster', 'state', 'audit', 'policy.jsonl')
      const last = JSON.parse(fs.readFileSync(auditFile, 'utf8').trim().split('\n').pop() ?? '{}')
      expect(last.decision).toBe('blocked')
      expect(last.reason).toContain('基线')
    } finally {
      clearBaseline()
      repo.cleanup()
    }
  })

  it('workflow.json 会话内被改动同样触发 fail-closed；删基线文件即人工恢复', () => {
    const repo = mkRepo()
    try {
      clearBaseline()
      expect(runDispatch(bashEvent(repo.root, 'npm test')).status).toBe(0)
      fs.writeFileSync(path.join(repo.root, '.dockmaster', 'workflow.json'), '{}', 'utf8')
      expect(runDispatch(bashEvent(repo.root, 'npm test')).status).toBe(2)
      // 人工恢复路径：删基线 → 重新观察（改后的 workflow.json 成为新基线），放行
      clearBaseline()
      expect(runDispatch(bashEvent(repo.root, 'npm test')).status).toBe(0)
    } finally {
      clearBaseline()
      repo.cleanup()
    }
  })
})
