import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fakeHome } from './helpers.js'
import { loadConfig, saveConfig } from '../src/config/store.js'
import { setSecret, makeKeyRef } from '../src/config/secrets.js'
import { CloudStore } from '../src/cloud/store.js'
import { createCloudServer } from '../src/cloud/server.js'
import { enrollCloud } from '../src/sync/setup.js'
import { safeSyncTick, syncStatus } from '../src/sync/engine.js'
import { readSyncState, updateSyncState, type SyncState } from '../src/sync/state.js'
import { mutateConfig } from '../src/config/store.js'
import { collectSyncdoc } from '../src/sync/collect.js'
import { hashDoc, keysFromState } from '../src/sync/runtime.js'
import { sealWithKeys } from '../src/sync/crypto.js'
import type { Config } from '../src/config/types.js'

// cloudHeartbeat 的 desired 状态机回归（审查项 P2-11）：云端心跳走真实协议，用「真云端入网 +
// 手写心跳假件」驱动，不 mock undici（singleFork 跨文件 mock 雷区）。真云端只负责入网拿到合法
// state（key cache 等），心跳阶段把 cloud.url 指向假件——desiredProfile/desiredTs 完全可控。
const h = fakeHome()

const applied: string[] = []
let hbReply: Record<string, unknown> = {}
let hbRaw: string | null = null // 非 null 时心跳原样回该串（反代错误页场景）
let docReqs = 0 // 心跳之后到达的文档同步请求数（验证 desired 应用失败不阻断后续推拉）
let docReply: { rev: number; envelope: string; ts: string; byDevid: string } | null = null // 非 null = 文档端点回该载荷

const fake = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url?.includes('/v1/heartbeat')) {
    req.resume()
    req.on('end', () => {
      if (hbRaw !== null) {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end(hbRaw)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(hbReply))
    })
    return
  }
  docReqs++
  // 文档同步可编程回复（review 2026-12-14 P2 冲突吸收用例）：docReply 非 null 时按
  // GET /v1/doc 契约回 {rev, envelope, ts, byDevid}；null 维持旧行为 500
  if (docReply !== null && req.method === 'GET' && req.url?.includes('/v1/doc')) {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(docReply))
    })
    return
  }
  // 心跳之后的文档同步一律 500：safeSyncTick 记账后返回 skipped，不影响心跳断言
  res.writeHead(500)
  res.end('nope')
})

const cloudDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-cloud-hb-'))
const cloudStore = new CloudStore(cloudDataDir)
const cloudServer = createCloudServer(cloudStore, { consoleToken: 'mdkcloud_' + 'c'.repeat(32), rateLimitPerMin: 10_000 })
let cloudPort = 0
let fakePort = 0

afterAll(async () => {
  await new Promise<void>((resolve) => cloudServer.close(() => resolve()))
  await new Promise<void>((resolve) => fake.close(() => resolve()))
  cloudStore.close()
  await fs.promises.rm(cloudDataDir, { recursive: true, force: true }).catch(() => {})
  h.restore()
})

async function listen0(srv: http.Server): Promise<number> {
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
  return (srv.address() as net.AddressInfo).port
}

async function seedBase(): Promise<void> {
  await setSecret('ark', 'sk-ark-plaintext', 'file')
  await saveConfig({
    version: 1,
    language: 'zh',
    active_profile: 'main',
    security: { store: 'file' },
    providers: {
      ark: { base_url: 'https://ark.example.com/api', protocol: 'anthropic', auth_style: 'bearer', key_ref: makeKeyRef('file', 'ark') },
    },
    profiles: { main: { provider: 'ark', default_model: 'auto' } },
    gateway: { port: 12345 },
  } as unknown as Config)
}

beforeAll(async () => {
  cloudPort = await listen0(cloudServer)
  fakePort = await listen0(fake)
  await seedBase()
  const res = await fetch(`http://127.0.0.1:${cloudPort}/v1/paircode`, {
    method: 'POST',
    headers: { authorization: `Bearer ${'mdkcloud_' + 'c'.repeat(32)}`, 'content-type': 'application/json' },
    body: '{}',
  })
  const { pairCode } = (await res.json()) as { pairCode: string }
  await enrollCloud(`http://127.0.0.1:${cloudPort}`, pairCode, 'enroll-passphrase-1')
  const st = await readSyncState()
  if (!st?.cloud) throw new Error('入网后应有 cloud 状态')
  await updateSyncState({ cloud: { ...st.cloud, url: `http://127.0.0.1:${fakePort}` } })
})

async function tick(): Promise<string> {
  applied.length = 0
  return safeSyncTick({ applySwitch: async (svc) => { applied.push(svc) } })
}

async function setSwitchAnchor(iso: string | null): Promise<void> {
  await updateSyncState({ lastLocalSwitchTs: iso } as Partial<SyncState>)
}

describe('cloudHeartbeat desired 状态机（P2-11 回归）', () => {
  it('新指令（desired 更新于本机最近切换之后）→ 应用切换', async () => {
    await setSwitchAnchor(null)
    hbReply = { desiredProfile: 'other-svc', desiredTs: new Date().toISOString() }
    const outcome = await tick()
    expect(applied).toEqual(['other-svc'])
    expect(outcome).toBe('skipped') // 心跳后文档同步被假件 500 拒绝，记账为 skipped
  })

  it('畸形 desiredTs（NaN 防绕过回归）→ 不应用', async () => {
    await setSwitchAnchor(null)
    hbReply = { desiredProfile: 'other-svc', desiredTs: 'not-a-date' }
    await tick()
    expect(applied).toEqual([])
  })

  it('旧指令（desired 不晚于本机最近切换）→ 不应用，本机手动切换优先', async () => {
    await setSwitchAnchor(new Date(Date.now() + 3_600_000).toISOString())
    hbReply = { desiredProfile: 'other-svc', desiredTs: new Date().toISOString() }
    await tick()
    expect(applied).toEqual([])
    await setSwitchAnchor(null)
  })

  it('desired 与当前 provider 一致 → 不应用', async () => {
    const cfg = await loadConfig()
    expect(cfg.profiles[cfg.active_profile!]?.provider).toBe('ark')
    hbReply = { desiredProfile: 'ark', desiredTs: new Date().toISOString() }
    await tick()
    expect(applied).toEqual([])
  })

  it('心跳 200 但体非 JSON（反代错误页）→ 显式报错记账，不应用切换', async () => {
    await setSwitchAnchor(null)
    hbRaw = '<html>502 Bad Gateway</html>'
    try {
      const outcome = await tick()
      expect(outcome).toBe('skipped')
      // 修复前记的是裸 SyntaxError（"Unexpected token '<'"）无从排查；修复后报可定位的云端异常
      expect((await syncStatus()).lastError).toContain('非 JSON')
    } finally {
      hbRaw = null
    }
    expect(applied).toEqual([])
  })

  it('applySwitch 抛错 → 只记错，本 tick 文档同步照常走（P1 回归）', async () => {
    await setSwitchAnchor(null)
    hbReply = { desiredProfile: 'other-svc', desiredTs: new Date().toISOString() }
    docReqs = 0
    // desired 指向本机没有的服务：switchToService 会 throw。修复前异常冒泡中止整个 tick，
    // 文档推拉全部停摆、每 60s 永续重试不收敛；修复后只记错、继续推拉。
    const outcome = await safeSyncTick({ applySwitch: async () => { throw new Error('unknown service: other-svc') } })
    expect(docReqs).toBeGreaterThan(0)
    expect(outcome).toBe('skipped') // 文档端点被假件 500 拒绝，记账 skipped
  })

  it('云端 desired 切换的本地落实不算本地未推改动：不判冲突、不写 lastConflictTs（review 2026-12-14 P2）', async () => {
    // 场景：云端「应用到全部」下发切换 + 另一台机器恰推了新版本。旧实现：切换新建的 profile
    // 被冲突判定当成本地未推改动 → 假冲突快照 + applySyncdoc 把刚建的路由整包覆盖回滚。
    // 现实现：本地增量恰为这次切换（切换前哈希==基线 && 切换后哈希==当前）→ 不判冲突，按 pulled 走
    await seedBase()
    const baseline = hashDoc((await collectSyncdoc()).doc)
    await updateSyncState({ lastSyncedHash: baseline, lastAppliedRev: 4 } as Partial<SyncState>)
    // 远端新版本：用入网时的在册密钥封一份等价文档（另一台机器推的 rev 9——密钥同谱系才解得开，
    // 引擎的 openWithKeys 只认 sync.json 缓存密钥，不信封内 KDF 参数重新派生）
    const st0 = await readSyncState()
    const env = sealWithKeys((await collectSyncdoc()).doc, keysFromState(st0!))
    docReply = { rev: 9, envelope: JSON.stringify(env), ts: new Date().toISOString(), byDevid: 'other-machine' }
    hbReply = { desiredProfile: 'other-svc', desiredTs: new Date().toISOString() }
    try {
      const outcome = await safeSyncTick({
        applySwitch: async (svc) => {
          // 真改 config（等价 switchToService 的可同步态副作用：新建 profile + 翻 active_profile）
          await mutateConfig((c) => {
            c.providers[svc] = { base_url: 'https://other.example.com', protocol: 'anthropic', auth_style: 'bearer', key_ref: 'env:NO_SUCH_VAR' }
            c.profiles[`auto-${svc}`] = { provider: svc, default_model: 'auto' }
            c.active_profile = `auto-${svc}`
          })
          applied.push(svc)
        },
      })
      expect(applied).toEqual(['other-svc'])
      expect(outcome).toBe('pulled')
      const st = await readSyncState()
      expect(st?.lastConflictTs ?? null).toBeNull()
      expect(st?.lastAppliedRev).toBe(9)
    } finally {
      docReply = null
      hbReply = {}
    }
  })
})
