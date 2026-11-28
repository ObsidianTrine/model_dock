import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { buildRuntime } from '../src/gateway/state.js'
import type { GatewayRuntime, ProbeVerdict } from '../src/gateway/state.js'
import { runEvolveDiff } from '../src/evolve/diff.js'
import { approveEvolveProposal, listEvolutionProposals } from '../src/evolve/review.js'
import { modelMetaPath, evolutionProposalsDir } from '../src/util/paths.js'
import { fakeHome } from './helpers.js'
import type { Config } from '../src/config/types.js'

// ctx 实测腿接入对账（ctx-window-diff-leg）：内置表无值、目录也无值时，ctx 探针的实测档位
// 是唯一有出处的新值——此前候选只认目录（models.dev），探针实测的 1M 实证永远出不了提案。

function mkRt(verdicts: Array<Partial<ProbeVerdict>>): GatewayRuntime {
  const rt = buildRuntime({
    providers: { acme: { name: 'acme', base_url: 'http://x', protocol: 'openai', models: { 'glm-5.4': {} } } },
    profiles: {},
    harness: {},
  } as unknown as Config, 'tok')
  const store = new Map<string, ProbeVerdict>()
  for (const v of verdicts) {
    const key = `${v.provider}:${v.model}:${v.key_fp ?? '-'}`
    store.set(key, {
      provider: v.provider!, model: v.model!, keyFp: v.key_fp ?? '-',
      state: v.state ?? 'healthy',
      evidence: { source: 'probe:ctx', at: 1795873766350 },
      ...(v.ctxWindow ? { ctxWindow: v.ctxWindow } : {}),
    } as ProbeVerdict)
  }
  ;(rt as { probeVerdicts: Map<string, ProbeVerdict> }).probeVerdicts = store
  return rt
}

describe('evolve-diff · ctx 实测腿（ctx-window-diff-leg）', () => {
  it('内置表无值 + 目录无值 + ctx 实测 1M → 产出 warn 级提案（source=probe:ctx）', async () => {
    const h = fakeHome()
    try {
      const rt = mkRt([{ provider: 'acme', model: 'glm-5.4', key_fp: 'fp1', state: 'healthy', ctxWindow: { value: 1000000, at: Date.now() } }])
      const r = await runEvolveDiff(rt)
      expect(r.created).toHaveLength(1)
      const p = r.created[0]
      expect(p).toMatchObject({ provider: 'acme', model: 'glm-5.4', field: 'context_window', new_value: 1000000, source: 'probe:ctx', severity: 'warn', action: 'settle' })
      // 提案文件已落 proposals/
      expect(fs.existsSync(path.join(evolutionProposalsDir(), `${p.id}.json`))).toBe(true)
    } finally {
      h.restore()
    }
  })

  it('approve 固化：1M 写进 model-meta.json（L4 沉淀），回读 settledMetaView 命中', async () => {
    const h = fakeHome()
    try {
      const rt = mkRt([{ provider: 'acme', model: 'glm-5.4', key_fp: 'fp1', state: 'healthy', ctxWindow: { value: 1000000, at: Date.now() } }])
      await runEvolveDiff(rt)
      const [p] = listEvolutionProposals()
      expect(p.new_value).toBe(1000000)
      await approveEvolveProposal(p.id)
      const meta = JSON.parse(fs.readFileSync(modelMetaPath(), 'utf8'))
      expect(meta.entries.acme['glm-5.4'].context_window).toMatchObject({ v: 1000000, source: 'probe:ctx' })
    } finally {
      h.restore()
    }
  })
})
