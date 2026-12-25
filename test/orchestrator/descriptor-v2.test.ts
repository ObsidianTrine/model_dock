// descriptor v2（可移植描述符键，2026-12-05）测试：layout 解析 / onboardingDocs 降级守卫 /
// knownIssuesDoc 账本红线条件注入 / buildCmd 纪律层注入 / pushReviewNotes 纪律归键。
// 回归红线：ModelDock 形态（AGENTS.md 在场 + 各键已配）与历史逐字节一致。

import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveLayout, pathUnderRoots, hasCodeExt, LEGACY_LAYOUT } from '../../.dockmaster/scripts/orchestrator/layout.mjs'
import { loadWorkflowConfig } from '../../.dockmaster/scripts/workflow-config.mjs'
import {
  buildWorkerPrompt,
  buildPlannerPrompt,
  buildProposePrompt,
  buildSpecPrompt,
  buildResearchPrompt,
  buildVerifierPrompt,
  buildArbitrationPrompt,
  buildResearchDimsPrompt,
  buildPushReviewPrompt,
} from '../../.dockmaster/scripts/orchestrator/prompt.mjs'
import { mkRepo } from './helpers.js'

/** 临时目录当 repoRoot：无 workflow.json → 全缺省（onboardingDocs 回落 AGENTS.md）。 */
function bareDir(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desc-v2-'))
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), text)
  }
  return dir
}

describe('layout 解析（resolveLayout / pathUnderRoots / hasCodeExt）', () => {
  it('缺省回落 node-ts 历史形态（老项目零配置零行为变化）', () => {
    expect(resolveLayout(undefined)).toEqual(LEGACY_LAYOUT)
    expect(resolveLayout(null)).toEqual(LEGACY_LAYOUT)
    expect(resolveLayout('not-an-object')).toEqual(LEGACY_LAYOUT)
  })

  it('Python 形态覆盖：tests/ 测试根 + .py 扩展 + # 注释', () => {
    const l = resolveLayout({ testRoots: ['tests/'], codeExts: ['.py'], commentSyntax: ['#'] })
    expect(l.codeRoots).toEqual(['src/'])
    expect(l.testRoots).toEqual(['tests/'])
    expect(l.codeExts).toEqual(['.py'])
    expect(l.commentSyntax).toEqual(['#'])
  })

  it('非法条目静默丢弃、合法条目保留（同键混装）', () => {
    const l = resolveLayout({ codeRoots: ['src/', 42, '', 'lib/'], codeExts: ['cpp', '.hpp'] })
    expect(l.codeRoots).toEqual(['src/', 'lib/'])
    expect(l.codeExts).toEqual(['.cpp', '.hpp'])
  })

  it('pathUnderRoots：目录前缀匹配（src 与 src/ 等价、深度命中、跨平台分隔符）', () => {
    expect(pathUnderRoots('src/a/b.py', ['src/'])).toBe(true)
    expect(pathUnderRoots('src', ['src/'])).toBe(true)
    expect(pathUnderRoots('srcx/a.py', ['src/'])).toBe(false) // 前缀段匹配，不是字符串前缀
    expect(pathUnderRoots('tests/t.py', ['tests/'])).toBe(true)
    expect(pathUnderRoots('a/b.py', [])).toBe(false)
    expect(pathUnderRoots('lib\\a\\b.py', ['lib/'])).toBe(true) // win 反斜杠归一
    expect(hasCodeExt('x/y/main.CC', ['.cc'])).toBe(true)
    expect(hasCodeExt('x/y/main.py', ['.py'])).toBe(true)
    expect(hasCodeExt('x/y/main.py', ['.cpp'])).toBe(false)
  })
})

describe('workflow-config descriptor v2 键解析', () => {
  it('缺省：layout=legacy、onboardingDocs=[AGENTS.md]、knownIssuesDoc=null、securityScan=npm audit', () => {
    const repo = bareDir()
    const cfg = loadWorkflowConfig(repo)
    expect(cfg.layout).toEqual(LEGACY_LAYOUT)
    expect(cfg.onboardingDocs).toEqual(['AGENTS.md'])
    expect(cfg.knownIssuesDoc).toBeNull()
    expect(cfg.productPaths).toEqual([])
    expect(cfg.pushReviewNotes).toEqual([])
    expect(cfg.securityScan).toEqual({ cmd: null, format: 'npm-audit' })
    expect(cfg.ci).toEqual({ workflowName: 'test' })
  })

  it('显式配置全链生效（python 形态 + pip-audit + CI 名）', () => {
    const repo = bareDir()
    fs.mkdirSync(path.join(repo, '.dockmaster'), { recursive: true })
    fs.writeFileSync(
      path.join(repo, '.dockmaster', 'workflow.json'),
      JSON.stringify({
        layout: { testRoots: ['tests/'], codeExts: ['.py'], commentSyntax: ['#'] },
        onboardingDocs: ['CONTRIBUTING.md'],
        knownIssuesDoc: 'BUGS.md',
        productPaths: ['myapp/'],
        pushReviewNotes: ['自定义红线 A'],
        securityScan: { cmd: 'pip-audit -f json', format: 'pip-audit' },
        ci: { workflowName: 'ci' },
      }),
    )
    const cfg = loadWorkflowConfig(repo)
    expect(cfg.layout.testRoots).toEqual(['tests/'])
    expect(cfg.onboardingDocs).toEqual(['CONTRIBUTING.md'])
    expect(cfg.knownIssuesDoc).toBe('BUGS.md')
    expect(cfg.productPaths).toEqual(['myapp/'])
    expect(cfg.pushReviewNotes).toEqual(['自定义红线 A'])
    expect(cfg.securityScan).toEqual({ cmd: 'pip-audit -f json', format: 'pip-audit' })
    expect(cfg.ci).toEqual({ workflowName: 'ci' })
  })
})

describe('onboardingDocs 降级守卫（可移植红线：无 AGENTS.md 不崩）', () => {
  const HEAD = '# 系统层：仓库约定'

  it('无任何约定文档：8 类 prompt 全部可构建，注入 reviewNotes 红线降级文案', () => {
    const repo = bareDir()
    const worker = buildWorkerPrompt({ meta: { id: 't', type: 'bugfix', workflows: [] }, body: { goal: 'g', acceptance: '- 测试全绿' } } as never, { repoRoot: repo, worktreePath: repo, playbooksDir: repo })
    expect(worker).toContain(HEAD)
    expect(worker).toContain('本仓库未提供约定文档')
    // planner 家族 7 处同源守卫（任一裸读都会 ENOENT——这是 2026-12-05 修复的致命缺陷）
    expect(() => buildPlannerPrompt('修一个问题', repo)).not.toThrow()
    expect(() => buildProposePrompt({ goals: 'g', signals: '', queueSummary: '', maxCards: 2, repoRoot: repo })).not.toThrow()
    expect(() => buildSpecPrompt('做一件事', repo)).not.toThrow()
    expect(() => buildResearchPrompt('查一个问题', repo)).not.toThrow()
    expect(() => buildVerifierPrompt('brief 正文', '来源快照', repo)).not.toThrow()
    expect(() => buildArbitrationPrompt([{ claim: 'c', note: 'n' }], '快照', repo)).not.toThrow()
    expect(() => buildResearchDimsPrompt('提案目标', repo)).not.toThrow()
    const planner = buildPlannerPrompt('修一个问题', repo)
    expect(planner).toContain('reviewNotes 未配置') // 降级说明缺省态如实呈现
  })

  it('reviewNotes 配置时降级文案带上红线原文', () => {
    const repo = bareDir({ '.dockmaster/workflow.json': JSON.stringify({ reviewNotes: '不许绕过 build 系统' }) })
    const planner = buildPlannerPrompt('修一个问题', repo)
    expect(planner).toContain('不许绕过 build 系统')
  })

  it('onboardingDocs 多文档：分节注入且 label 串接', () => {
    const repo = bareDir({
      '.dockmaster/workflow.json': JSON.stringify({ onboardingDocs: ['AGENTS.md', 'CONTRIBUTING.md'] }),
      'AGENTS.md': '# AGENTS\n\n约定 A。\n',
      'CONTRIBUTING.md': '# CONTRIBUTING\n\n约定 B。\n',
    })
    const planner = buildPlannerPrompt('修一个问题', repo)
    expect(planner).toContain('AGENTS.md + CONTRIBUTING.md')
    expect(planner).toContain('## AGENTS.md')
    expect(planner).toContain('## CONTRIBUTING.md')
    expect(planner).toContain('约定 B。')
  })

  it('夹具形态（mkRepo：AGENTS.md 在场）与历史逐字节一致——label=AGENTS.md、正文直出', () => {
    const repo = mkRepo()
    try {
      const planner = buildPlannerPrompt('修一个问题', repo.root)
      expect(planner).toContain('# 系统层：仓库约定（AGENTS.md，必须遵守其中的工程约定与红线）')
      expect(planner).toContain('# 测试仓库 AGENTS')
    } finally {
      repo.cleanup()
    }
  })
})

describe('knownIssuesDoc 账本红线条件注入', () => {
  it('配置（夹具同生产）：planner 第 6 位 / propose 第 9 位注入，后续编号不变（回归红线）', () => {
    const repo = mkRepo() // 夹具 knownIssuesDoc = docs/ops/known-issues.md
    try {
      const planner = buildPlannerPrompt('修一个问题', repo.root)
      expect(planner).toContain('6. docs/ops/known-issues.md 是已知问题账本')
      expect(planner).toContain('7. 背景段第一行必须是用户原始需求逐字原文')
      const propose = buildProposePrompt({ goals: 'g', signals: '', queueSummary: '', maxCards: 2, repoRoot: repo.root })
      expect(propose).toContain('9. docs/ops/known-issues.md 是已知问题账本')
      expect(propose).toContain('10. 背景段第一行必须是所对齐目标面/信号条目的逐字原文')
    } finally {
      repo.cleanup()
    }
  })

  it('未配置：账本条目缺席，后续条目顺延重编号（不再引用不存在的账本）', () => {
    const repo = bareDir({ 'AGENTS.md': '# A\n' })
    const planner = buildPlannerPrompt('修一个问题', repo)
    expect(planner).not.toContain('已知问题账本')
    expect(planner).toContain('6. 背景段第一行必须是用户原始需求逐字原文')
    expect(planner).toContain('7. 围栏外只允许一句话概述')
  })
})

describe('buildCmd 注入 worker 纪律层', () => {
  const card = { meta: { id: 't', type: 'bugfix', workflows: [] }, body: { goal: 'g', acceptance: '- 测试全绿' } } as never
  const baseCtx = (repoRoot: string) => ({ repoRoot, worktreePath: repoRoot, playbooksDir: repoRoot })

  it('ctx.buildCmd 在场：渲染具体命令（ModelDock 形态= npm run build，逐字节回归）', () => {
    const repo = bareDir({ 'AGENTS.md': '# A\n' })
    const p = buildWorkerPrompt(card, { ...baseCtx(repo), buildCmd: 'npm run build' })
    expect(p).toContain('再跑 `npm run build`（或验收标准指定的构建/类型检查命令）')
  })

  it('ctx.buildCmd 缺席：通用描述（非 npm 项目不再看到 npm 字面）', () => {
    const repo = bareDir({ 'AGENTS.md': '# A\n' })
    const p = buildWorkerPrompt(card, baseCtx(repo))
    expect(p).toContain('构建/类型检查命令（以验收标准与仓库约定指定的为准')
    expect(p).not.toContain('npm run build')
  })
})

describe('pushReviewNotes 纪律归键', () => {
  const base = { range: 'main..develop', branch: 'develop', commits: 'abc1 feat', diff: '+1' }

  it('配置即整组替换（项目对自己的 push 审查口径负全责）', () => {
    const repo = bareDir({
      '.dockmaster/workflow.json': JSON.stringify({ pushReviewNotes: ['红线一：不许引入 pybind11', '红线二：测试必须三平台'] }),
    })
    const p = buildPushReviewPrompt({ ...base, repoRoot: repo })
    expect(p).toContain('- 红线一：不许引入 pybind11')
    expect(p).toContain('- 红线二：测试必须三平台')
    expect(p).not.toContain('只报有把握的真问题') // 通用条目被整组替换
  })

  it('未配置：通用纪律兜底；reviewNotes 配置时以一票否决红线位注入', () => {
    const plain = bareDir()
    const p1 = buildPushReviewPrompt({ ...base, repoRoot: plain })
    expect(p1).toContain('- 只报有把握的真问题')
    expect(p1).not.toContain('8687')
    const withNotes = bareDir({ '.dockmaster/workflow.json': JSON.stringify({ reviewNotes: '禁止 raw socket' }) })
    const p2 = buildPushReviewPrompt({ ...base, repoRoot: withNotes })
    expect(p2).toContain('- 一票否决红线（出现即 P0）：禁止 raw socket。')
  })

  it('repoRoot 缺省（无配置上下文）：纯通用纪律', () => {
    const p = buildPushReviewPrompt(base)
    expect(p).toContain('- 只报有把握的真问题')
    expect(p).toContain('- 文档与代码行为不一致（「它撒谎」）同样算失败。')
  })
})
