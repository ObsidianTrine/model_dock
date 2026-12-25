// 卡 3（dockmaster-fixture-matrix）· C++ 形态夹具矩阵：CMakeLists.txt / meson.build
// 项目面 + descriptor v2 layout:{testRoots,codeExts,commentSyntax} + mock 后端单卡闭环。
// testCmd 用 node -e 模拟（CI 三平台都不依赖真 cmake/meson）；证明构建系统形态的项目
// 走编排闭环零 ENOENT、零 npm 假设，且构建文件不被文档守卫误认（CMakeLists.txt 是
// .txt 后缀的构建配置——policy.mjs isDocFile 显式排除，这里锁该行为）。
//
// 断言口径同 fixture-python.test.ts（卡 2 边界，见 worktree NOTES.md）：只锁迁移前后
// 都成立的不变量。已知缺口留证不动代码：queue ACCEPTANCE_ANCHORS 的路径锚扩展名清单
// 不含 .cpp/.hpp——C++ 卡验收若只写 .cpp 路径锚会被拒收（行为断言词锚仍可过，本夹具
// 即用行为词锚）；卡 2 迁移锚点清单为 layout 驱动时该缺口自愈。

import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { hasCodeExt, pathUnderRoots } from '../../.dockmaster/scripts/orchestrator/layout.mjs'
import { loadWorkflowConfig } from '../../.dockmaster/scripts/workflow-config.mjs'
import { evaluateBranchEdit, isDocFile } from '../../.dockmaster/scripts/policy.mjs'
import { cardText, eventsOf, mkRepo, readCard, runOrch } from './helpers.js'

/** C++ 形态 layout：CMake/meson 双构建文件 + src/ 源根（缺省）+ tests/ 测试根 */
const CPP_LAYOUT = { testRoots: ['tests/'], codeExts: ['.cpp', '.hpp'], commentSyntax: ['//'] }

/** C++ 夹具仓：CMakeLists.txt + meson.build + src/ + tests/，无 package.json。
 *  testCmd 用 node -e 模拟构建+测试（三平台零 cmake 依赖），验收用行为断言词锚。 */
function mkCppRepo(): { root: string; cleanup: () => void } {
  return mkRepo({
    omitPkgJson: true,
    testCmd: 'node -e "process.exit(0)"',
    extra: { layout: CPP_LAYOUT },
    extraFiles: {
      'CMakeLists.txt': 'cmake_minimum_required(VERSION 3.15)\nproject(fixture LANGUAGES CXX)\nadd_executable(fixture src/main.cpp src/core.cpp)\n',
      'meson.build': "project('fixture', 'cpp')\nfixture_exe = executable('fixture', ['src/main.cpp', 'src/core.cpp'])\ntest('core', fixture_exe)\n",
      'src/core.hpp': '// core_answer：夹具声明\nint core_answer();\n',
      'src/core.cpp': '// TODO 返回值接配置（夹具占位）\nint core_answer() { return 42; }\n',
      'src/main.cpp': '#include "core.hpp"\n\nint main() { return core_answer() == 42 ? 0 : 1; }\n',
      'tests/test_core.cpp': 'int main() { return 0; }\n',
    },
  })
}

describe('C++ 夹具 > descriptor v2 配置面贯通（真实 loader）', () => {
  it('layout 双扩展 + // 注释 + tests/ 根生效；codeRoots 缺省 src/ 命中源码布局', () => {
    const repo = mkCppRepo()
    try {
      const cfg = loadWorkflowConfig(repo.root)
      expect(cfg.layout.codeExts).toEqual(['.cpp', '.hpp'])
      expect(cfg.layout.commentSyntax).toEqual(['//'])
      expect(cfg.layout.testRoots).toEqual(['tests/'])
      expect(cfg.layout.codeRoots).toEqual(['src/'])
      expect(cfg.packageManager).toBeNull()
      // 分类原语：测试根/代码根/扩展名（含大小写）按夹具 layout 判定
      expect(pathUnderRoots('tests/test_core.cpp', cfg.layout.testRoots)).toBe(true)
      expect(pathUnderRoots('src/core.cpp', cfg.layout.testRoots)).toBe(false)
      expect(pathUnderRoots('src/core.cpp', cfg.layout.codeRoots)).toBe(true)
      expect(hasCodeExt('src/core.CPP', cfg.layout.codeExts)).toBe(true)
      expect(hasCodeExt('src/core.hpp', cfg.layout.codeExts)).toBe(true)
      expect(hasCodeExt('meson.build', cfg.layout.codeExts)).toBe(false)
    } finally {
      repo.cleanup()
    }
  })
})

describe('C++ 夹具 > 构建文件不被文档守卫误认', () => {
  it('CMakeLists.txt / meson.build 都不是「非源代码类文档」：develop 直改仍拦截（README 对照放行）', () => {
    const repo = mkCppRepo()
    try {
      expect(isDocFile('CMakeLists.txt')).toBe(false) // .txt 后缀的构建配置显式排除
      expect(isDocFile('meson.build')).toBe(false)
      const cfg = loadWorkflowConfig(repo.root)
      const ctx = { branch: 'develop', repoRoot: repo.root, fileRoot: repo.root }
      const cmake = evaluateBranchEdit({ ...ctx, filePath: 'CMakeLists.txt' }, cfg)
      expect(cmake.allowed).toBe(false)
      const meson = evaluateBranchEdit({ ...ctx, filePath: 'meson.build' }, cfg)
      expect(meson.allowed).toBe(false)
      const readme = evaluateBranchEdit({ ...ctx, filePath: 'README.md' }, cfg)
      expect(readme.allowed).toBe(true) // 真文档仍放行（口径不因 C++ 形态收紧）
    } finally {
      repo.cleanup()
    }
  })
})

describe('C++ 夹具 > mock 后端单卡闭环（testCmd 用 node -e 模拟，零 cmake/npm 依赖）', () => {
  it('bugfix 卡（gate L3）：run 全链落 awaiting-human，无 ENOENT、无 npm 安装尝试、门禁跑 workflow.json testCmd', () => {
    const repo = mkCppRepo()
    try {
      const cardFile = path.join(repo.root, 'card-cpp-fix.md')
      // 验收用行为断言词锚（.cpp 路径锚暂不在 ACCEPTANCE_ANCHORS 扩展名清单——见文件头缺口留证）
      fs.writeFileSync(
        cardFile,
        cardText({ id: 'cpp-fix', type: 'bugfix', files_hint: ['src/core.cpp'] }, 'core_answer 接配置化返回值').replace(
          '- 通过（npx vitest run 全绿）',
          '- tests/test_core.cpp 构建后运行应退出 0，ctest 输出包含 Passed',
        ),
      )
      runOrch(repo.root, `submit "${cardFile}"`)
      const r = runOrch(repo.root, 'run cpp-fix --backend mock', { ORCH_MOCK_FILE: 'src/core.cpp' })
      expect(r.status).toBe(0)
      expect(r.stdout).not.toMatch(/ENOENT/)
      expect(r.stdout).not.toMatch(/npm (ci|install)/)
      const ev = eventsOf(repo.root, 'cpp-fix')
      const gate = ev.find((e) => e.type === 'gate_result' && e.gate === 'npm_test')
      expect(gate?.result).toBe('pass') // 跑的是 workflow.json 的 node -e，不是 cmake
      expect(readCard(repo.root, 'awaiting-human', 'cpp-fix')).toContain('cpp-fix')
      expect(JSON.stringify(ev)).not.toContain('ENOENT')
    } finally {
      repo.cleanup()
    }
  }, 120_000)
})
