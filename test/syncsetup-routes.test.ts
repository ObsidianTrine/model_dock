// sync-setup-wizard：多机同步设置端点 E2E。全链走 server.listen(0) 随机端口 + fakeHome 隔离，
// 无模块 mock（isolate:false 雷区规避）。覆盖：预检四态（notfound/warn/join）、setup 新建→加入、
// 口令不符 400 且目标不污染（rev 不前进）、暂停/恢复幂等、鉴权负例 401、参数守卫 400。
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { fakeHome } from './helpers.js'
import { buildRuntime } from '../src/gateway/state.js'
import { stopSyncEngine } from '../src/sync/engine.js'
import { createGatewayServer } from '../src/gateway/server.js'
import { readSyncState } from '../src/sync/state.js'
import { modeldockDir } from '../src/util/paths.js'
import { overviewCache } from '../src/gateway/overview-view.js'
import type { Config } from '../src/config/types.js'

const ADMIN = 'admin-tok'

function listenEphemeral(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  })
}

function request(port: number, reqPath: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, headers, method: body !== undefined ? 'POST' : 'GET' }, (res) => {
      let data = ''
      res.on('data', (c) => (data += c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function adminPost(port: number, reqPath: string, body: unknown): Promise<{ status: number; body: string }> {
  return request(port, reqPath, { 'content-type': 'application/json', 'x-modeldock-admin': ADMIN }, JSON.stringify(body))
}

function baseConfig(): Config {
  return {
    version: 1,
    active_profile: 'demo',
    security: { store: 'file' },
    providers: { A: { name: 'A', base_url: 'http://a.example', protocol: 'anthropic', auth_style: 'bearer', key_ref: 'k1' } },
    profiles: { demo: { provider: 'A', default_model: 'm1' } },
    harness: {},
  } as never as Config
}

async function setup() {
  const h = fakeHome()
  const rt = buildRuntime(baseConfig(), ADMIN)
  const server = createGatewayServer(rt, { port: 0, autoHolidayRefresh: false, autoCatalogRefresh: false, autoModelProbe: false })
  const port = await listenEphemeral(server)
  return {
    port,
    close: () => {
      server.closeAllConnections?.()
      server.close()
      h.restore()
    },
  }
}

describe('POST /sync/now 立即同步（sync-link-health）', () => {
  it('未配置 → 400；已配置但引擎未挂载 → 503 可操作文案', async () => {
    const s = await setup()
    try {
      const r1 = await adminPost(s.port, '/_modeldock/sync/now', {})
      expect(r1.status).toBe(400)
      expect(r1.body).toContain('多机同步未启用')
      // 种一个已配置态但保证引擎单例为空（防顺序耦合：其他用例可能残留 active loop）
      await stopSyncEngine()
      const { updateSyncState } = await import('../src/sync/state.js')
      const { keysToCache } = await import('../src/sync/runtime.js')
      const { deriveSyncKeys } = await import('../src/sync/crypto.js')
      const { randomBytes } = await import('node:crypto')
      const keys = deriveSyncKeys('pw', randomBytes(16), randomBytes(32))
      await updateSyncState({ mode: 'target', target: { kind: 'localdir', dir: '/tmp/sync-now-nonexist' }, key: keysToCache(keys) })
      const r2 = await adminPost(s.port, '/_modeldock/sync/now', {})
      expect(r2.status).toBe(503)
      expect(r2.body).toContain('同步引擎未在运行')
    } finally {
      s.close()
    }
  })
})

describe('多机同步设置端点（sync-setup-wizard）', () => {
  it('全链：预检 warn/notfound → setup 新建 rev1 → 预检 join → 加入 → 口令错 400 不污染 → 暂停/恢复幂等', async () => {
    const s = await setup()
    // 模拟网盘目录：放系统临时目录（测试指南口径），finally 清理
    const drive = fs.mkdtempSync(path.join(os.tmpdir(), 'mdk-drive-sim-'))
    try {
      // ① 目录存在但无谱系 → warn（孤岛警示态）
      let r = await adminPost(s.port, '/_modeldock/sync/precheck', { dir: drive })
      expect(r.status).toBe(200)
      expect(JSON.parse(r.body).state).toBe('warn')
      // ② 目录不存在 → notfound
      r = await adminPost(s.port, '/_modeldock/sync/precheck', { dir: path.join(drive, 'nope') })
      expect(JSON.parse(r.body).state).toBe('notfound')
      // ③ setup 新建：本机为第 1 版，sync.json 落盘
      r = await adminPost(s.port, '/_modeldock/sync/setup', { dir: drive, passphrase: 'pass-1234' })
      expect(r.status).toBe(200)
      const created = JSON.parse(r.body)
      expect(created.joined).toBe(false)
      expect(created.rev).toBe(1)
      expect((await readSyncState())?.mode).toBe('target')
      // ④ 预检变 join（谱系已在）
      r = await adminPost(s.port, '/_modeldock/sync/precheck', { dir: drive })
      const joined = JSON.parse(r.body)
      expect(joined.state).toBe('join')
      expect(joined.rev).toBe(1)
      // ⑤ 同口令加入：joined=true
      r = await adminPost(s.port, '/_modeldock/sync/setup', { dir: drive, passphrase: 'pass-1234' })
      expect(JSON.parse(r.body).joined).toBe(true)
      // ⑥ 口令不符 → 400，目标不污染（rev 不前进）
      r = await adminPost(s.port, '/_modeldock/sync/setup', { dir: drive, passphrase: 'wrong-pass' })
      expect(r.status).toBe(400)
      r = await adminPost(s.port, '/_modeldock/sync/precheck', { dir: drive })
      expect(JSON.parse(r.body).rev).toBe(1)
      // ⑥b ~ 按真实系统主目录展开（沙箱 FAKE_HOME 不得吞掉 ~）：resolved 字段钉住契约
      r = await adminPost(s.port, '/_modeldock/sync/precheck', { dir: '~/no-such-thing-xyz' })
      const nf = JSON.parse(r.body)
      expect(nf.state).toBe('notfound')
      expect(nf.resolved).toBe(path.join(os.homedir(), 'no-such-thing-xyz'))
      // ⑦ 暂停/恢复：幂等、状态落盘
      r = await adminPost(s.port, '/_modeldock/sync/pause', {})
      expect(JSON.parse(r.body).paused).toBe(true)
      r = await adminPost(s.port, '/_modeldock/sync/pause', {})
      expect(JSON.parse(r.body).paused).toBe(true)
      expect((await readSyncState())?.paused).toBe(true)
      expect(overviewCache).toBeNull() // 状态变更端点必须失效 overview 缓存（轮询不吃 6s 旧串）
      r = await adminPost(s.port, '/_modeldock/sync/resume', {})
      expect(JSON.parse(r.body).paused).toBe(false)
      expect((await readSyncState())?.paused).toBe(false)
    } finally {
      fs.rmSync(drive, { recursive: true, force: true })
      s.close()
    }
  })

  it('解除（detach）：备份 sync.json → mode off → 幂等 400；members 返回设备名登记', async () => {
    const s = await setup()
    const drive = fs.mkdtempSync(path.join(os.tmpdir(), 'mdk-drive-detach-'))
    try {
      let r = await adminPost(s.port, '/_modeldock/sync/setup', { dir: drive, passphrase: 'pass-1234' })
      expect(r.status).toBe(200)
      // members：manifest.devices 已在 setup 时登记本机名
      r = await request(s.port, '/_modeldock/sync/members', { 'x-modeldock-admin': ADMIN })
      const members = JSON.parse(r.body)
      expect(members.ok).toBe(true)
      expect(members.devices[Object.keys(members.devices)[0]]).toBeTruthy()
      expect(members.devid).toBeTruthy()
      // 解除：200 + mode off + 备份文件存在
      r = await adminPost(s.port, '/_modeldock/sync/detach', {})
      expect(r.status).toBe(200)
      const st = await readSyncState()
      expect(st?.mode).toBe('off')
      const backup = fs.readdirSync(modeldockDir()).find((f) => f.startsWith('sync.json.bak-detach-'))
      expect(backup).toBeTruthy()
      // 幂等守卫：已解除再解除 → 400
      r = await adminPost(s.port, '/_modeldock/sync/detach', {})
      expect(r.status).toBe(400)
      // members：未启用 → 400
      r = await request(s.port, '/_modeldock/sync/members', { 'x-modeldock-admin': ADMIN })
      expect(r.status).toBe(400)
    } finally {
      fs.rmSync(drive, { recursive: true, force: true })
      s.close()
    }
  })

  it('WebDAV 全链：预检 join（假 DAV）→ setup 加入 → detach；凭据缺失 400', async () => {
    const s = await setup()
    // 假 DAV：先用 localdir 在临时目录造一个真实谱系（同口令），manifest/blob 喂给服务器——
    // join 需读 blob 信封做 KDF 验口令，手捏 JSON 过不了
    const { setupSyncTarget } = await import('../src/sync/setup.js')
    const lineage = fs.mkdtempSync(path.join(os.tmpdir(), 'mdk-wd-lineage-'))
    await setupSyncTarget({ kind: 'localdir', dir: lineage }, 'pass-1234')
    const lRoot = path.join(lineage, 'modeldock-sync')
    const lManifest = fs.readFileSync(path.join(lRoot, 'manifest.json'), 'utf8')
    const lManifestObj = JSON.parse(lManifest)
    const blobText = fs.readFileSync(path.join(lRoot, lManifestObj.blobRef), 'utf8')
    let manifestText = lManifest
    const dav = http.createServer((req, res) => {
      const url = req.url ?? ''
      if (!url.includes('/modeldock-sync/')) {
        res.statusCode = 404
        res.end()
        return
      }
      if ((req.headers.authorization ?? '') !== 'Basic ' + Buffer.from('user@app:apppass').toString('base64')) {
        res.statusCode = 401
        res.end('unauthorized')
        return
      }
      if (url.includes('/blobs/')) {
        res.setHeader('content-type', 'application/json')
        res.end(blobText)
        return
      }
      res.setHeader('content-type', 'application/json')
      res.end(manifestText)
    })
    const davPort = await listenEphemeral(dav)
    try {
      // 凭据缺失 → 400
      let r = await adminPost(s.port, '/_modeldock/sync/precheck', { kind: 'webdav', url: `http://127.0.0.1:${davPort}` })
      expect(r.status).toBe(400)
      // 预检 join
      r = await adminPost(s.port, '/_modeldock/sync/precheck', { kind: 'webdav', url: `http://127.0.0.1:${davPort}`, username: 'user@app', password: 'apppass' })
      expect(r.status).toBe(200)
      const pre = JSON.parse(r.body)
      expect(pre.state).toBe('join')
      expect(pre.rev).toBe(1)
      // setup 加入（webdav）
      r = await adminPost(s.port, '/_modeldock/sync/setup', { kind: 'webdav', url: `http://127.0.0.1:${davPort}`, username: 'user@app', password: 'apppass', passphrase: 'pass-1234' })
      expect(r.status).toBe(200)
      const created = JSON.parse(r.body)
      expect(created.joined).toBe(true)
      expect(created.rev).toBe(1)
      const st = await readSyncState()
      expect(st?.target?.kind).toBe('webdav')
      // members：webdav 目标也能读 devices
      r = await request(s.port, '/_modeldock/sync/members', { 'x-modeldock-admin': ADMIN })
      expect(r.status).toBe(200)
      expect(JSON.parse(r.body).ok).toBe(true)
      // 口令不符 → 400（目标不污染：rev 仍 1）
      r = await adminPost(s.port, '/_modeldock/sync/setup', { kind: 'webdav', url: `http://127.0.0.1:${davPort}`, username: 'user@app', password: 'apppass', passphrase: 'wrong-pass' })
      expect(r.status).toBe(400)
      r = await adminPost(s.port, '/_modeldock/sync/precheck', { kind: 'webdav', url: `http://127.0.0.1:${davPort}`, username: 'user@app', password: 'apppass' })
      expect(JSON.parse(r.body).rev).toBe(1)
      // 解除
      r = await adminPost(s.port, '/_modeldock/sync/detach', {})
      expect(r.status).toBe(200)
      expect((await readSyncState())?.mode).toBe('off')
    } finally {
      dav.close()
      s.close()
      fs.rmSync(lineage, { recursive: true, force: true })
    }
  })

  it('守卫：无 admin 头 401、空目录 400、无口令 400', async () => {
    const s = await setup()
    try {
      const r = await request(s.port, '/_modeldock/sync/precheck', { 'content-type': 'application/json' }, JSON.stringify({ dir: '/tmp' }))
      expect(r.status).toBe(401)
      const r2 = await adminPost(s.port, '/_modeldock/sync/precheck', { dir: '   ' })
      expect(r2.status).toBe(400)
      const r3 = await adminPost(s.port, '/_modeldock/sync/setup', { dir: 'x' })
      expect(r3.status).toBe(400)
    } finally {
      s.close()
    }
  })
})
