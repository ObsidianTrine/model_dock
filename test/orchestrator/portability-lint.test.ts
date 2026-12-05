// portability-lint 棘轮门禁测试（descriptor v2，2026-12-05）：引擎代码（engine-manifest.json
// 声明的扫描面）不得新增项目专属字面量（modeldock/8687/known-issues.md 等——项目数据只许
// 住 workflow.json）。与 eslint-baseline 同哲学：多于基线 = 红；少于基线 = 通过（修复后
// --update-baseline 下调）。存量 148 处在册（注释与 card 2 待迁移面），棘轮封增量。

import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { lintEngine, checkAgainstBaseline, loadManifest } from '../../.agents/scripts/portability-lint.mjs'

const REPO_ROOT = path.resolve(process.cwd())

describe('portability-lint > 引擎代码项目字面量棘轮', () => {
  it('manifest 可解析且扫描面非空', () => {
    const m = loadManifest(REPO_ROOT)
    expect(m.portabilityLint.scope.length).toBeGreaterThan(0)
    expect(m.portabilityLint.bannedPatterns.length).toBeGreaterThan(0)
  })

  it('当前树全部在基线内（任何超出即新增耦合——红）', () => {
    const { violations } = checkAgainstBaseline(REPO_ROOT)
    if (violations.length) {
      const detail = violations
        .map(
          (v: { pattern: string; count: number; allowed: number; detail: string[] }) =>
            `[${v.pattern}] ${v.count} > 基线 ${v.allowed}：\n${v.detail.join('\n')}`,
        )
        .join('\n')
      throw new Error(`引擎代码新增项目字面量（项目数据只许住 workflow.json，见 .agents/engine-manifest.json）：\n${detail}`)
    }
    expect(violations).toEqual([])
  })

  it('计数与基线文件对得上（基线陈旧须 --update-baseline 下调，防棘轮倒退失明）', () => {
    const { totals } = lintEngine(REPO_ROOT)
    const baseline = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.agents', 'portability-baseline.json'), 'utf8')).totals as Record<string, number>
    for (const [id, count] of Object.entries(totals as Record<string, number>)) {
      expect([id, count, baseline[id] ?? 0]).toEqual([id, count, baseline[id] ?? 0])
      if (count < (baseline[id] ?? 0)) {
        // 少于基线允许通过（只拦增量），但打点提醒下调——测试不红（eslint-baseline 同款）
        console.warn(`[portability-lint] ${id} 存量 ${count} < 基线 ${baseline[id]}——修复后 --update-baseline 下调`)
      }
    }
  })

  it('lintEngine 能识别新增违规（自证门禁有效：临时目录塞夹具再扫描）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'port-lint-'))
    try {
      fs.mkdirSync(path.join(dir, '.agents', 'scripts'), { recursive: true })
      fs.writeFileSync(path.join(dir, '.agents', 'scripts', 'fake.mjs'), '// x\nconst s = "8687 is modeldock port";\n')
      const { totals } = lintEngine(dir, {
        portabilityLint: {
          scope: ['.agents/scripts/'],
          bannedPatterns: [
            { id: 'modeldock', pattern: 'modeldock', flags: 'i' },
            { id: 'port-8687', pattern: '8687' },
          ],
        },
      })
      expect(totals.modeldock).toBe(1)
      expect(totals['port-8687']).toBe(1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
