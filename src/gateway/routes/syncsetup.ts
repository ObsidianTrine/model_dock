/**
 * 多机同步设置端点（2026-11-28 船东决策：控制台开放同步配置，修订 design-cloud-sync §6.3 的
 * 「控制台不做同步配置」旧口径）。setup 复用 src/sync/setup.ts 的非交互核心 setupSyncTarget
 * （CLI 同源逻辑：目标已有清单按「加入」处理并先对远端包验口令，全新目标首推 rev 1）；
 * 口令只在请求体出现、只用于密钥派生，绝不进审计、日志与响应。
 * 预检只读不写：看 <dir>/modeldock-sync/manifest.json 在不在，前端据此分支
 * 加入 / 新建 / 孤岛警示 / 目录不可读 四态（消灭「路径填错静默变孤岛」的 CLI 时代陷阱）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { expandRealHome, modeldockDir } from '../../util/paths.js'
import { t, bi } from '../../util/i18n.js'
import { AdminCtx, jsonRequestBody, sendError } from '../admin-shared.js'
import { createLocaldirTarget } from '../../sync/targets/localdir.js'
import type { SyncManifest } from '../../sync/targets/types.js'
import { createWebdavTarget } from '../../sync/targets/webdav.js'
import { setupSyncTarget } from '../../sync/setup.js'
import { readSyncState, updateSyncState } from '../../sync/state.js'
import { invalidateOverviewCache } from '../overview-view.js'
import { stopSyncEngine, triggerSyncNow } from '../../sync/engine.js'
import type { TickOutcome } from '../../sync/engine.js'

export async function hSyncPrecheck(c: AdminCtx): Promise<void> {
  const { req, res } = c
  const b = await jsonRequestBody(req)
  const kind = b.kind === 'webdav' ? 'webdav' : 'localdir'
  let manifest: { rev: number; ts: string; byDevid: string } | null = null
  if (kind === 'webdav') {
    // WebDAV：凭据齐才预检（只读 PROPFIND），不可达/鉴权失败如实透传（不动目标）
    const url = typeof b.url === 'string' ? b.url.trim() : ''
    if (!url) return sendError(res, 400, t('WebDAV 地址不能为空', 'The WebDAV URL must not be empty'))
    const username = typeof b.username === 'string' ? b.username.trim() : ''
    const password = typeof b.password === 'string' ? b.password : ''
    if (!username || !password) return sendError(res, 400, t('WebDAV 用户名与密码不能为空', 'WebDAV username and password must not be empty'))
    try {
      manifest = await createWebdavTarget({ url, dir: typeof b.dir === 'string' ? b.dir.trim() : undefined, username, password }).readManifest()
    } catch (e) {
      return sendError(res, 400, (e as Error).message)
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    if (manifest) {
      res.end(JSON.stringify({ state: 'join', rev: manifest.rev, ts: manifest.ts, byDevid: manifest.byDevid }))
    } else {
      res.end(JSON.stringify({ state: 'new' }))
    }
    return
  }
  const dir = typeof b.dir === 'string' ? b.dir.trim() : ''
  if (!dir) return sendError(res, 400, t('目录不能为空', 'Directory cannot be empty'))
  // 同步目标指向机器上真实的网盘挂载点：~ 必须按真实系统主目录展开（沙箱语义的 expandHome
  // 会把 ~/… 展开进 FAKE_HOME，dev 沙箱里整个向导全废——2026-11-28 实测）。预检只读不写。
  const abs = expandRealHome(dir)
  let dirExists = false
  try {
    dirExists = fs.statSync(abs).isDirectory()
  } catch {
    dirExists = false
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  if (!dirExists) {
    res.end(JSON.stringify({ state: 'notfound', resolved: abs }))
    return
  }
  try {
    manifest = await createLocaldirTarget(abs).readManifest()
  } catch (e) {
    // manifest 存在但损坏：如实报错（不动目标）——用户可换目录或走 CLI 排障
    return sendError(res, 400, (e as Error).message)
  }
  if (manifest) {
    res.end(JSON.stringify({ state: 'join', rev: manifest.rev, ts: manifest.ts, byDevid: manifest.byDevid }))
    return
  }
  res.end(JSON.stringify({ state: 'warn', dirExists: true }))
}

export async function hSyncSetup(c: AdminCtx): Promise<void> {
  const { req, res, audit } = c
  const b = await jsonRequestBody(req)
  const kind = b.kind === 'webdav' ? 'webdav' : 'localdir'
  const passphrase = typeof b.passphrase === 'string' ? b.passphrase : ''
  if (!passphrase) return sendError(res, 400, t('同步口令不能为空', 'Sync passphrase cannot be empty'))
  let targetCfg: import('../../sync/state.js').SyncTargetConfig
  let auditTarget: string
  if (kind === 'webdav') {
    const url = typeof b.url === 'string' ? b.url.trim() : ''
    if (!url) return sendError(res, 400, t('WebDAV 地址不能为空', 'The WebDAV URL must not be empty'))
    const username = typeof b.username === 'string' ? b.username.trim() : ''
    const password = typeof b.password === 'string' ? b.password : ''
    if (!username || !password) return sendError(res, 400, t('WebDAV 用户名与密码不能为空', 'WebDAV username and password must not be empty'))
    const dir = typeof b.dir === 'string' ? b.dir.trim() : undefined
    targetCfg = { kind: 'webdav', url, dir, username, password }
    auditTarget = url + (dir ? '/' + dir : '')
  } else {
    const dir = typeof b.dir === 'string' ? b.dir.trim() : ''
    if (!dir) return sendError(res, 400, t('目录不能为空', 'Directory cannot be empty'))
    // 与预检同口径：~ 按真实系统主目录展开成绝对路径再落 sync.json（sync.json 存绝对路径，
    // 引擎后续 readBlob/writeBlob 不再依赖任何 home 语义）
    targetCfg = { kind: 'localdir', dir: expandRealHome(dir) }
    auditTarget = dir
  }
  try {
    const r = await setupSyncTarget(targetCfg, passphrase)
    // 口令绝不进审计：只记目录、加入/新建与版本号
    invalidateOverviewCache() // sync 态已变：overview 6s TTL 旧串立即失效，5s 轮询即刻看到
    audit(
      bi('多机同步设置', 'Multi-machine sync setup'),
      auditTarget,
      bi(
        r.joined ? '加入既有同步（第 {rev} 版）' : '新建同步谱系（第 1 版）',
        r.joined ? 'joined existing sync (rev {rev})' : 'created new sync lineage (rev 1)',
        { rev: r.rev }
      )
    )
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        ok: true,
        joined: r.joined,
        rev: r.rev,
        providers: r.report ? r.report.providers.length : 0,
        profiles: r.report ? r.report.profiles.length : 0,
        presets: r.report ? r.report.presetCount : 0,
        scheduleRules: r.report ? r.report.scheduleRules : 0,
        envKeyRefs: r.report ? r.report.envKeyRefs : [],
        missingKeys: r.report ? r.report.missingKeys : [],
      })
    )
  } catch (e) {
    const msg = (e as Error).message
    audit(bi('多机同步设置', 'Multi-machine sync setup'), auditTarget, undefined, msg)
    sendError(res, 400, msg)
  }
}

export async function hSyncPause(c: AdminCtx): Promise<void> {
  const { res, audit } = c
  const st = await readSyncState()
  if (!st || st.mode !== 'target') {
    return sendError(res, 400, t('多机同步未启用', 'Multi-machine sync is not enabled'))
  }
  if (!st.paused) await updateSyncState({ paused: true })
  invalidateOverviewCache() // sync 态已变：overview 旧串失效（否则轮询最慢 6s 内继续报旧态）
  audit(bi('多机同步暂停', 'Multi-machine sync paused'), st.target?.dir ?? '-', bi('网关运行中数秒内生效', 'takes effect within seconds on a running gateway'))
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, paused: true }))
}

/** POST /_modeldock/sync/now：手动「立即同步」（sync-link-health 面板按钮）。
 *  对当前挂载循环触发一次 tick（raw：错误直接抛出，就近回显给用户，不污染自动健康度——
 *  手动验证不写 lastError、不动 consecutiveFailures）。返回 outcome 供前端映射人话。 */
const SYNC_NOW_LABEL: Record<TickOutcome, { zh: string; en: string }> = {
  pushed: { zh: '本机改动已推送', en: 'Local changes pushed' },
  pulled: { zh: '已应用其他机器的最新配置', en: 'Applied the latest config from other machines' },
  idle: { zh: '链路正常，暂无需要同步的改动', en: 'Link healthy, nothing to sync' },
  conflict: { zh: '检测到两端改动，已按冲突流程处理（本机改动有快照）', en: 'Changes on both ends; conflict flow handled (local changes snapshotted)' },
  skipped: { zh: '当前不在同步运行态（未配置或已暂停）', en: 'Sync is not running (not configured or paused)' },
}

export async function hSyncNow(c: AdminCtx): Promise<void> {
  const { res, audit } = c
  const st = await readSyncState()
  if (!st || st.mode === 'off') {
    return sendError(res, 400, t('多机同步未启用', 'Multi-machine sync is not enabled'))
  }
  if (st.paused) {
    return sendError(res, 400, t('多机同步已暂停，恢复后再试', 'Multi-machine sync is paused; resume first'))
  }
  const tick = triggerSyncNow()
  if (!tick) {
    return sendError(res, 503, t('同步引擎未在运行（可能刚重启，稍候再试）', 'Sync engine is not running (possibly just restarted; retry shortly)'))
  }
  let outcome: TickOutcome
  try {
    outcome = await tick
  } catch (e) {
    audit(bi('立即同步', 'Sync now'), bi('失败', 'failed'), undefined, (e as Error).message)
    return sendError(res, 502, t('同步失败：{msg}', 'Sync failed: {msg}', { msg: (e as Error).message }), t('检查同步目标（网盘客户端 / WebDAV 地址）是否可达后重试', 'Check that the sync target (drive client / WebDAV URL) is reachable, then retry'))
  }
  audit(bi('立即同步', 'Sync now'), SYNC_NOW_LABEL[outcome])
  invalidateOverviewCache() // 手动 tick 可能推进 lastAppliedRev/lastPushTs：overview 旧串失效即时回真态
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, outcome, label: SYNC_NOW_LABEL[outcome] }))
}

export async function hSyncResume(c: AdminCtx): Promise<void> {
  const { res, audit } = c
  const st = await readSyncState()
  if (!st || st.mode !== 'target') {
    return sendError(res, 400, t('多机同步未启用', 'Multi-machine sync is not enabled'))
  }
  if (st.paused) await updateSyncState({ paused: false, lastError: null })
  invalidateOverviewCache()
  audit(bi('多机同步恢复', 'Multi-machine sync resumed'), st.target?.dir ?? '-')
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, paused: false }))
}


/** 解除本机的多机同步（工业级，2026-11-28 船东拍板）：仅本机退出——停引擎 + 自动备份 sync.json
 *  （sync.json.bak-<时间戳>）+ 写 mode:off；网盘谱系与其他机器零影响；本机配置原样保留。
 *  写审计（不含口令）。前端两步确认后才调用本端点。 */
export async function hSyncDetach(c: AdminCtx): Promise<void> {
  const { res, audit } = c
  const st = await readSyncState()
  if (!st || st.mode !== 'target') {
    return sendError(res, 400, t('多机同步未启用', 'Multi-machine sync is not enabled'))
  }
  const dir = st.target?.dir ?? '-'
  // 备份当前同步状态（可恢复锚点）：同目录旁路副本，不动引擎读写的 sync.json 本体
  let backup: string | null = null
  try {
    const src = path.join(modeldockDir(), 'sync.json')
    if (fs.existsSync(src)) {
      backup = src + '.bak-detach-' + Date.now()
      fs.copyFileSync(src, backup)
      try { fs.chmodSync(backup, 0o600) } catch { /* 平台差异不阻断 */ }
    }
  } catch {
    backup = null // 备份失败不阻断解除主流程（审计如实记录）
  }
  await stopSyncEngine()
  await updateSyncState({ mode: 'off', paused: false, lastError: null, lastConflictTs: null })
  invalidateOverviewCache() // 解除即失效：徽标/轮询立刻回「未配置」，不吃 6s TTL 旧串
  const detail = backup
    ? bi('仅本机退出：引擎已停、状态已备份（' + backup + '）', 'local detach only: engine stopped, state backed up (' + backup + ')')
    : bi('仅本机退出：引擎已停（无状态文件可备份）', 'local detach only: engine stopped (no state file to back up)')
  audit(bi('多机同步解除', 'Multi-machine sync detached'), dir, detail)
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, backup: backup ?? null }))
}

/** 谱系成员（设备名清单）：读当前目标 manifest 的 devices 登记表（推送/加入时自动登记本机名）。
 *  供状态面板「谱系成员」行按需拉取——overview 2s 轮询不背这个 IO（网盘文件读有延迟抖动）。 */
export async function hSyncMembers(c: AdminCtx): Promise<void> {
  const { res } = c
  const st = await readSyncState()
  if (!st || st.mode !== 'target' || !st.target) {
    return sendError(res, 400, t('多机同步未启用', 'Multi-machine sync is not enabled'))
  }
  let manifest: SyncManifest | null = null
  try {
    manifest = st.target.kind === 'webdav'
      ? await createWebdavTarget(st.target).readManifest()
      : await createLocaldirTarget(st.target.dir ?? '-').readManifest()
  } catch (e) {
    return sendError(res, 400, (e as Error).message)
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, devid: st.devid, deviceName: st.deviceName, devices: manifest?.devices ?? null }))
}