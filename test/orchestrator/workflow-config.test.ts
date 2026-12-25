// workflow-config.mjs 行为锁定：.agents 工具链的唯一项目配置入口。
// 可移植性的关键不变量——配置缺省 = 红线关闭；hook 脚本锚定 / orchestrator repoRoot 锚定。

import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { displayProjectName, expandHome, gatewayDisplayName, isNpmFamily, loadWorkflowConfig, releaseHatches, resolveTestCmd, workflowConfigPath } from '../../.dockmaster/scripts/workflow-config.mjs'

describe('workflow-config > 脚本锚定（hook 场景）', () => {
  it('无 repoRoot 参数 → 读 .agents 自身仓库的 workflow.json（本仓库已配置红线）', () => {
    const cfg = loadWorkflowConfig()
    expect(cfg.baseBranch).toBe('develop')
    expect(cfg.testCmd).toEqual(['node scripts/gate/test-gate.mjs'])
    expect(cfg.buildCmd).toBe('npm run build')
    expect(cfg.packageManager).toBe('npm')
    expect(cfg.protectedPorts).toEqual(['8687', '8890'])
    expect(cfg.corePaths).toContain('src/cli.ts')
    expect(cfg.releasePaths).toContain('.github/workflows/')
    expect(cfg.reviewNotes).toContain('8687')
    expect(cfg.envPrefix).toBe('AGENTS')
  })

  it('workflowConfigPath：repoRoot 锚定 vs 脚本锚定，同仓库时指向同一文件', () => {
    const scriptAnchored = workflowConfigPath()
    expect(scriptAnchored).toMatch(/\.agents[/\\]workflow\.json$/)
    expect(fs.existsSync(scriptAnchored)).toBe(true)
  })
})

describe('workflow-config > repoRoot 锚定（orchestrator / 临时仓库场景）', () => {
  it('显式 repoRoot → 读 <repoRoot>/.dockmaster/workflow.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-'))
    try {
      fs.mkdirSync(path.join(dir, '.dockmaster'))
      fs.writeFileSync(
        path.join(dir, '.dockmaster', 'workflow.json'),
        JSON.stringify({ baseBranch: 'trunk', testCmd: 'cargo test', protectedPorts: ['7000'] }),
      )
      const cfg = loadWorkflowConfig(dir)
      expect(cfg.baseBranch).toBe('trunk')
      expect(cfg.testCmd).toEqual(['cargo test'])
      expect(cfg.protectedPorts).toEqual(['7000'])
      // 未配置字段回落关闭缺省
      expect(cfg.buildCmd).toBeNull()
      expect(cfg.corePaths).toEqual([])
      expect(cfg.reviewNotes).toBe('')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('文件缺失 → 全部关闭缺省（红线不启用，不抛错）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-empty-'))
    try {
      const cfg = loadWorkflowConfig(dir)
      expect(cfg.baseBranch).toBeNull()
      expect(cfg.testCmd).toBeNull()
      expect(cfg.protectedPorts).toEqual([])
      expect(cfg.corePaths).toEqual([])
      expect(cfg.releasePaths).toEqual([])
      expect(cfg.envPrefix).toBe('AGENTS')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('JSON 损坏 → 抛可操作报错（阻断启动）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-bad-'))
    try {
      fs.mkdirSync(path.join(dir, '.dockmaster'))
      fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), '{ not json')
      expect(() => loadWorkflowConfig(dir)).toThrowError(/不是合法 JSON/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('envPrefix 非法值回落 AGENTS', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-env-'))
    try {
      fs.mkdirSync(path.join(dir, '.dockmaster'))
      fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify({ envPrefix: '1 bad name' }))
      expect(loadWorkflowConfig(dir).envPrefix).toBe('AGENTS')
      fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify({ envPrefix: 'MYTEAM' }))
      expect(loadWorkflowConfig(dir).envPrefix).toBe('MYTEAM')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('workflow-config > baseBranches（多基准分支保护）', () => {
  it('显式清单解析；缺省空数组（回落 main+baseBranch 推导）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-bb-'))
    try {
      fs.mkdirSync(path.join(dir, '.dockmaster'))
      fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify({ baseBranches: ['develop', 'master'] }))
      expect(loadWorkflowConfig(dir).baseBranches).toEqual(['develop', 'master'])
      fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify({}))
      expect(loadWorkflowConfig(dir).baseBranches).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('workflow-config > 可移植性派生字段（projectName/listenCommandNames/scheduleId/gatewayLogDir/version）', () => {
  function fixture(workflow: Record<string, unknown>, opts?: { packageJson?: Record<string, unknown> | null }): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-port-'))
    fs.mkdirSync(path.join(dir, '.dockmaster'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify(workflow))
    if (opts?.packageJson !== null) {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(opts?.packageJson ?? { name: 'my-app' }))
    }
    return dir
  }

  it('projectName 派生链：显式 > package.json name > 仓库目录名', () => {
    const dir = fixture({ projectName: 'My App' })
    try {
      expect(loadWorkflowConfig(dir).projectName).toBe('My App')
      fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify({}))
      expect(loadWorkflowConfig(dir).projectName).toBe('my-app') // package.json name
      fs.rmSync(path.join(dir, 'package.json'))
      expect(loadWorkflowConfig(dir).projectName).toBe(path.basename(dir)) // 目录名兜底
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('脚本锚定（无 repoRoot）也走同一条派生链（本仓库显式 projectName 优先于 package.json name）', () => {
    expect(loadWorkflowConfig().projectName).toBe('ModelDock')
  })

  it('缺省值：listenCommandNames 空、scheduleId null、gatewayLogDir null、version null', () => {
    const dir = fixture({})
    try {
      const cfg = loadWorkflowConfig(dir)
      expect(cfg.listenCommandNames).toEqual([])
      expect(cfg.scheduleId).toBeNull()
      expect(cfg.gatewayLogDir).toBeNull()
      expect(cfg.version).toBeNull()
      expect(cfg.lintCmd).toBeNull()
      expect(cfg.typecheckCmd).toBeNull()
      expect(cfg.driftThreshold).toBe(0.2)
      expect(cfg.reviewMaxTurns).toBe(30)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('显式字段解析：listenCommandNames/scheduleId/version；gatewayLogDir 展开 ~/', () => {
    const dir = fixture({ version: 1, listenCommandNames: ['foo-cli', 'bar-server'], scheduleId: 'com.example.nightly', gatewayLogDir: '~/.gw/logs' })
    try {
      const cfg = loadWorkflowConfig(dir)
      expect(cfg.version).toBe(1)
      expect(cfg.listenCommandNames).toEqual(['foo-cli', 'bar-server'])
      expect(cfg.scheduleId).toBe('com.example.nightly')
      expect(cfg.gatewayLogDir).toBe(path.join(expandHome('~'), '.gw', 'logs'))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('lintCmd/typecheckCmd/driftThreshold/reviewMaxTurns：显式值生效；非法值回落缺省', () => {
    const dir = fixture({ lintCmd: 'npm run lint', typecheckCmd: 'tsc --noEmit', driftThreshold: 0.3, reviewMaxTurns: 50 })
    try {
      const cfg = loadWorkflowConfig(dir)
      expect(cfg.lintCmd).toBe('npm run lint')
      expect(cfg.typecheckCmd).toBe('tsc --noEmit')
      expect(cfg.driftThreshold).toBe(0.3)
      expect(cfg.reviewMaxTurns).toBe(50)
      // 非法值回落：threshold 必须 0<v≤1、maxTurns 必须正整数（漂移监控不可经配置关闭）
      const wfPath = path.join(dir, '.dockmaster', 'workflow.json')
      fs.writeFileSync(wfPath, JSON.stringify({ driftThreshold: 0, reviewMaxTurns: -1 }))
      expect(loadWorkflowConfig(dir).driftThreshold).toBe(0.2)
      expect(loadWorkflowConfig(dir).reviewMaxTurns).toBe(30)
      fs.writeFileSync(wfPath, JSON.stringify({ driftThreshold: 1.5, reviewMaxTurns: 2.5 }))
      expect(loadWorkflowConfig(dir).driftThreshold).toBe(0.2)
      expect(loadWorkflowConfig(dir).reviewMaxTurns).toBe(30)
      fs.writeFileSync(wfPath, JSON.stringify({ driftThreshold: 1, reviewMaxTurns: 1 }))
      expect(loadWorkflowConfig(dir).driftThreshold).toBe(1)
      expect(loadWorkflowConfig(dir).reviewMaxTurns).toBe(1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('displayProjectName：分段首字母大写（通知标题/调度任务名展示用）', () => {
    expect(displayProjectName('modeldock')).toBe('Modeldock')
    expect(displayProjectName('ModelDock')).toBe('ModelDock')
    expect(displayProjectName('my-app')).toBe('MyApp')
    expect(displayProjectName('')).toBe('')
  })

  it('expandHome：~/ 与 ~ 展开，其余原样', () => {
    expect(expandHome('~')).toBe(os.homedir())
    expect(expandHome('~/logs')).toBe(path.join(os.homedir(), 'logs'))
    expect(expandHome('/abs/path')).toBe('/abs/path')
    expect(expandHome('')).toBe('')
  })
})

describe('workflow-config > watchdog（LLM 进展看门狗，observe/actuate 双档）', () => {
  function fixture(workflow: Record<string, unknown>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-wd-'))
    fs.mkdirSync(path.join(dir, '.dockmaster'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify(workflow))
    return dir
  }

  it('缺省 observe / everyTurns 20 / model null；未配置 watchdog 键不告警', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const dir = fixture({})
    try {
      const cfg = loadWorkflowConfig(dir)
      expect(cfg.watchdog).toEqual({ mode: 'observe', everyTurns: 20, model: null })
      expect(warn).not.toHaveBeenCalled()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      warn.mockRestore()
    }
  })

  it('合法配置生效（actuate / 自定义 everyTurns / 勘察小模型 model）', () => {
    const dir = fixture({ watchdog: { mode: 'actuate', everyTurns: 50, model: 'glm-4.5-air' } })
    try {
      expect(loadWorkflowConfig(dir).watchdog).toEqual({ mode: 'actuate', everyTurns: 50, model: 'glm-4.5-air' })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('非法值回落缺省并 console.warn 告警（可操作文案）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const dir = fixture({ watchdog: 'banana' })
    const wfPath = path.join(dir, '.dockmaster', 'workflow.json')
    try {
      expect(loadWorkflowConfig(dir).watchdog).toEqual({ mode: 'observe', everyTurns: 20, model: null })
      expect(String(warn.mock.calls[0]?.[0])).toContain('watchdog')
      warn.mockClear()
      // 非法 mode / 非法 everyTurns / 非法 model / watchdog 数组：各自回落并告警
      for (const bad of [{ mode: 'kill' }, { everyTurns: 0 }, { everyTurns: 2.5 }, { model: 42 }, ['observe']]) {
        fs.writeFileSync(wfPath, JSON.stringify({ watchdog: bad }))
        expect(loadWorkflowConfig(dir).watchdog).toEqual({ mode: 'observe', everyTurns: 20, model: null })
        expect(warn.mock.calls.length).toBeGreaterThan(0)
        warn.mockClear()
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      warn.mockRestore()
    }
  })
})

describe('workflow-config > testCmd 三形态与工具函数', () => {
  it('字符串 / 数组 / 平台映射', () => {
    expect(resolveTestCmd('npm test')).toEqual(['npm test'])
    expect(resolveTestCmd(['a', 'b'])).toEqual(['a', 'b'])
    expect(resolveTestCmd({ unix: './run.sh', win32: 'run.bat' })).toEqual([process.platform === 'win32' ? 'run.bat' : './run.sh'])
    expect(resolveTestCmd(undefined)).toBeNull()
    expect(resolveTestCmd({})).toBeNull() // 当前平台无映射 → null
  })

  it('isNpmFamily：npm 系才做 native/依赖检查', () => {
    for (const pm of ['npm', 'pnpm', 'yarn', 'bun']) expect(isNpmFamily(pm)).toBe(true)
    expect(isNpmFamily('cargo')).toBe(false)
    expect(isNpmFamily(null)).toBe(false)
    expect(isNpmFamily(undefined)).toBe(false)
  })

  it('releaseHatches：envPrefix 派生新名 + 旧项目名永远兼容', () => {
    expect(releaseHatches('AGENTS')).toEqual(['AGENTS_ALLOW_RELEASE=1', 'MODELRDOCK_ALLOW_RELEASE=1'])
    expect(releaseHatches('MYTEAM')).toEqual(['MYTEAM_ALLOW_RELEASE=1', 'MODELRDOCK_ALLOW_RELEASE=1'])
    expect(releaseHatches('')).toContain('AGENTS_ALLOW_RELEASE=1')
  })
})

describe('workflow-config > propose（舰队反馈开关，缺省关）', () => {
  function cfgOf(obj: Record<string, unknown>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-propose-'))
    try {
      fs.mkdirSync(path.join(dir, '.dockmaster'))
      fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify(obj))
      return loadWorkflowConfig(dir)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  it('缺省 feedback false / model null（行为与历史一致）；显式 true 生效；非 true 值视为 false', () => {
    expect(cfgOf({}).propose).toEqual({ feedback: false, model: null })
    expect(cfgOf({ propose: { feedback: true } }).propose).toEqual({ feedback: true, model: null })
    expect(cfgOf({ propose: { feedback: 'yes' } }).propose).toEqual({ feedback: false, model: null })
    expect(cfgOf({ propose: { other: 1 } }).propose).toEqual({ feedback: false, model: null })
  })

  it('model 键（planner 会话模型，propose/intent 共用）：合法模型名生效、非法值回落 null', () => {
    expect(cfgOf({ propose: { model: ' glm-5.3-flash ' } }).propose).toEqual({ feedback: false, model: 'glm-5.3-flash' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(cfgOf({ propose: { model: 42 } }).propose).toEqual({ feedback: false, model: null })
      expect(String(warn.mock.calls[0]?.[0])).toContain('model')
    } finally {
      warn.mockRestore()
    }
  })

  it('非法 propose 值回落缺省并 console.warn 告警（可操作文案）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(cfgOf({ propose: 'on' }).propose).toEqual({ feedback: false, model: null })
      expect(cfgOf({ propose: ['feedback'] }).propose).toEqual({ feedback: false, model: null })
      expect(String(warn.mock.calls[0]?.[0])).toContain('propose')
      expect(String(warn.mock.calls[0]?.[0])).toContain('feedback')
    } finally {
      warn.mockRestore()
    }
  })
})

describe('workflow-config > weatherHold（风暴闸，含 upstream 上游海况子键）', () => {
  function cfgOf(obj: Record<string, unknown>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-wh-'))
    try {
      fs.mkdirSync(path.join(dir, '.dockmaster'))
      fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify(obj))
      return loadWorkflowConfig(dir)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  it('未配 = null；配置了基础键 = { threshold, windowMinutes }', () => {
    expect(cfgOf({}).weatherHold).toBeNull()
    expect(cfgOf({ weatherHold: { threshold: 5 } }).weatherHold).toEqual({ threshold: 5, windowMinutes: 60 })
  })

  it('upstream 子键：合法解析（windowMinutes 缺省 15，source 缺省 metrics）；非法/缺 threshold 回落不启用', () => {
    expect(cfgOf({ weatherHold: { threshold: 3, upstream: { threshold: 8 } } }).weatherHold).toEqual({
      threshold: 3,
      windowMinutes: 60,
      upstream: { threshold: 8, windowMinutes: 15, source: 'metrics' },
    })
    expect(cfgOf({ weatherHold: { threshold: 3, upstream: { threshold: 2, windowMinutes: 30 } } }).weatherHold.upstream).toEqual({
      threshold: 2,
      windowMinutes: 30,
      source: 'metrics',
    })
    expect(cfgOf({ weatherHold: { threshold: 3, upstream: { threshold: 2, source: 'log' } } }).weatherHold.upstream.source).toBe('log')
    // 非法 source 回落缺省 metrics（告警走 stderr，不影响解析）
    expect(cfgOf({ weatherHold: { threshold: 3, upstream: { threshold: 2, source: 'rss' } } }).weatherHold.upstream.source).toBe('metrics')
    // 缺 threshold / 非对象 / 非正整数 → 不启用 upstream（基础键照常）
    expect(cfgOf({ weatherHold: { threshold: 3, upstream: {} } }).weatherHold.upstream).toBeUndefined()
    expect(cfgOf({ weatherHold: { threshold: 3, upstream: 'storm' } }).weatherHold.upstream).toBeUndefined()
    expect(cfgOf({ weatherHold: { threshold: 3, upstream: { threshold: -1 } } }).weatherHold.upstream).toBeUndefined()
  })

  it('enabled 子键（2026-11-04 海况数据面）：缺省 true；显式 false = 关闭（null）；非法值忽略', () => {
    expect(cfgOf({ weatherHold: { enabled: true, threshold: 5 } }).weatherHold).toEqual({ threshold: 5, windowMinutes: 60 })
    expect(cfgOf({ weatherHold: { enabled: false, threshold: 5 } }).weatherHold).toBeNull()
    // 非法 enabled（非布尔）→ 忽略该键，风暴闸照常启用
    expect(cfgOf({ weatherHold: { enabled: 'yes', threshold: 5 } }).weatherHold).toEqual({ threshold: 5, windowMinutes: 60 })
  })
})

describe('workflow-config > upstream（上游管线：specAutoBuild 预授权档 + autoPipeline watch/nightly 下沉档，缺省关）', () => {
  function cfgOf(obj: Record<string, unknown>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-upstream-'))
    try {
      fs.mkdirSync(path.join(dir, '.dockmaster'))
      fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify(obj))
      return loadWorkflowConfig(dir)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  const AP_DEFAULT = { enabled: false, researchPerCycle: 2, specPerCycle: 1 }

  it('未配 = 缺省关（spec 落盘即停等人审，行为与历史一致）；显式 true / false 生效', () => {
    expect(cfgOf({}).upstream).toEqual({ specAutoBuild: { enabled: false }, autoPipeline: AP_DEFAULT })
    expect(cfgOf({ upstream: { specAutoBuild: { enabled: true } } }).upstream).toEqual({ specAutoBuild: { enabled: true }, autoPipeline: AP_DEFAULT })
    expect(cfgOf({ upstream: { specAutoBuild: { enabled: false } } }).upstream).toEqual({ specAutoBuild: { enabled: false }, autoPipeline: AP_DEFAULT })
    // upstream 键合法：不再进未知顶层键告警（拼写错误防线白名单）
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      cfgOf({ upstream: { specAutoBuild: { enabled: true } } })
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('未知顶层键'))).toHaveLength(0)
    } finally {
      warn.mockRestore()
    }
  })

  it('autoPipeline：缺省关 = watch/nightly 行为与历史一致；enabled/配额键显式合法值生效', () => {
    expect(cfgOf({ upstream: { autoPipeline: { enabled: true } } }).upstream?.autoPipeline).toEqual({ enabled: true, researchPerCycle: 2, specPerCycle: 1 })
    expect(cfgOf({ upstream: { autoPipeline: { enabled: true, researchPerCycle: 3, specPerCycle: 2 } } }).upstream?.autoPipeline).toEqual({
      enabled: true,
      researchPerCycle: 3,
      specPerCycle: 2,
    })
    expect(cfgOf({ upstream: { autoPipeline: { enabled: false } } }).upstream?.autoPipeline).toEqual(AP_DEFAULT)
  })

  it('autoPipeline 非法形态逐键回落：非对象子键整体缺省 / 非布尔 enabled / 非正整数配额（单键回落不牵连合法键）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(cfgOf({ upstream: { autoPipeline: 'on' } }).upstream?.autoPipeline).toEqual(AP_DEFAULT)
      expect(cfgOf({ upstream: { autoPipeline: { enabled: 'yes' } } }).upstream?.autoPipeline).toEqual(AP_DEFAULT)
      // 非法配额键回落缺省值，enabled 照常生效（逐键回落）
      expect(cfgOf({ upstream: { autoPipeline: { enabled: true, researchPerCycle: 0, specPerCycle: -1 } } }).upstream?.autoPipeline).toEqual({
        enabled: true,
        researchPerCycle: 2,
        specPerCycle: 1,
      })
      expect(cfgOf({ upstream: { autoPipeline: { enabled: true, researchPerCycle: 'many' } } }).upstream?.autoPipeline).toEqual({
        enabled: true,
        researchPerCycle: 2,
        specPerCycle: 1,
      })
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('upstream.autoPipeline')).length).toBeGreaterThanOrEqual(5)
    } finally {
      warn.mockRestore()
    }
  })

  it('非法形态回落缺省关：非对象 upstream / 非对象 specAutoBuild / 非布尔 enabled', () => {
    expect(cfgOf({ upstream: 'x' }).upstream).toEqual({ specAutoBuild: { enabled: false }, autoPipeline: AP_DEFAULT })
    expect(cfgOf({ upstream: { specAutoBuild: 'on' } }).upstream).toEqual({ specAutoBuild: { enabled: false }, autoPipeline: AP_DEFAULT })
    expect(cfgOf({ upstream: { specAutoBuild: { enabled: 'yes' } } }).upstream).toEqual({ specAutoBuild: { enabled: false }, autoPipeline: AP_DEFAULT })
  })
})

describe('workflow-config > spec（工业级设计开关 spec.industrialDesign，缺省关）', () => {
  function cfgOf(obj: Record<string, unknown>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-spec-'))
    fs.mkdirSync(path.join(dir, '.dockmaster'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify(obj))
    try {
      return loadWorkflowConfig(dir)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  it('缺省 false = 行为与历史一致；显式 true 生效；spec 键合法不进未知顶层键告警', () => {
    expect(cfgOf({}).spec).toEqual({ industrialDesign: false })
    expect(cfgOf({ spec: { industrialDesign: true } }).spec).toEqual({ industrialDesign: true })
    expect(cfgOf({ spec: { industrialDesign: false } }).spec).toEqual({ industrialDesign: false })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      cfgOf({ spec: { industrialDesign: true } })
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('未知顶层键'))).toHaveLength(0)
    } finally {
      warn.mockRestore()
    }
  })

  it('非法形态回落缺省关：非对象 spec / 非布尔 industrialDesign', () => {
    expect(cfgOf({ spec: 'on' }).spec).toEqual({ industrialDesign: false })
    expect(cfgOf({ spec: { industrialDesign: 'yes' } }).spec).toEqual({ industrialDesign: false })
  })
})

describe('workflow-config > B11 常量收口新键（gateTimeoutMinutes/retryWaitBaseMs/scheduling/drift 告警）', () => {
  function fixture(workflow: Record<string, unknown>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-b11-'))
    fs.mkdirSync(path.join(dir, '.dockmaster'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify(workflow))
    return dir
  }

  it('缺省值 = 现状行为零变化：gateTimeoutMinutes 20 / retryWaitBaseMs 60000 / scheduling.maxWorkers 1', () => {
    const dir = fixture({})
    try {
      const cfg = loadWorkflowConfig(dir)
      expect(cfg.gateTimeoutMinutes).toBe(20)
      expect(cfg.retryWaitBaseMs).toBe(60_000)
      expect(cfg.scheduling).toEqual({ maxWorkers: 1 })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('显式值生效：门禁超时 / 重试基值 / 并发上限', () => {
    const dir = fixture({ gateTimeoutMinutes: 45, retryWaitBaseMs: 5000, scheduling: { maxWorkers: 2 } })
    try {
      const cfg = loadWorkflowConfig(dir)
      expect(cfg.gateTimeoutMinutes).toBe(45)
      expect(cfg.retryWaitBaseMs).toBe(5000)
      expect(cfg.scheduling).toEqual({ maxWorkers: 2 })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('非法值回落缺省并 console.warn（键缺失不告警）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // 键缺失：零告警
      const dir = fixture({})
      loadWorkflowConfig(dir)
      fs.rmSync(dir, { recursive: true, force: true })
      expect(warn).not.toHaveBeenCalled()
      // 显式非法：回落 + 告警（可操作文案点名键名）
      for (const patch of [
        { gateTimeoutMinutes: 0 },
        { gateTimeoutMinutes: -3 },
        { gateTimeoutMinutes: 2.5 },
        { retryWaitBaseMs: -1 },
        { retryWaitBaseMs: 1.5 },
        { scheduling: { maxWorkers: 0 } },
        { scheduling: { maxWorkers: 'many' } },
        { scheduling: 'parallel' },
      ]) {
        const d = fixture(patch)
        try {
          loadWorkflowConfig(d)
        } finally {
          fs.rmSync(d, { recursive: true, force: true })
        }
      }
      const warned = warn.mock.calls.map((c) => String(c[0]))
      expect(warned.some((w) => w.includes('gateTimeoutMinutes'))).toBe(true)
      expect(warned.some((w) => w.includes('retryWaitBaseMs'))).toBe(true)
      expect(warned.some((w) => w.includes('scheduling'))).toBe(true)
      // 每次非法配置后缺省值兜底
      const d2 = fixture({ scheduling: { maxWorkers: 0 } })
      try {
        expect(loadWorkflowConfig(d2).scheduling).toEqual({ maxWorkers: 1 })
        expect(loadWorkflowConfig(d2).gateTimeoutMinutes).toBe(20)
        expect(loadWorkflowConfig(d2).retryWaitBaseMs).toBe(60_000)
      } finally {
        fs.rmSync(d2, { recursive: true, force: true })
      }
    } finally {
      warn.mockRestore()
    }
  })

  it('driftThreshold 显式非法（0/false）→ 拒绝生效回落 0.2 且 console.warn 报错（可调不可关）；键缺失不告警', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const d = fixture({ driftThreshold: false })
      try {
        expect(loadWorkflowConfig(d).driftThreshold).toBe(0.2)
      } finally {
        fs.rmSync(d, { recursive: true, force: true })
      }
      expect(warn.mock.calls.some((c) => String(c[0]).includes('driftThreshold'))).toBe(true)
      warn.mockClear()
      const d2 = fixture({})
      try {
        expect(loadWorkflowConfig(d2).driftThreshold).toBe(0.2)
      } finally {
        fs.rmSync(d2, { recursive: true, force: true })
      }
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('PROMPT_FILE_THRESHOLD_CHARS = 20000（D17 大 prompt 落文件阈值，低于 zcode argv 30k 上限）', async () => {
    const mod = await import('../../.dockmaster/scripts/workflow-config.mjs')
    expect(mod.PROMPT_FILE_THRESHOLD_CHARS).toBe(20_000)
  })
})

describe('workflow-config > configGuard / draftsGc / scanAutoFix（B7/B9/B10 新键，缺省安全）', () => {
  function cfgOf(obj: Record<string, unknown>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-guard-'))
    try {
      fs.mkdirSync(path.join(dir, '.dockmaster'))
      fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify(obj))
      return loadWorkflowConfig(dir)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  it('缺省全开：configGuard.enabled=true / draftsGc={autoSupersede:true,archiveDays:30,maxAgeDays:14} / scanAutoFix.enabled=true', () => {
    expect(cfgOf({}).configGuard).toEqual({ enabled: true })
    expect(cfgOf({}).draftsGc).toEqual({ autoSupersede: true, archiveDays: 30, maxAgeDays: 14 })
    expect(cfgOf({}).scanAutoFix).toEqual({ enabled: true })
  })

  it('显式值生效（enabled=false 关闭 / archiveDays、maxAgeDays 自定义）', () => {
    expect(cfgOf({ configGuard: { enabled: false } }).configGuard).toEqual({ enabled: false })
    expect(cfgOf({ draftsGc: { autoSupersede: false, archiveDays: 7, maxAgeDays: 3 } }).draftsGc).toEqual({ autoSupersede: false, archiveDays: 7, maxAgeDays: 3 })
    expect(cfgOf({ scanAutoFix: { enabled: false } }).scanAutoFix).toEqual({ enabled: false })
  })

  it('非法值回落缺省并 console.warn（键缺失不告警）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(cfgOf({ configGuard: 'on' }).configGuard).toEqual({ enabled: true })
      expect(cfgOf({ configGuard: { enabled: 'yes' } }).configGuard).toEqual({ enabled: true })
      expect(cfgOf({ draftsGc: 'x' }).draftsGc).toEqual({ autoSupersede: true, archiveDays: 30, maxAgeDays: 14 })
      expect(cfgOf({ draftsGc: { archiveDays: 0, maxAgeDays: -1 } }).draftsGc).toEqual({ autoSupersede: true, archiveDays: 30, maxAgeDays: 14 })
      expect(cfgOf({ scanAutoFix: { enabled: 1 } }).scanAutoFix).toEqual({ enabled: true })
      expect(warn.mock.calls.length).toBeGreaterThanOrEqual(6)
      expect(String(warn.mock.calls[0]?.[0])).toContain('configGuard')
      warn.mockClear()
      // 键缺失 = 沿用缺省且不告警
      expect(cfgOf({ configGuard: {}, draftsGc: { archiveDays: 14, maxAgeDays: 7 }, scanAutoFix: {} }).draftsGc).toEqual({ autoSupersede: true, archiveDays: 14, maxAgeDays: 7 })
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('notify.signSecretService：显式服务名生效，缺省 null（C13 出站签名可选配置）', () => {
    expect(cfgOf({}).notify.signSecretService).toBeNull()
    expect(cfgOf({ notify: { signSecretService: 'modeldock-orch-feishu-sign' } }).notify.signSecretService).toBe('modeldock-orch-feishu-sign')
    expect(cfgOf({ notify: { signSecretService: '   ' } }).notify.signSecretService).toBeNull()
  })

  it('notify.digest.quietWindowSec 三态：缺省 60 / 显式 0 = 无静默窗 / 非法回落 60 并 warn（2026-11-10 修复 0 被当缺省）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(cfgOf({}).notify.digest).toEqual({ enabled: false, quietWindowSec: 60 }) // 缺省 60
      expect(cfgOf({ notify: { digest: { enabled: true, quietWindowSec: 0 } } }).notify.digest).toEqual({ enabled: true, quietWindowSec: 0 }) // 显式 0 = 真无静默窗
      expect(cfgOf({ notify: { digest: { quietWindowSec: 3600 } } }).notify.digest.quietWindowSec).toBe(3600)
      // 非法（负数/非整数/超上限/类型错）→ 回落 60 且告警
      for (const bad of [-1, 1.5, 4000, 'x']) {
        warn.mockClear()
        expect(cfgOf({ notify: { digest: { quietWindowSec: bad } } }).notify.digest.quietWindowSec).toBe(60)
        expect(warn.mock.calls.some((c) => String(c[0]).includes('quietWindowSec'))).toBe(true)
      }
      // digest 整体类型错 → 回落缺省
      expect(cfgOf({ notify: { digest: 'on' } }).notify.digest).toEqual({ enabled: false, quietWindowSec: 60 })
    } finally {
      warn.mockRestore()
    }
  })
})

describe('workflow-config > research.notify（调研/复核判定推送开关，P1 吞键修复）', () => {
  function cfgOf(research: Record<string, unknown>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-rnotify-'))
    try {
      fs.mkdirSync(path.join(dir, '.dockmaster'))
      fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify({ research }))
      return loadWorkflowConfig(dir)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  it('boolean 生效：notify=false 消费后 research.notify===false（orchestrator 6 个消费点 cfg.research?.notify !== false 据此关推送）', () => {
    expect(cfgOf({ notify: false }).research).toEqual({ notify: false })
    expect(cfgOf({ notify: true }).research).toEqual({ notify: true })
    expect(cfgOf({ notify: false, model: 'glm-5.3-flash' }).research).toEqual({ model: 'glm-5.3-flash', notify: false })
  })

  it('不配置 = 不产出该键（消费点 !== false 缺省开，现行为不变）', () => {
    expect(cfgOf({}).research).toEqual({})
    expect(cfgOf({ model: 'glm-5.3-flash', maxDims: 3 }).research?.notify).toBeUndefined()
  })

  it('非 boolean console.warn 报错并忽略（回落缺省开），不阻断其他键', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      for (const bad of ['off', 0, null]) {
        const cfg = cfgOf({ notify: bad, model: 'glm-5.3-flash' })
        expect(cfg.research?.notify).toBeUndefined()
        expect(cfg.research?.model).toBe('glm-5.3-flash')
        expect(warn.mock.calls.some((args) => String(args[0]).includes('research.notify'))).toBe(true)
        warn.mockClear()
      }
    } finally {
      warn.mockRestore()
    }
  })
})

describe('workflow-config > 本仓 workflow.json 文件卫生', () => {
  it('文件以单个换行结尾（a002e17 曾丢尾换行——POSIX 文本文件口径，防 diff「\\ No newline」噪音）', () => {
    const raw = fs.readFileSync(workflowConfigPath()) // 脚本锚定 = 本仓（worktree 内即 worktree 的文件）
    expect(raw.length).toBeGreaterThan(0)
    expect(raw.subarray(-1).toString('utf8')).toBe('\n')
    expect(raw.subarray(-2).toString('utf8')).not.toBe('\n\n')
  })
})

describe('workflow-config > obs（网关观测适配器契约，卡 4 可移植收口）+ release.sectionLang', () => {
  function fixture2(workflow: Record<string, unknown>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-obs-'))
    fs.mkdirSync(path.join(dir, '.dockmaster'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify(workflow))
    return dir
  }

  it('键缺失 = 观测全关（apiPrefix/adminHeader/homeDir null、homeEnvs 空、displayName null）', () => {
    const dir = fixture2({ baseBranch: 'main' })
    try {
      const cfg = loadWorkflowConfig(dir)
      expect(cfg.obs).toEqual({ apiPrefix: null, adminHeader: null, homeDir: null, homeEnvs: [], displayName: null })
      expect(gatewayDisplayName(cfg)).toBe('网关') // 文案通称，不点名任何产品
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('全形配置逐字段生效；displayName 进文案（消费者 #0 形态）', () => {
    const dir = fixture2({
      obs: { apiPrefix: '/_gw', adminHeader: 'x-gw-admin', homeDir: '.mygw', homeEnvs: ['MYGW_FAKE_HOME', 'MYGW_HOME'], displayName: 'MyGW' },
    })
    try {
      const cfg = loadWorkflowConfig(dir)
      expect(cfg.obs).toEqual({ apiPrefix: '/_gw', adminHeader: 'x-gw-admin', homeDir: '.mygw', homeEnvs: ['MYGW_FAKE_HOME', 'MYGW_HOME'], displayName: 'MyGW' })
      expect(gatewayDisplayName(cfg)).toBe('MyGW')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('apiPrefix 尾斜杠归一；非法值逐字段 warn + 回落未配置（不拖垮其他字段）', () => {
    const dir = fixture2({ obs: { apiPrefix: '/_gw/', adminHeader: 'has space', homeDir: 'a/b', homeEnvs: 'nope', displayName: '' } })
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const cfg = loadWorkflowConfig(dir)
        expect(cfg.obs).toEqual({ apiPrefix: '/_gw', adminHeader: null, homeDir: null, homeEnvs: [], displayName: null })
        expect(warn).toHaveBeenCalledTimes(4) // adminHeader/homeDir/homeEnvs/displayName 各一条
        expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(expect.arrayContaining([
          expect.stringContaining('obs.adminHeader'),
          expect.stringContaining('obs.homeDir'),
          expect.stringContaining('obs.homeEnvs'),
          expect.stringContaining('obs.displayName'),
        ]))
      } finally {
        warn.mockRestore()
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('obs 整节非法（字符串/数组）→ warn + 全关；homeEnvs 剔除非法条目保留合法项', () => {
    const dir = fixture2({ obs: 'gateway' })
    const dir2 = fixture2({ obs: { homeEnvs: ['OK_ENV', 'bad name'] } })
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        expect(loadWorkflowConfig(dir).obs.apiPrefix).toBeNull()
        expect(warn).toHaveBeenCalledTimes(1)
        const cfg2 = loadWorkflowConfig(dir2)
        expect(cfg2.obs.homeEnvs).toEqual(['OK_ENV'])
        expect(warn.mock.calls.map((c) => String(c[0])).some((t) => t.includes('obs.homeEnvs'))).toBe(true)
      } finally {
        warn.mockRestore()
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(dir2, { recursive: true, force: true })
    }
  })

  it('release.sectionLang：缺省/en/unreleased/字面词；非法值 warn 回落中文缺省', () => {
    const dir = fixture2({})
    const dir2 = fixture2({ release: { sectionLang: 'en' } })
    const dir3 = fixture2({ release: { sectionLang: '未发布' } })
    const dir4 = fixture2({ release: { sectionLang: ' forthcoming ' } })
    const dir5 = fixture2({ release: { sectionLang: 42 } })
    const dirs = [dir, dir2, dir3, dir4, dir5]
    try {
      expect(loadWorkflowConfig(dir).release.sectionLang).toBeNull() // 缺省 = 中文段头现状
      expect(loadWorkflowConfig(dir2).release.sectionLang).toBe('unreleased')
      expect(loadWorkflowConfig(dir3).release.sectionLang).toBeNull() // 'zh' 同缺省
      expect(loadWorkflowConfig(dir4).release.sectionLang).toBe('forthcoming') // 字面段头词
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        expect(loadWorkflowConfig(dir5).release.sectionLang).toBeNull()
        expect(warn).toHaveBeenCalledTimes(1)
      } finally {
        warn.mockRestore()
      }
    } finally {
      for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
    }
  })

  it('本仓（消费者 #0）：obs 与生产 workflow.json 同形、displayName=ModelDock', () => {
    const cfg = loadWorkflowConfig()
    expect(cfg.obs).toEqual({
      apiPrefix: '/_modeldock',
      adminHeader: 'x-modeldock-admin',
      homeDir: '.modeldock',
      homeEnvs: ['MODELRDOCK_FAKE_HOME', 'MODELRDOCK_HOME'],
      displayName: 'ModelDock',
    })
    expect(gatewayDisplayName(cfg)).toBe('ModelDock')
  })
})

describe('workflow-config > 未知顶层键告警（拼写错误防线，2026-11-05 审查项）', () => {
  function writeCfg(obj: Record<string, unknown>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-unknown-'))
    fs.mkdirSync(path.join(dir, '.dockmaster'))
    fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify(obj))
    return dir
  }

  it('未知顶层键：单次 load 恰好一条 console.warn，列出全部未知键名', () => {
    const dir = writeCfg({ baseBranch: 'main', workerBakend: 'claude-headless', AutoPilot: { enabled: true } })
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const cfg = loadWorkflowConfig(dir)
        expect(cfg.baseBranch).toBe('main') // 合法键照常生效，告警不阻断
        const msgs = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('未知顶层键'))
        expect(msgs).toHaveLength(1)
        expect(msgs[0]).toContain('workerBakend')
        expect(msgs[0]).toContain('AutoPilot')
      } finally {
        warn.mockRestore()
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('合法顶层键（含外部消费者 setupCmd/scan 与 spec 开关键）：零告警', () => {
    const dir = writeCfg({
      baseBranch: 'main',
      testCmd: 'make test',
      setupCmd: 'make deps', // feature-branch.mjs 消费（loadWorkflowConfig 不读，但属合法键）
      scan: { smartFilter: true }, // eventfilter.mjs readScanConfig 消费
      worker: { backend: 'claude-headless' },
      weatherHold: { threshold: 3, windowMinutes: 60 },
      spec: { industrialDesign: true }, // spec planner 工业级设计开关（2026-11-22 船东授权）
    })
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const cfg = loadWorkflowConfig(dir)
        expect(warn).not.toHaveBeenCalled()
        expect(cfg.spec.industrialDesign).toBe(true)
      } finally {
        warn.mockRestore()
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('文件缺失：raw 为空，不告警', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-missing-'))
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        loadWorkflowConfig(dir)
        expect(warn).not.toHaveBeenCalled()
      } finally {
        warn.mockRestore()
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
