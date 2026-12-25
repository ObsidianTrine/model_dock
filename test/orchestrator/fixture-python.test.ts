// 卡 3（dockmaster-fixture-matrix）· Python 形态夹具矩阵：mkRepo 变体（descriptor v2
// layout:{testRoots,codeExts,commentSyntax} + 非 node 项目面）+ mock 后端单卡闭环，
// 证明非 node 项目走编排闭环零 ENOENT、零 npm 假设。
//
// 断言口径（卡 2 边界，见 worktree NOTES.md）：本基线（卡 1 已合）里 cfg.layout 只有
// 解析层与 prompt 层真正消费，scan/policy 的引擎迁移属卡 2——这里只锁「迁移前后都
// 成立」的不变量：
//   ① 配置面：七键描述符 Python 面经真实 loader 全量生效（引擎迁移后读的就是这份 cfg）；
//   ② 分类原语：layout.mjs 的 pathUnderRoots/hasCodeExt 对 Python 形态判定正确（卡 2
//      引擎迁移的消费机制）；
//   ③ queue 验收锚点：.py 路径锚与 pytest 命令锚在提交口 L0 机检可过（ACCEPTANCE_ANCHORS
//      现含 .py/.go，卡 2 迁移为 layout 驱动后仍须保持）；
//   ④ deps/setupCmd 兜底：无 package.json/package-lock 不 spawn npm（deps.mjs 既有守卫）；
//   ⑤ mock 单卡闭环：run 全链（worktree→门禁→审查→落位）零 ENOENT、零 npm 安装尝试；
//   ⑥ scan 巡检：对 Python 形态零崩溃零 ENOENT（认出级断言属卡 2 落地后的验证面）。

import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { hasCodeExt, pathUnderRoots } from '../../.dockmaster/scripts/orchestrator/layout.mjs'
import { loadWorkflowConfig } from '../../.dockmaster/scripts/workflow-config.mjs'
import { checkAcceptanceQuality } from '../../.dockmaster/scripts/orchestrator/queue.mjs'
import { installWorkspaceDeps } from '../../.dockmaster/scripts/orchestrator/deps.mjs'
import { scanKnownIssues, scanTodo } from '../../.dockmaster/scripts/orchestrator/scan.mjs'
import { cardText, eventsOf, mkRepo, readCard, runOrch } from './helpers.js'

/** Python 形态 layout（任务卡口径三键；codeRoots 走缺省 ['src/']，配 src-layout 项目） */
const PY_LAYOUT = { testRoots: ['tests/'], codeExts: ['.py'], commentSyntax: ['#'] }

/** Python 夹具仓：src-layout + pyproject.toml + tests/，无 package.json（零 npm 假设的前提）。
 *  core.py 带 # TODO 注释——卡 2 引擎迁移落地后 scan 应能认出，夹具先行就位。 */
function mkPyRepo(): { root: string; cleanup: () => void } {
  return mkRepo({
    omitPkgJson: true,
    extra: {
      layout: PY_LAYOUT,
      securityScan: { cmd: 'pip-audit -f json', format: 'pip-audit' },
      ci: { workflowName: 'ci' },
    },
    extraFiles: {
      'pyproject.toml': '[project]\nname = "fixture"\nversion = "0.1.0"\ndependencies = []\n',
      'src/myapp/__init__.py': '',
      'src/myapp/core.py': '# TODO 统一解析入口的错误口径（fixture 占位）\n\n\ndef parse(raw):\n    # 空输入应返回 None\n    if not raw:\n        return None\n    return raw.strip()\n',
      'tests/test_core.py': 'from myapp.core import parse\n\n\ndef test_parse_empty():\n    assert parse("") is None\n',
    },
  })
}

interface SpawnCall {
  cmd: string
  args: string[]
}

function recordingSpawn(calls: SpawnCall[]) {
  return ((_cmd: string, _args: string[], _opts: Record<string, unknown>) => {
    calls.push({ cmd: _cmd, args: _args })
    return { status: 0 }
  }) as never
}

describe('Python 夹具 > descriptor v2 配置面贯通（真实 loader）', () => {
  it('layout 三键生效、未配键回落 node-ts 缺省；securityScan/ci 七键面同仓生效', () => {
    const repo = mkPyRepo()
    try {
      const cfg = loadWorkflowConfig(repo.root)
      expect(cfg.layout.testRoots).toEqual(['tests/'])
      expect(cfg.layout.codeExts).toEqual(['.py'])
      expect(cfg.layout.commentSyntax).toEqual(['#'])
      expect(cfg.layout.codeRoots).toEqual(['src/']) // 未配键回落缺省（src-layout 项目天然命中）
      expect(cfg.layout.docRoots).toEqual(['docs/'])
      // 非 node 项目面：包管理器缺省 null（npm 系专属扫描不启用）、安全审计切 pip-audit
      expect(cfg.packageManager).toBeNull()
      expect(cfg.securityScan).toEqual({ cmd: 'pip-audit -f json', format: 'pip-audit' })
      expect(cfg.ci).toEqual({ workflowName: 'ci' })
    } finally {
      repo.cleanup()
    }
  })

  it('零 npm 假设：无 package.json 时项目名派生回落目录名，不崩不空', () => {
    const repo = mkPyRepo()
    try {
      expect(fs.existsSync(path.join(repo.root, 'package.json'))).toBe(false) // 夹具前提
      const cfg = loadWorkflowConfig(repo.root)
      expect(cfg.projectName).toBe(path.basename(repo.root))
    } finally {
      repo.cleanup()
    }
  })
})

describe('Python 夹具 > layout 分类原语（卡 2 引擎迁移的消费机制）', () => {
  it('tests/ 测试根与 .py 扩展名按夹具 layout 判定命中/不命中', () => {
    const repo = mkPyRepo()
    try {
      const l = loadWorkflowConfig(repo.root).layout
      expect(pathUnderRoots('tests/test_core.py', l.testRoots)).toBe(true)
      expect(pathUnderRoots('tests/sub/test_x.py', l.testRoots)).toBe(true) // 任意深度
      expect(pathUnderRoots('src/myapp/core.py', l.testRoots)).toBe(false) // 代码根≠测试根
      expect(pathUnderRoots('src/myapp/core.py', l.codeRoots)).toBe(true) // 缺省 codeRoots src/ 命中 src-layout
      expect(hasCodeExt('src/myapp/core.py', l.codeExts)).toBe(true)
      expect(hasCodeExt('src/myapp/core.PY', l.codeExts)).toBe(true) // 大小写不敏感
      expect(hasCodeExt('pyproject.toml', l.codeExts)).toBe(false)
      expect(hasCodeExt('tests/test_core.py', ['.cpp'])).toBe(false)
    } finally {
      repo.cleanup()
    }
  })
})

describe('Python 夹具 > queue 验收锚点（提交口 L0 机检认 .py 与 pytest）', () => {
  it('pytest 命令锚与 .py 路径锚均可过；空洞标准仍拒收（对照）；scanner 卡豁免口径不变', () => {
    expect(checkAcceptanceQuality({ acceptance: '- pytest tests/test_core.py 全绿' }, { created_by: 'planner' }).ok).toBe(true)
    expect(
      checkAcceptanceQuality({ acceptance: '- 修复 src/myapp/core.py 中解析缺陷，对空输入应返回 None' }, { created_by: 'human' }).ok,
    ).toBe(true)
    expect(checkAcceptanceQuality({ acceptance: '- 任务完成，整体质量达标' }, { created_by: 'planner' }).ok).toBe(false)
    expect(checkAcceptanceQuality({ acceptance: '- 任务完成，整体质量达标' }, { created_by: 'scanner' }).ok).toBe(true)
  })
})

describe('Python 夹具 > deps/setupCmd 兜底（零 npm 假设）', () => {
  it('无 package.json/package-lock：installWorkspaceDeps 不 spawn 任何命令', () => {
    const repo = mkPyRepo()
    try {
      const calls: SpawnCall[] = []
      installWorkspaceDeps(repo.root, 'py-t', { spawnFn: recordingSpawn(calls) })
      expect(calls).toHaveLength(0)
    } finally {
      repo.cleanup()
    }
  })
})

describe('Python 夹具 > mock 后端单卡闭环（零 ENOENT / 零 npm 假设）', () => {
  it('bugfix 卡（gate L3）：run 全链落 awaiting-human，无 ENOENT、无 npm 安装尝试', () => {
    const repo = mkPyRepo()
    try {
      const cardFile = path.join(repo.root, 'card-py-fix.md')
      // 验收写 Python 形态锚（pytest 命令 + .py 路径）：cardText 的验收段固定模板，替换为夹具锚
      fs.writeFileSync(
        cardFile,
        cardText({ id: 'py-fix', type: 'bugfix', files_hint: ['src/myapp/core.py'] }, '统一 core.parse 的错误口径').replace(
          '- 通过（npx vitest run 全绿）',
          '- pytest tests/test_core.py 全绿',
        ),
      )
      runOrch(repo.root, `submit "${cardFile}"`)
      const r = runOrch(repo.root, 'run py-fix --backend mock', { ORCH_MOCK_FILE: 'src/myapp/core.py' })
      expect(r.status).toBe(0)
      expect(r.stdout).not.toMatch(/ENOENT/)
      expect(r.stdout).not.toMatch(/npm (ci|install)/) // 非 npm 仓库不触发依赖安装
      // 门禁跑的是 workflow.json 的 testCmd（node -e），落位 awaiting-human（gate L3 全人工）
      const ev = eventsOf(repo.root, 'py-fix')
      const gate = ev.find((e) => e.type === 'gate_result' && e.gate === 'npm_test')
      expect(gate?.result).toBe('pass')
      expect(readCard(repo.root, 'awaiting-human', 'py-fix')).toContain('py-fix')
      expect(JSON.stringify(ev)).not.toContain('ENOENT') // 事件链无 ENOENT（含 failed 留痕）
    } finally {
      repo.cleanup()
    }
  }, 120_000)

  it('纯文档卡（gate L0）：自动出港直达 merged，闭环终点对 Python 形态可达', () => {
    const repo = mkPyRepo()
    try {
      const cardFile = path.join(repo.root, 'card-py-docs.md')
      fs.writeFileSync(
        cardFile,
        cardText({ id: 'py-docs', type: 'docs', gate: 'L0', files_hint: ['docs/**'] }, '补 Python 快速开始文档').replace(
          '- 通过（npx vitest run 全绿）',
          '- docs/usage.md 应包含快速开始小节',
        ),
      )
      runOrch(repo.root, `submit "${cardFile}"`)
      const r = runOrch(repo.root, 'run py-docs --backend mock', { ORCH_MOCK_FILE: 'docs/usage.md' })
      expect(r.status).toBe(0)
      expect(r.stdout).not.toMatch(/ENOENT/)
      expect(readCard(repo.root, 'merged', 'py-docs')).toBeTruthy()
    } finally {
      repo.cleanup()
    }
  }, 120_000)
})

describe('Python 夹具 > scan 巡检零崩溃（认出级断言属卡 2 落地后的验证面）', () => {
  it('scan --todo 对 Python 形态退出 0、零 ENOENT；scanTodo/scanKnownIssues 直调不抛', () => {
    const repo = mkPyRepo()
    try {
      const r = runOrch(repo.root, 'scan --todo')
      expect(r.status).toBe(0)
      expect(r.stdout).not.toMatch(/ENOENT/)
      expect(() => scanTodo(repo.root)).not.toThrow()
      expect(() => scanKnownIssues(repo.root)).not.toThrow() // 账本文件缺失 = 静默无信号（文档口径）
    } finally {
      repo.cleanup()
    }
  }, 120_000)
})
