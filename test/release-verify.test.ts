import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// 2026-12-01 v1.9.0 发布假红防线：scripts 七域重组把 extract-release-notes.mjs 挪进
// scripts/release/ 后，release-verify.mjs 仍按旧路径拼接调用，正文对拍步报「提取失败」
// （Release 正文本身完好）。锁死 release-verify 引用的提取器路径存在 + 参数解析不吃首参。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const VERIFY_SRC = fs.readFileSync(path.join(ROOT, 'scripts', 'release', 'release-verify.mjs'), 'utf8')
const EXTRACTOR = path.join(ROOT, 'scripts', 'release', 'extract-release-notes.mjs')

describe('release-verify 发布工具链回归', () => {
  it('release-verify 引用的提取器路径真实存在（重组挪目录不失联）', () => {
    expect(fs.existsSync(EXTRACTOR)).toBe(true)
    // 引用形态断言：拼接的相对段必须含 release/ 层
    expect(VERIFY_SRC).toMatch(/path\.join\(ROOT, 'scripts', 'release', 'extract-release-notes\.mjs'\)/)
    // 旧路径不再出现（防回退）
    expect(VERIFY_SRC).not.toMatch(/path\.join\(ROOT, 'scripts', 'extract-release-notes\.mjs'\)/)
  })

  it('不带 --spot 时版本首参不被参数解析吞掉', () => {
    // 回归形态：spot 缺省（spotIdx=-1）时旧逻辑把 i=0 一并过滤，版本参数落到「用法」报错
    expect(VERIFY_SRC).toMatch(/spotIdx === -1 \|\| i !== spotIdx \+ 1/)
  })

  it('提取器对 CHANGELOG 首个版本段可正常提取', () => {
    const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8')
    const ver = /^## \[(\d+\.\d+\.\d+)\]/m.exec(changelog)?.[1]
    expect(ver).toBeTruthy()
    const res = spawnSync(process.execPath, [EXTRACTOR, `v${ver}`], { encoding: 'utf8' })
    expect(res.status).toBe(0)
    expect(res.stdout.trim().length).toBeGreaterThan(0)
  })
})
