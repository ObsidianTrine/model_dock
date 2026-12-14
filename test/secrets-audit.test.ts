import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  SecretsError,
  __testSetFileCipher,
  deleteSecret,
  getSecret,
  invalidateSecretsCache,
  setSecret,
  setSecretsBatch,
  type FileCipher,
} from '../src/config/secrets.js'
import { cmdProviderSetKey } from '../src/cli/providers.js'
import { mutateConfig } from '../src/config/store.js'
import { logsDir } from '../src/util/paths.js'
import { localIsoTs } from '../src/util/time.js'
import { fakeHome, waitFor } from './helpers.js'

// 密钥收口审计（audit-secret-access）：set/delete 恒审计、get 带 purpose 才审计、
// 条目绝不含明文（只 fp 指纹）、dedupe 防周期刷屏。cipher 走 __testSetFileCipher 注入
//（与平台真实后端解耦，win32 不必 spawn PowerShell）。
// 跨文件 mock 纪律：uninstall.test.ts 会 mock config/secrets.js——本文件字母序在前
//（s < u）拿到真实实现，且本文件自身零 vi.mock。

const PREFIX = 'enc:t:'
const cipher: FileCipher = {
  prefix: PREFIX,
  enabled: true,
  decryptTable: async (raw) =>
    Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v.startsWith(PREFIX) ? Buffer.from(v.slice(PREFIX.length), 'base64').toString('utf8') : v])),
  encryptTable: async (dec) =>
    Object.fromEntries(Object.entries(dec).map(([k, v]) => [k, v === '' || v.startsWith(PREFIX) ? v : PREFIX + Buffer.from(v).toString('base64')])),
}

interface AuditLine {
  ts: string
  kind: string
  op: string
  op_en?: string
  target: string
  detail?: string
  detail_en?: string
  ok: boolean
  err?: string
  source: string
}

function auditFile(): string {
  return path.join(logsDir(), `audit-${localIsoTs().slice(0, 10)}.jsonl`)
}

function auditLines(): AuditLine[] {
  const f = auditFile()
  if (!fs.existsSync(f)) return []
  return fs
    .readFileSync(f, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as AuditLine)
}

/** appendLine 走常驻流池异步落盘：轮询等审计条目出现（helpers.waitFor 同款口径）。 */
async function waitForAudit(pred: (lines: AuditLine[]) => boolean, timeoutMs = 5000): Promise<AuditLine[]> {
  let lines: AuditLine[] = []
  await waitFor(() => {
    lines = auditLines()
    return pred(lines)
  }, timeoutMs)
  return lines
}

function setup(): { restore: () => void } {
  const h = fakeHome()
  __testSetFileCipher(cipher)
  return {
    restore: () => {
      __testSetFileCipher()
      invalidateSecretsCache()
      h.restore()
    },
  }
}

const PLAIN = 'sk-SECRET-DO-NOT-LEAK-0123456789'

describe('密钥收口审计：写/删恒审计、条目零明文', () => {
  it('setSecret 记「写入密钥」：target=id、detail 带 fp、全文不含明文；source 缺省 daemon', async () => {
    const s = setup()
    try {
      await setSecret('k1', PLAIN, 'file')
      const lines = await waitForAudit((l) => l.some((e) => e.op === '写入密钥'))
      const hit = lines.find((e) => e.op === '写入密钥')!
      expect(hit.target).toBe('k1')
      expect(hit.ok).toBe(true)
      expect(hit.source).toBe('daemon')
      expect(hit.detail).toMatch(/fp=[0-9a-f]{8}/)
      expect(hit.detail).toContain('backend=file')
      expect(fs.readFileSync(auditFile(), 'utf8')).not.toContain(PLAIN)
    } finally {
      s.restore()
    }
  })

  it('deleteSecret 记「删除密钥」，source/via 可标注 cli', async () => {
    const s = setup()
    try {
      await setSecret('k1', PLAIN, 'file', { source: 'cli', via: 'provider set-key' })
      await waitForAudit((l) => l.some((e) => e.op === '写入密钥'))
      await deleteSecret('file:k1', { source: 'cli', via: 'provider rm' })
      const lines = await waitForAudit((l) => l.some((e) => e.op === '删除密钥'))
      const hit = lines.find((e) => e.op === '删除密钥')!
      expect(hit.target).toBe('file:k1')
      expect(hit.source).toBe('cli')
      expect(hit.detail).toBe('provider rm')
      const writeHit = lines.find((e) => e.op === '写入密钥')!
      expect(writeHit.source).toBe('cli')
      expect(writeHit.detail).toContain('provider set-key')
    } finally {
      s.restore()
    }
  })

  it('setSecretsBatch 每个 id 各记一条「写入密钥」', async () => {
    const s = setup()
    try {
      await setSecretsBatch({ bk1: 'v1-secret', bk2: 'v2-secret' }, 'file', { via: 'sync pull' })
      const lines = await waitForAudit((l) => l.filter((e) => e.op === '写入密钥').length >= 2)
      const targets = lines.filter((e) => e.op === '写入密钥').map((e) => e.target).sort()
      expect(targets).toContain('bk1')
      expect(targets).toContain('bk2')
      expect(fs.readFileSync(auditFile(), 'utf8')).not.toContain('v1-secret')
      expect(fs.readFileSync(auditFile(), 'utf8')).not.toContain('v2-secret')
    } finally {
      s.restore()
    }
  })

  it('写入失败也留痕（ok=false + err），不吞错误', async () => {
    const s = setup()
    try {
      __testSetFileCipher({
        ...cipher,
        encryptTable: async () => {
          throw new Error('encrypt boom')
        },
      })
      await expect(setSecret('kfail', PLAIN, 'file')).rejects.toThrow('encrypt boom')
      const lines = await waitForAudit((l) => l.some((e) => e.op === '写入密钥' && !e.ok))
      const hit = lines.find((e) => e.op === '写入密钥' && !e.ok)!
      expect(hit.target).toBe('kfail')
      expect(hit.err).toContain('encrypt boom')
    } finally {
      s.restore()
    }
  })
})

describe('密钥收口审计：读取 purpose 门控', () => {
  it('getSecret 不传 purpose 零审计；传 purpose 才记「读取密钥」', async () => {
    const s = setup()
    try {
      await setSecret('k1', PLAIN, 'file')
      await waitForAudit((l) => l.some((e) => e.op === '写入密钥'))
      await getSecret('file:k1')
      await getSecret('file:k1')
      await getSecret('file:k1', { purpose: { zh: '测试出口', en: 'test egress' }, via: 'unit' })
      const lines = await waitForAudit((l) => l.some((e) => e.op === '读取密钥'))
      const reads = lines.filter((e) => e.op === '读取密钥')
      expect(reads).toHaveLength(1)
      expect(reads[0].target).toBe('file:k1')
      expect(reads[0].detail).toContain('测试出口')
      expect(reads[0].detail).toContain('unit')
      expect(reads[0].detail).toMatch(/fp=[0-9a-f]{8}/)
      expect(fs.readFileSync(auditFile(), 'utf8')).not.toContain(PLAIN)
    } finally {
      s.restore()
    }
  })

  it('读取失败审计带 dedupe：同 purpose 连续失败只记一条（review 2026-12-14 P3）', async () => {
    const s = setup()
    try {
      // 空 plain ref 是「key_ref 缺失」形态，resolveSecret 抛 SecretsError（file 条目缺失返回
      // null 不抛，走的是 ok=true「未取到值」路径而非失败审计）
      await getSecret('', { purpose: { zh: '出口X', en: 'egress X' }, dedupe: 'udup' }).catch(() => {})
      await getSecret('', { purpose: { zh: '出口X', en: 'egress X' }, dedupe: 'udup' }).catch(() => {})
      await getSecret('', { purpose: { zh: '出口X', en: 'egress X' }, dedupe: 'udup' }).catch(() => {})
      const lines = await waitForAudit((l) => l.some((e) => e.op === '读取密钥' && !e.ok))
      expect(lines.filter((e) => !e.ok)).toHaveLength(1)
    } finally {
      s.restore()
    }
  })

  it('plain 内联 key_ref 的读取审计：target 用哨兵串，明文绝不落盘（review 2026-12-14 P1）', async () => {
    const s = setup()
    try {
      // 手编 plain 引用：ref 本身就是 key 明文本体（config.toml key_ref = "sk-..." 是合法形态）。
      // 审计 target 若原样落 ref 即把明文 key 写进明文 JSONL——必须换哨兵串
      const v = await getSecret(PLAIN, { purpose: { zh: 'attach 直连下发', en: 'attach direct' }, via: 'unit' })
      expect(v).toBe(PLAIN)
      const lines = await waitForAudit((l) => l.some((e) => e.op === '读取密钥'))
      const read = lines.find((e) => e.op === '读取密钥')!
      expect(read.target).toBe('(plain-inline)')
      expect(read.detail).toMatch(/fp=[0-9a-f]{8}/)
      expect(fs.readFileSync(auditFile(), 'utf8')).not.toContain(PLAIN)
    } finally {
      s.restore()
    }
  })

  it('同 key 两次读取 fp 可关联；dedupe 同键只记一条、轮换后再记', async () => {
    const s = setup()
    try {
      await setSecret('k1', PLAIN, 'file')
      await getSecret('file:k1', { purpose: { zh: '出口A', en: 'egress A' } })
      await getSecret('file:k1', { purpose: { zh: '出口A', en: 'egress A' } })
      const afterReads = await waitForAudit((l) => l.filter((e) => e.op === '读取密钥').length >= 2)
      const fps = afterReads.filter((e) => e.op === '读取密钥').map((e) => e.detail!.match(/fp=([0-9a-f]{8})/)![1])
      expect(new Set(fps).size).toBe(1) // 同 key 同指纹

      // dedupe：同 key 同 ns 第二次不再记
      await getSecret('file:k1', { purpose: { zh: '同步', en: 'sync' }, dedupe: 'sync-ns' })
      await getSecret('file:k1', { purpose: { zh: '同步', en: 'sync' }, dedupe: 'sync-ns' })
      const afterDedupe = await waitForAudit((l) => l.filter((e) => e.detail?.includes('同步')).length >= 1)
      expect(afterDedupe.filter((e) => e.detail?.includes('同步'))).toHaveLength(1)

      // 轮换后指纹变了 → dedupe 再放行一条
      await setSecret('k1', 'sk-ROTATED-KEY-9876543210', 'file')
      await getSecret('file:k1', { purpose: { zh: '同步', en: 'sync' }, dedupe: 'sync-ns' })
      const afterRotate = await waitForAudit((l) => l.filter((e) => e.detail?.includes('同步')).length >= 2)
      const syncLines = afterRotate.filter((e) => e.detail?.includes('同步'))
      expect(syncLines).toHaveLength(2)
      expect(new Set(syncLines.map((e) => e.detail!.match(/fp=([0-9a-f]{8})/)![1])).size).toBe(2)
    } finally {
      s.restore()
    }
  })

  it('读取失败（坏引用）也记审计：ok=false + err，并原样抛出', async () => {
    const s = setup()
    try {
      // 空 ref 落 plain 空值分支（key_ref 缺失场景），resolveSecret 抛 SecretsError
      await expect(getSecret('', { purpose: { zh: '测试', en: 'test' } })).rejects.toThrow(SecretsError)
      const lines = await waitForAudit((l) => l.some((e) => e.op === '读取密钥' && !e.ok))
      const hit = lines.find((e) => e.op === '读取密钥' && !e.ok)!
      expect(hit.target).toBe('')
      expect(hit.err).toBeTruthy()
    } finally {
      s.restore()
    }
  })
})

describe('密钥收口审计：CLI 告警与来源标注', () => {
  it('provider set-key 用字面量 --key：打印泄露面告警，审计 source=cli', async () => {
    const s = setup()
    const errs: string[] = []
    const logs: string[] = []
    const spLog = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(' '))
    })
    const spErr = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      errs.push(a.map(String).join(' '))
    })
    try {
      await mutateConfig((c) => {
        c.security = { store: 'file' }
        c.providers['pv'] = { name: 'pv', base_url: 'https://x.example.com', protocol: 'anthropic', auth_style: 'bearer', key_ref: 'plain:old' }
      })
      await cmdProviderSetKey('pv', { key: PLAIN })
      expect(errs.join('\n')).toContain('shell 历史')
      const lines = await waitForAudit((l) => l.some((e) => e.op === '写入密钥' && e.target === 'pv'))
      const hit = lines.find((e) => e.op === '写入密钥' && e.target === 'pv')!
      expect(hit.source).toBe('cli')
      expect(hit.detail).toContain('provider set-key')
      expect(fs.readFileSync(auditFile(), 'utf8')).not.toContain(PLAIN)
    } finally {
      spLog.mockRestore()
      spErr.mockRestore()
      s.restore()
    }
  })
})
