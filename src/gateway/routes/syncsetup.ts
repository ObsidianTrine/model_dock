/**
 * 多机同步设置端点（2026-11-28 船东决策：控制台开放同步配置，修订 design-cloud-sync §6.3 的
 * 「控制台不做同步配置」旧口径）。setup 复用 src/sync/setup.ts 的非交互核心 setupSyncTarget
 * （CLI 同源逻辑：目标已有清单按「加入」处理并先对远端包验口令，全新目标首推 rev 1）；
 * 口令只在请求体出现、只用于密钥派生，绝不进审计、日志与响应。
 * 预检只读不写：看 <dir>/modeldock-sync/manifest.json 在不在，前端据此分支
 * 加入 / 新建 / 孤岛警示 / 目录不可读 四态（消灭「路径填错静默变孤岛」的 CLI 时代陷阱）。
 */
import fs from 'node:fs'
import { expandRealHome } from '../../util/paths.js'
import { t, bi } from '../../util/i18n.js'
import { AdminCtx, jsonRequestBody, sendError } from '../admin-shared.js'
import { createLocaldirTarget } from '../../sync/targets/localdir.js'
import { setupSyncTarget } from '../../sync/setup.js'
import { readSyncState, updateSyncState } from '../../sync/state.js'

export async function hSyncPrecheck(c: AdminCtx): Promise<void> {
  const { req, res } = c
  const b = await jsonRequestBody(req)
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
  let manifest: { rev: number; ts: string; byDevid: string } | null = null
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
  const dir = typeof b.dir === 'string' ? b.dir.trim() : ''
  const passphrase = typeof b.passphrase === 'string' ? b.passphrase : ''
  if (!dir) return sendError(res, 400, t('目录不能为空', 'Directory cannot be empty'))
  if (!passphrase) return sendError(res, 400, t('同步口令不能为空', 'Sync passphrase cannot be empty'))
  // 与预检同口径：~ 按真实系统主目录展开成绝对路径再落 sync.json（sync.json 存绝对路径，
  // 引擎后续 readBlob/writeBlob 不再依赖任何 home 语义）
  const abs = expandRealHome(dir)
  try {
    const r = await setupSyncTarget({ kind: 'localdir', dir: abs } as import('../../sync/state.js').SyncTargetConfig, passphrase)
    // 口令绝不进审计：只记目录、加入/新建与版本号
    audit(
      bi('多机同步设置', 'Multi-machine sync setup'),
      dir,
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
    audit(bi('多机同步设置', 'Multi-machine sync setup'), dir, undefined, msg)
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
  audit(bi('多机同步暂停', 'Multi-machine sync paused'), st.target?.dir ?? '-', bi('网关运行中数秒内生效', 'takes effect within seconds on a running gateway'))
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, paused: true }))
}

export async function hSyncResume(c: AdminCtx): Promise<void> {
  const { res, audit } = c
  const st = await readSyncState()
  if (!st || st.mode !== 'target') {
    return sendError(res, 400, t('多机同步未启用', 'Multi-machine sync is not enabled'))
  }
  if (st.paused) await updateSyncState({ paused: false, lastError: null })
  audit(bi('多机同步恢复', 'Multi-machine sync resumed'), st.target?.dir ?? '-')
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, paused: false }))
}
