import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { REPO_ROOT } from '../scripts/build/repo-root.mjs'

// 2026-11-30 v1.9.0 发布事故防线：scripts 七域重组把 build-sea.mjs 挪进 scripts/build/ 后，
// 其 ROOT 只上了 1 层指到 scripts/，五平台 release CI 全腿报「无法读取工作树文件 src/version.ts」。
// 本用例锁死「scripts/** 下任何脚本经 repo-root.mjs 取根必须解析到真仓库根」。
describe('scripts/build repo-root resolution', () => {
  it('REPO_ROOT points at the real repository root', () => {
    expect(fs.existsSync(path.join(REPO_ROOT, 'package.json'))).toBe(true)
    expect(fs.existsSync(path.join(REPO_ROOT, 'src', 'version.ts'))).toBe(true)
    expect(fs.existsSync(path.join(REPO_ROOT, 'scripts', 'build', 'build-sea.mjs'))).toBe(true)
  })

  it('build-sea.mjs consumes the shared helper instead of a hand-rolled dirname', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build', 'build-sea.mjs'), 'utf8')
    expect(src).toMatch(/import \{ REPO_ROOT as ROOT \} from '\.\/repo-root\.mjs'/)
    expect(src).not.toMatch(/path\.resolve\(import\.meta\.dirname/)
  })
})
