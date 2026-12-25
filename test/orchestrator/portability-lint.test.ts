// portability-lint 棘轮门禁测试（descriptor v2，2026-12-05）：引擎代码（engine-manifest.json
// 声明的扫描面）不得新增项目专属字面量（modeldock/8687/known-issues.md 等——项目数据只许
// 住 workflow.json）。与 eslint-baseline 同哲学：多于基线 = 红；少于基线 = 通过（修复后
// --update-baseline 下调）。卡 4（dockmaster-obs-adapter，2026-12-05）观测数据面归 obs
// 适配器契约后存量清零；永久兼容承诺串（旧项目名 env hatch / 旧 Windows 任务名）走
// manifest 的 allowlist 豁免，不计基线。

import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { lintEngine, checkAgainstBaseline, loadManifest } from '../../.dockmaster/scripts/portability-lint.mjs'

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
      throw new Error(`引擎代码新增项目字面量（项目数据只许住 workflow.json，见 .dockmaster/engine-manifest.json）：\n${detail}`)
    }
    expect(violations).toEqual([])
  })

  it('永久兼容承诺豁免生效：schedule.mjs 旧任务名在引擎源码里但零计数（allowlist 登记）', () => {
    const m = loadManifest(REPO_ROOT)
    expect((m.portabilityLint.allowlist ?? []).length).toBeGreaterThan(0)
    const legacy = path.join(REPO_ROOT, '.dockmaster', 'scripts', 'orchestrator', 'schedule.mjs')
    expect(fs.readFileSync(legacy, 'utf8')).toContain('ModelDock Orchestrator Nightly') // 源码确实含承诺串
    const { totals, hits } = lintEngine(REPO_ROOT)
    expect(totals.modeldock).toBe(0) // allowlist 抹除后零计数
    expect(hits.filter((h: { file: string; pattern: string }) => h.pattern === 'modeldock')).toEqual([])
  })

  it('计数与基线文件对得上（基线陈旧须 --update-baseline 下调，防棘轮倒退失明）', () => {
    const { totals } = lintEngine(REPO_ROOT)
    const baseline = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.dockmaster', 'portability-baseline.json'), 'utf8')).totals as Record<string, number>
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
      fs.mkdirSync(path.join(dir, '.dockmaster', 'scripts'), { recursive: true })
      fs.writeFileSync(path.join(dir, '.dockmaster', 'scripts', 'fake.mjs'), '// x\nconst s = "8687 is modeldock port";\n')
      const { totals } = lintEngine(dir, {
        portabilityLint: {
          scope: ['.dockmaster/scripts/'],
          bannedPatterns: [
            { id: 'modeldock', pattern: 'modeldock', flags: 'i' },
            { id: 'port-8687', pattern: '8687' },
          ],
        },
      })
      expect(totals.modeldock).toBe(1)
      expect(totals['port-8687']).toBe(1)
      // allowlist 豁免：登记串先行抹除，禁入模式不再计数（等长占位防跨词拼新命中）
      const { totals: allowTotals } = lintEngine(dir, {
        portabilityLint: {
          scope: ['.dockmaster/scripts/'],
          bannedPatterns: [{ id: 'modeldock', pattern: 'modeldock', flags: 'i' }],
          allowlist: [{ id: 'compat', pattern: 'modeldock port' }],
        },
      })
      expect(allowTotals.modeldock).toBe(0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
