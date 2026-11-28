import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  approveEvolveProposal,
  listEvolutionProposals,
  pruneEvolveProposals,
  PROPOSAL_RETENTION_MS,
  readEvolutionProposalFile,
  rejectEvolveProposal,
} from '../src/evolve/review.js'
import { evolutionEventsPath, evolutionProposalsDir, evolutionStatePath, modelMetaPath, presetsJsonPath } from '../src/util/paths.js'
import { fakeHome } from './helpers.js'

// 元数据提案审阅端（model-meta-evolution 任务 6 的「同一固化/拒绝函数」面）：提案读写、
// approve 固化进 L4 / reject 入拒绝记忆、prune 过期清理、事件留痕。fakeHome 隔离落盘。

const P = (over: Partial<Record<string, unknown>> = {}): Record<string, unknown> => ({
  id: 'abcd1234abcd1234',
  field: 'context_window',
  provider: 'acme',
  model: 'm1',
  old_value: 131072,
  new_value: 262144,
  source: 'models.dev',
  at: Date.now(),
  severity: 'warn',
  action: 'settle',
  ...over,
})

function writeProposal(p: Record<string, unknown>): void {
  fs.mkdirSync(evolutionProposalsDir(), { recursive: true })
  fs.writeFileSync(path.join(evolutionProposalsDir(), `${p.id as string}.json`), JSON.stringify(p))
}

describe('evolve-review · 提案读写（schema 容错）', () => {
  it('listEvolutionProposals：warn 优先、新在前；坏文件跳过；readEvolutionProposalFile 非法 id undefined', async () => {
    const h = fakeHome()
    try {
      const now = Date.now()
      writeProposal(P({ id: 'a1a1a1a1a1a1a1a1', severity: 'info', at: now - 1000 }))
      writeProposal(P({ id: 'b2b2b2b2b2b2b2b2', severity: 'warn', at: now }))
      writeProposal(P({ id: 'c3c3c3c3c3c3c3c3', severity: 'info', at: now - 2000 }))
      fs.mkdirSync(evolutionProposalsDir(), { recursive: true })
      fs.writeFileSync(path.join(evolutionProposalsDir(), 'broken.json'), '{oops')
      const list = listEvolutionProposals()
      expect(list.map((x) => x.id)).toEqual(['b2b2b2b2b2b2b2b2', 'a1a1a1a1a1a1a1a1', 'c3c3c3c3c3c3c3c3'])
      expect(readEvolutionProposalFile('nothex!')).toBeUndefined()
      expect(readEvolutionProposalFile('ffffffffffffffff')).toBeUndefined() // 不存在
      // 形状非法：new_value 数值越界清洗后丢弃
      writeProposal(P({ id: 'd4d4d4d4d4d4d4d4', new_value: -5 }))
      expect(readEvolutionProposalFile('d4d4d4d4d4d4d4d4')).toBeUndefined()
    } finally {
      h.restore()
    }
  })

  it('max_output 数值提案合法；capabilities 数组字段带数组值合法、数值值非法', async () => {
    const h = fakeHome()
    try {
      writeProposal(P({ id: 'e5e5e5e5e5e5e5e5', field: 'max_output', new_value: 8192 }))
      expect(readEvolutionProposalFile('e5e5e5e5e5e5e5e5')?.new_value).toBe(8192)
      writeProposal(P({ id: 'f6f6f6f6f6f6f6f6', field: 'capabilities', old_value: null, new_value: ['vision'] }))
      expect(readEvolutionProposalFile('f6f6f6f6f6f6f6f6')?.new_value).toEqual(['vision'])
      writeProposal(P({ id: 'a7a7a7a7a7a7a7a7', field: 'capabilities', new_value: 4096 }))
      expect(readEvolutionProposalFile('a7a7a7a7a7a7a7a7')).toBeUndefined()
    } finally {
      h.restore()
    }
  })
})

describe('evolve-review · approve / reject / prune', () => {
  it('approve settle：新值固化进 model-meta.json（v/source/at 落槽位）+ 提案文件删除 + 事件留痕', async () => {
    const h = fakeHome()
    try {
      writeProposal(P())
      const r = await approveEvolveProposal('abcd1234abcd1234', 1700000000000)
      expect(r.proposal.id).toBe('abcd1234abcd1234')
      const meta = JSON.parse(fs.readFileSync(modelMetaPath(), 'utf8')) as {
        version: number
        entries: Record<string, Record<string, Record<string, { v: unknown; source: string; at: number }>>>
      }
      expect(meta.entries.acme.m1.context_window).toEqual({ v: 262144, source: 'models.dev', at: 1700000000000 })
      expect(fs.existsSync(path.join(evolutionProposalsDir(), 'abcd1234abcd1234.json'))).toBe(false)
      await new Promise((r) => setTimeout(r, 20)) // appendEvolveEvent fire-and-forget：让事件追写入盘
      const events = fs.readFileSync(evolutionEventsPath(), 'utf8').trim().split('\n')
      expect(JSON.parse(events[events.length - 1])).toMatchObject({ op: 'approve', id: 'abcd1234abcd1234', provider: 'acme', field: 'context_window' })
    } finally {
      h.restore()
    }
  })

  it('approve 已处理/不存在 → not_found 可操作报错；preset 类过校验写 presets.json；max_output 固化走拒绝记忆不落 L4', async () => {
    const h = fakeHome()
    try {
      await expect(approveEvolveProposal('abcd1234abcd1234')).rejects.toMatchObject({ cause: 'not_found' })
      // preset 类（t5 起真实可固化）：new_value = 合法预设条目对象 → 过 validateUserPresetEntries 写 presets.json
      const presetEntry = { id: 'acme', name: 'Acme', base_url: 'https://api.acme.com', protocol: 'openai', auth_style: 'bearer', models: {} }
      writeProposal(P({ id: 'b2b2b2b2b2b2b2b2', field: 'preset', action: 'preset', old_value: null, new_value: presetEntry }))
      const pr = await approveEvolveProposal('b2b2b2b2b2b2b2b2')
      expect(pr.proposal.field).toBe('preset')
      // presets.json 读取层兼容裸数组与 {presets:[...]} 两形态；settlePresetLocked 写裸数组
      const pj = JSON.parse(fs.readFileSync(presetsJsonPath(), 'utf8')) as Array<{ id: string }> | { presets: Array<{ id: string }> }
      const arr = Array.isArray(pj) ? pj : pj.presets
      expect(arr.some((x) => x.id === 'acme')).toBe(true)
      writeProposal(P({ id: 'c3c3c3c3c3c3c3c3', field: 'max_output', new_value: 16384 }))
      await approveEvolveProposal('c3c3c3c3c3c3c3c3')
      // max_output 不在沉淀 schema：拒收记忆留痕、L4 不出现该字段
      const st = JSON.parse(fs.readFileSync(evolutionStatePath(), 'utf8')) as { rejected: Array<{ field: string }> }
      expect(st.rejected).toHaveLength(1)
      expect(st.rejected[0].field).toBe('max_output')
      expect(fs.existsSync(modelMetaPath())).toBe(false)
      expect(fs.existsSync(path.join(evolutionProposalsDir(), 'c3c3c3c3c3c3c3c3.json'))).toBe(false)
    } finally {
      h.restore()
    }
  })

  it('reject：入拒绝记忆 + 文件删除 + 事件留痕；重复 reject 同 id → not_found', async () => {
    const h = fakeHome()
    try {
      writeProposal(P({ id: 'd4d4d4d4d4d4d4d4' }))
      await rejectEvolveProposal('d4d4d4d4d4d4d4d4')
      const st = JSON.parse(fs.readFileSync(evolutionStatePath(), 'utf8')) as { rejected: Array<{ provider: string; model: string; field: string; new: unknown }> }
      expect(st.rejected).toHaveLength(1)
      expect(st.rejected[0]).toMatchObject({ provider: 'acme', model: 'm1', field: 'context_window', new: 262144 })
      expect(fs.existsSync(path.join(evolutionProposalsDir(), 'd4d4d4d4d4d4d4d4.json'))).toBe(false)
      await expect(rejectEvolveProposal('d4d4d4d4d4d4d4d4')).rejects.toMatchObject({ cause: 'not_found' })
    } finally {
      h.restore()
    }
  })

  it('prune：仅删超龄提案（90 天保留期），新提案不动；空目录返回 0', async () => {
    const h = fakeHome()
    try {
      const now = Date.now()
      writeProposal(P({ id: 'e5e5e5e5e5e5e5e5', at: now - PROPOSAL_RETENTION_MS - 1000 }))
      writeProposal(P({ id: 'f6f6f6f6f6f6f6f6', at: now - 1000 }))
      expect(await pruneEvolveProposals(now)).toBe(1)
      expect(fs.existsSync(path.join(evolutionProposalsDir(), 'e5e5e5e5e5e5e5e5.json'))).toBe(false)
      expect(fs.existsSync(path.join(evolutionProposalsDir(), 'f6f6f6f6f6f6f6f6.json'))).toBe(true)
      expect(await pruneEvolveProposals(now)).toBe(0)
    } finally {
      h.restore()
    }
  })
})
