/**
 * 同步引擎（docs/design/design-cloud-sync.md §6.2/§7.4-7.5）：推送/拉取/冲突(D6) + 轮询 + 本地变更即时推(防抖 3s)。
 * target 模式 120s±30%；cloud 模式 60s±20%（心跳兼轮询，D4 分钟级语义）并在 tick 内做 desired 应用。
 * 网关进程内挂载（remountSyncEngine）；CLI status/overview 只读 syncStatus()。
 * 关键不变式：lastSyncedHash = 本机最近一次推/拉后的可同步态指纹——tick 据此区分「本地有未推改动」与「远端有新版本」，
 * 两者同时成立 → D6 冲突（远端胜、本地待推内容快照后丢弃，绝不自动合并）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { request } from 'undici'
import { applySyncdoc, collectSyncdoc } from './collect.js'
import { openWithKeys, sealWithKeys } from './crypto.js'
import { hashDoc, keysFromState, targetFromState } from './runtime.js'
import { blobRefOf, type SyncManifest } from './targets/types.js'
import { loadConfig, configLockPath } from '../config/store.js'
import { debugLog, debugOn } from '../gateway/state/debuglog.js'
import { withFileLock } from '../util/fsx.js'
import { readSyncState, updateSyncState, type SyncState } from './state.js'
import { validateSyncdoc, type Syncdoc } from './types.js'
import { VERSION } from '../version.js'
import { atomicWrite } from '../util/fsx.js'
import { backupsDir, displayPath, modeldockDir } from '../util/paths.js'
import { t } from '../util/i18n.js'

export const DEFAULT_POLL_MS = 120_000
export const DEFAULT_DEBOUNCE_MS = 3_000
/** cloud 模式轮询（=心跳周期，D4：分钟级生效） */
export const CLOUD_POLL_MS = 60_000
const CLOUD_TIMEOUT_MS = 10_000

export interface SyncHooks {
  log?: (line: string) => void
  /** cloud 模式 desired 应用回调（网关注入：switchToService + reloadRuntime） */
  applySwitch?: (serviceId: string) => Promise<void>
}

export type TickOutcome = 'pushed' | 'pulled' | 'conflict' | 'idle' | 'skipped'

function syncModeReady(state: SyncState | null): boolean {
  if (!state || state.paused || !state.key) return false
  if (state.mode === 'target') return !!state.target
  if (state.mode === 'cloud') return !!state.cloud
  return false
}

/** tick 期间 home 稳定性校验：env 被切走（测试收尾 restoreHomes）后，在飞 tick 的后续写盘
 *  （apply 改 config、updateSyncState 簿记）会按「当时的」home 解析路径——入口钉扎检查管不住
 *  已开始的 tick，写盘前再校验一次才闭环。抛错走 safeSyncTick 的记账/跳过路径。 */
function assertStableHome(homeAtStart: string): void {
  if (modeldockDir() === homeAtStart) return
  throw new Error(
    t(
      '[modeldock] 同步 tick 期间 home 已变化（{a} → {b}）：中止本 tick，防止配置与簿记写错 home',
      '[modeldock] Home changed mid-tick ({a} → {b}): aborting this tick to avoid writing the wrong home',
      { a: displayPath(homeAtStart), b: displayPath(modeldockDir()) }
    )
  )
}

/** 单次 tick（读 sync.json → 比对 manifest → 拉取或推送；cloud 模式附带心跳与 desired 应用）。状态不满足返回 'skipped' */
export async function syncTickOnce(opts?: SyncHooks): Promise<TickOutcome> {
  const homeAtStart = modeldockDir()
  const state = await readSyncState()
  if (!syncModeReady(state) || !state) return 'skipped'
  const keys = keysFromState(state)
  const target = targetFromState(state)
  const now = new Date().toISOString()

  // cloud 模式先心跳：上报当前激活服务 + 取回云端 desired（状态机应用，详设 §7.4）；随后做文档同步。
  // heartbeatSwitch 记录本次 desired 应用引入的文档哈希对（undefined = 未发生切换/切换无文档增量），
  // 下方冲突判定据此识别「本地增量恰为云端指令的本地落实」
  let heartbeatSwitch: { hashBefore: string; hashAfter: string } | undefined
  if (state.mode === 'cloud' && state.cloud) {
    heartbeatSwitch = await cloudHeartbeat(state, opts)
  }
  const manifest = await target.readManifest()
  const { doc: localDoc } = await collectSyncdoc(opts?.log)
  const localHash = hashDoc(localDoc)
  // 链路健康观测点（sync-link-health）：「远端动静」= 其他成员的真实动作。两个回声都必须排除——
  // ① manifest.ts 若 byDevid 是本机，那是本机自己推送的时间戳（单机谱系里它是唯一的 ts，
  //   2026-12-03 船东实测：曾被当成远端动静算出「停滞 6271 分钟」）；② 他者旧形态字符串条目
  //   没有 lastSeenAt，不参与。两路都无 → lastRemoteSeenAt=null（从未见过他者动静，不判停滞）
  const devEntries = Object.entries(manifest?.devices ?? {})
  const otherSeen = devEntries
    .filter(([k]) => k !== state.devid)
    .map(([, v]) => (typeof v === 'object' && v ? Date.parse(String((v as { lastSeenAt?: string }).lastSeenAt ?? '')) || 0 : 0))
  const remoteManifestTs = manifest && manifest.byDevid !== state.devid ? Date.parse(manifest.ts) || 0 : 0
  const remoteSeenMs = Math.max(remoteManifestTs, ...otherSeen, 0)
  await updateSyncState({
    lastRemoteSeenAt: remoteSeenMs > 0 ? new Date(remoteSeenMs).toISOString() : null,
    lineageSize: devEntries.length || null,
  })

  if (manifest && manifest.rev > state.lastAppliedRev) {
    // 远端有新版本。本地同时有未推改动 → D6 冲突：本地待推内容快照后由远端覆盖。
    // readBlob/解密（网络 + KDF，最长 15s）留在锁外，不拉长持锁时间
    const envText = await target.readBlob(manifest.blobRef)
    let remoteDoc: Syncdoc
    try {
      remoteDoc = openWithKeys(JSON.parse(envText), keys)
    } catch (e) {
      throw new Error(
        t('拉取失败：解不开最新同步包（{msg}）。可能其他机器更换了同步口令，请在本机重跑 modeldock sync setup', 'Pull failed: cannot open the latest package ({msg}). The passphrase may have been changed on another machine; run modeldock sync setup again on this machine', { msg: (e as Error).message })
      )
    }
    // CORRECT-06 原子化：冲突判定、本地待推快照、apply、post-apply 基线重收集整段对 config 写锁
    // 原子化。并发本地写只能排在锁后——任何一段不进锁都有同型静默丢失窗口：改动落在「判定收集」
    // 与「快照落盘」之间 → 被远端覆盖且不留快照；落在「apply 落盘」与「基线重收集」之间 → 被计入
    // lastSyncedHash，此后 tick 判 idle，既不推送也不冲突。持锁期间 collectSyncdoc 的密钥解析
    // （file 后端读盘 / keychain 后端可能 spawn）也在锁内，极端时延后并发 config 写毫秒级——
    // tick 分钟级一次可接受。withFileLock 同路径重入内联（AsyncLocalStorage 识别持有者调用树）：
    // applySyncdoc 内部的 mutateConfig 不会自锁死。
    assertStableHome(homeAtStart)
    let conflict = false
    let afterHash = ''
    await withFileLock(configLockPath(), undefined, async () => {
      const { doc: localNow } = await collectSyncdoc(opts?.log)
      const nowHash = hashDoc(localNow)
      conflict = nowHash !== state.lastSyncedHash
      // 云端 desired 应用是远端指令的本地落实、不是用户本地改动：本 tick 的本地增量恰为这次
      // 切换（切换前哈希 == 基线 && 切换后哈希 == 当前）时不判冲突——否则「应用到全部」的云控
      // 切换在远端恰有新版本时被自己的冲突闸回滚（假冲突快照 + 刚建的路由被整包覆盖）。
      // 本地另有真实改动（E+S）时 hashBefore ≠ 基线，条件不成立、冲突照判（对 E 是正确行为）；
      // 被吸收的切换由下一轮 desired 状态机按远端文档重建，不丢功能
      if (conflict && heartbeatSwitch && heartbeatSwitch.hashBefore === state.lastSyncedHash && heartbeatSwitch.hashAfter === nowHash) {
        conflict = false
      }
      if (conflict) {
        const file = path.join(backupsDir(), `sync-conflict-${Date.now()}.json`)
        await atomicWrite(file, JSON.stringify(localNow, null, 2) + '\n', 0o600)
        opts?.log?.(t('[modeldock] 配置同步冲突：本机改动已快照到 {file}，已应用其他机器的最新配置（不做自动合并，差异请在任一机器重做）', '[modeldock] Config sync conflict: local changes were snapshotted to {file}; the latest config from another machine was applied (no auto-merge — redo the differences on either machine)', { file: displayPath(file) }))
      }
      await applySyncdoc(validateSyncdoc(remoteDoc), { log: opts?.log })
      const { doc: after } = await collectSyncdoc(opts?.log)
      afterHash = hashDoc(after)
    })
    await updateSyncState({
      lastAppliedRev: manifest.rev,
      lastAppliedTs: manifest.ts,
      lastSyncedHash: afterHash,
      lastPullTs: now,
      lastError: null,
      ...(conflict ? { lastConflictTs: now } : {}),
    })
    if (!conflict) {
      opts?.log?.(t('[modeldock] 配置已从其他机器同步更新（第 {rev} 版）', '[modeldock] Config synced from another machine (rev {rev})', { rev: manifest.rev }))
    }
    return conflict ? 'conflict' : 'pulled'
  }

  if (localHash !== state.lastSyncedHash) {
    assertStableHome(homeAtStart) // 推送写盘（blob/manifest 本身 home 无关，但随后的簿记 updateSyncState 按当前 home 落盘）
    const baseRev = manifest?.rev ?? 0
    const rev = baseRev + 1
    const sealed = sealWithKeys(localDoc, keys)
    await target.writeBlob(rev, state.devid, JSON.stringify(sealed, null, 2) + '\n')
    // 谱系成员登记：本机名随推送写入 manifest.devices（状态面板成员行展示；旧成员不丢）。
    // sync-link-health 升级：条目形态 {name, lastSeenAt, rev}（lastSeenAt=该成员最近一次推送时刻，
    // 停滞判定的「远端动静」观测点）；旧字符串条目（纯名字）在此顺带转对象形态，读面兼容两种
    const devices: NonNullable<SyncManifest['devices']> = {}
    for (const [k, v] of Object.entries(manifest?.devices ?? {})) devices[k] = typeof v === 'string' ? { name: v } : v
    devices[state.devid] = { name: state.deviceName || state.devid, lastSeenAt: now, rev }
    const r = await target.writeManifest({ rev, ts: localDoc.ts, byDevid: state.devid, blobRef: blobRefOf(rev, state.devid), devices }, baseRev)
    if (r === 'conflict') {
      // 他人抢先推了新版本：不改 lastSyncedHash，下个 tick 自然走上方冲突分支
      await updateSyncState({ lastError: t('推送时发现其他机器的新版本，下个周期按冲突流程处理', 'Another machine pushed during our push; the conflict flow will run next cycle'), lastErrorTs: now })
      return 'conflict'
    }
    // 成功推送 = 用户已在收敛后的基础上继续改动，冲突提醒（lastConflictTs）随之销项
    await updateSyncState({ lastAppliedRev: rev, lastAppliedTs: localDoc.ts, lastSyncedHash: localHash, lastPushTs: now, lastError: null, lastConflictTs: null })
    opts?.log?.(t('[modeldock] 本机配置已推送到同步目标（第 {rev} 版）', '[modeldock] Local config pushed to the sync target (rev {rev})', { rev }))
    return 'pushed'
  }

  // 空闲 presence 心跳（sync-presence-heartbeat）：「远端动静」观测点此前只在成员推送改动时登记，
  // 对面空闲（无改动/关机）时时间戳冻结，停滞启发式把「安静」系统性误读成「断链」（2026-12-14
  // 船东实测：对面 3 天无改动 → 本机恒报「停滞 3 天」）。本地目录 tick 空闲时也把本机 lastSeenAt
  // 节流写回 manifest——rev/ts/byDevid/blobRef 原样带过（presence 不是内容改动，CAS 同版本写，
  // 他机抢先写则 conflict 放弃下个 tick 再来），让「动静」真正表达成员存活。仅 localdir：停滞
  // 只消费 localdir 观测，不为 webdav/cloud 付无人消费的常规重写成本
  if (manifest && state.mode === 'target' && state.target?.kind === 'localdir') {
    const lastPresence = state.lastPresenceAt ? Date.parse(state.lastPresenceAt) || 0 : 0
    if (Date.now() - lastPresence >= PRESENCE_MIN_MS) {
      const devices: NonNullable<SyncManifest['devices']> = {}
      for (const [k, v] of Object.entries(manifest.devices ?? {})) devices[k] = typeof v === 'string' ? { name: v } : v
      devices[state.devid] = { name: state.deviceName || state.devid, lastSeenAt: now, rev: state.lastAppliedRev }
      const r = await target.writeManifest(
        { rev: manifest.rev, ts: manifest.ts, byDevid: manifest.byDevid, blobRef: manifest.blobRef, devices },
        manifest.rev
      )
      if (r === 'ok') await updateSyncState({ lastPresenceAt: now })
    }
  }

  return 'idle'
}

/** 云端心跳 + desired 应用状态机（详设 §7.4）：desired_profile ≠ 当前激活 且 desired_ts > lastLocalSwitchTs 才切。
 *  返回本次切换的同步文档哈希对（切换前/切换后）：syncTickOnce 的冲突判定据此识别「本地增量恰为
 *  云端指令的本地落实」——不吸收会被自己的冲突闸回滚并误报冲突（review 2026-12-14 P2）。 */
async function cloudHeartbeat(state: SyncState, opts?: SyncHooks): Promise<{ hashBefore: string; hashAfter: string } | undefined> {
  const cloud = state.cloud!
  const cfg = await loadConfig()
  const currentProvider = cfg.active_profile ? cfg.profiles[cfg.active_profile]?.provider ?? null : null
  let res
  try {
    res = await request(`${cloud.url.replace(/\/+$/, '')}/v1/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cloud.token}`, 'content-type': 'application/json' },
      // services：本机可用服务目录（id+显示名）——云端只见密文，控制台切换下拉靠各机上报的目录并集
      body: JSON.stringify({
        devid: state.devid,
        version: VERSION,
        reportedProfile: currentProvider,
        services: Object.entries(cfg.providers)
          .filter(([, p]) => p.enabled !== false)
          .map(([id, p]) => ({ id, name: p.name ?? id })),
      }),
      signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS),
    })
  } catch (e) {
    throw new Error(t('云端心跳失败（{url}）：{err}。检查网络与云端地址；地址变更需重新 modeldock sync enroll', 'Cloud heartbeat failed ({url}): {err}. Check the network and the cloud URL; if the URL changed, run modeldock sync enroll again', { url: cloud.url, err: (e as Error).message }))
  }
  const text = await res.body.text().catch(() => '')
  if (res.statusCode !== 200) {
    throw new Error(
      t(
        '云端心跳被拒（HTTP {code}）。401/403 多为设备凭据过期：重新 modeldock sync enroll；其余对照云端服务日志',
        'Cloud heartbeat rejected (HTTP {code}). 401/403 usually means expired device credentials: run modeldock sync enroll again; otherwise check the cloud service logs',
        { code: res.statusCode }
      )
    )
  }
  let body: { desiredProfile?: string | null; desiredTs?: string | null }
  try {
    body = JSON.parse(text || '{}')
  } catch {
    // 云端经反代可能回 200+错误页（HTML）：显式报错进 lastError、下一轮重试，不让 SyntaxError 裸穿
    throw new Error(t('云端心跳返回非 JSON（可能经反代返回了错误页）：{url}', 'Cloud heartbeat returned non-JSON (likely a reverse-proxy error page): {url}', { url: cloud.url }))
  }
  const desired = body.desiredProfile ?? null
  const desiredTs = body.desiredTs ?? null
  if (!desired || !desiredTs) return
  if (desired === currentProvider) return
  // 时间戳保护：防止云端的旧指令覆盖用户在本机更新的手动切换（本机任何切换都经 switchToService 记 lastLocalSwitchTs）
  const lastSwitchMs = state.lastLocalSwitchTs ? Date.parse(state.lastLocalSwitchTs) : 0
  // NaN <= x 恒 false：畸形 desiredTs 不显式判有限会反过来绕过本保护
  const desiredMs = Date.parse(desiredTs)
  if (!Number.isFinite(desiredMs) || desiredMs <= lastSwitchMs) return
  if (!opts?.applySwitch) return // 无应用回调（如 CLI 手动 tick）则只上报不切
  opts?.log?.(t('[modeldock] 应用云端远程切换：当前服务 → {svc}', '[modeldock] Applying remote switch from the cloud: current service → {svc}', { svc: desired }))
  // 失败只记错不外抛：desired 指向本机没有的服务（「应用到全部」下发到部分机器）时
  // switchToService 会 throw，若让它冒泡会阻断本 tick 的文档推拉，同步每 60s 永续重试不收敛。
  // 切换前后各收一次同步文档哈希（switchToService 经 mutateConfig 改 config.toml，可能新建
  // auto-<id> profile + 翻 active_profile），供冲突判定识别「增量恰为本次切换」
  let hashBefore: string | undefined
  try {
    hashBefore = hashDoc((await collectSyncdoc(opts?.log)).doc)
    await opts.applySwitch(desired)
  } catch (e) {
    opts?.log?.(t('[modeldock] 应用云端切换失败（不阻断文档同步）：{err}', '[modeldock] Failed to apply cloud switch (doc sync continues): {err}', { err: (e as Error).message }))
    return undefined
  }
  const hashAfter = hashDoc((await collectSyncdoc(opts?.log)).doc)
  return hashBefore === hashAfter ? undefined : { hashBefore, hashAfter }
}

/** 带兜底的 tick：任何错误记入 sync.json.lastError（状态行可见），绝不向上抛——同步永远不影响网关本职 */
export async function safeSyncTick(opts?: SyncHooks): Promise<TickOutcome> {
  const homeAtEntry = modeldockDir()
  try {
    const r = await syncTickOnce(opts)
    // 链路成功（含 idle/pushed/pulled/conflict——conflict 也读到了远端，链路是通的）：
    // 连续失败清零 + 刷新 lastTickOkAt。skipped（未配置/暂停/home 切换）不动计数——
    // 那不是链路失败，也不该给「暂停中仍累计」制造假不可达
    if (r !== 'skipped') {
      await updateSyncState({ consecutiveFailures: 0, lastTickOkAt: new Date().toISOString() })
    }
    return r
  } catch (e) {
    // home 在 tick 期间被切走：簿记 updateSyncState 会按「当时的」home 落盘，写进另一个 home 的
    // sync.json（串场）——直接放弃记账。真实 home 写穿另由 fsx 门禁兜底。
    if (modeldockDir() !== homeAtEntry) {
      opts?.log?.(t('[modeldock] 同步 tick 期间 home 已变化，跳过错误记账', '[modeldock] Home changed mid-tick; error bookkeeping skipped'))
      return 'skipped'
    }
    const msg = (e as Error).message
    try {
      const cur = await readSyncState().catch(() => null)
      await updateSyncState({
        lastError: msg,
        lastErrorTs: new Date().toISOString(),
        consecutiveFailures: (cur?.consecutiveFailures ?? 0) + 1,
      })
    } catch {
      /* sync.json 本身不可写时只能放弃记录 */
    }
    opts?.log?.(t('[modeldock] 配置同步失败：{msg}（不影响网关工作，稍后自动重试）', '[modeldock] Config sync failed: {msg} (gateway unaffected; will retry automatically)', { msg }))
    return 'skipped'
  }
}

export interface SyncLoopOpts extends SyncHooks {
  pollMs?: number
  jitterRatio?: number
  debounceMs?: number
  /** 挂载时钉扎的 home（remountSyncEngine 注入）：每次 tick 前校验 modeldockDir() 仍是它，
   *  否则整体跳过——测试进程恢复 env 后的长尾 tick 不再把簿记/apply 写进真实 home
   *  （2026-10-05 / 2026-10-30 两次事故不变式，与 stopSyncEngine 可等待互为双保险）。
   *  直连 new SyncLoop 不带钉扎（测试自建实例，生命周期自己负责）。 */
  pinnedHome?: string
  /** 测试注入：替换 fs.watch 以触发异步 error（默认 = fs.watch）。返回值的 .on('error') 订阅必须可用 */
  watchFn?: (watchPath: string, listener: fs.WatchListener<string>) => fs.FSWatcher
  /** 测试注入：stop() 在等在飞 tick 之后额外等待它返回，用来把「停止中」窗口拉长到用例可控
   *  （并发 remount 互斥用例）；生产不传 */
  __testStopGate?: () => Promise<void>
}

/** 轮询 + 本地变更监听的循环。多触发源（定时/文件变更/手动）共用单飞tick，不并发推拉 */
export class SyncLoop {
  private timer: NodeJS.Timeout | undefined
  private watcher: fs.FSWatcher | undefined
  private debounce: NodeJS.Timeout | undefined
  private inflight: Promise<TickOutcome> | null = null
  /** 在飞期间又有触发到达（文件变更/手动 tick/轮询）：记一次，收尾后立即补跑一轮，
   *  否则这批改动要等下轮轮询（60/120s±抖动）才推出——上游慢时单 tick 可拖 15s，感知明显 */
  private trailing = false
  private stopped = false
  private homeMismatchLogged = false

  constructor(private opts: SyncLoopOpts = {}) {}

  /** 单飞：在飞期间所有触发源共用同一 promise，stop() 才能等它收尾（长尾 tick 写穿真实 home 的
   *  两次事故论证见 SyncLoopOpts.pinnedHome 注）。双保险第二层：钉扎 home 与当前不符 → 本 tick 直接跳过，绝不写盘 */
  private beginTick(mode: 'safe' | 'raw'): Promise<TickOutcome> {
    if (this.opts.pinnedHome && modeldockDir() !== this.opts.pinnedHome) {
      if (!this.homeMismatchLogged) {
        this.homeMismatchLogged = true
        const msg = t(
          '[modeldock] 配置同步引擎的 home 已变化（挂载于 {mounted}，当前 {current}）：跳过同步防止写穿真实 home；如为本机数据目录迁移请重启网关',
          '[modeldock] Sync engine home changed (mounted at {mounted}, now {current}): sync is skipped to prevent writing into the real home; restart the gateway if you migrated the data directory',
          { mounted: displayPath(this.opts.pinnedHome), current: displayPath(modeldockDir()) }
        )
        this.opts.log?.(msg)
        console.error(msg)
      }
      return Promise.resolve('skipped')
    }
    if (this.inflight) {
      this.trailing = true
      return this.inflight
    }
    const base = mode === 'raw' ? syncTickOnce(this.opts) : safeSyncTick(this.opts)
    const wrapped = base.finally(() => {
      this.inflight = null
      // 补跑只在循环存活时进行：stop() 后绝不写盘（事故不变式，见 pinnedHome 注）。
      // 固定走 safe：自身 apply 的写盘经 lastSyncedHash 令下轮空转，链自然终止，不会回环推送
      if (this.trailing && !this.stopped) {
        this.trailing = false
        this.beginTick('safe').catch(() => {})
      }
    })
    this.inflight = wrapped
    return wrapped
  }

  start(): void {
    // 启动即拉取一次：加入目标的新机器立即收敛
    void this.beginTick('safe')
    this.schedulePoll()
    const watch = this.opts.watchFn ?? ((p: string, l: fs.WatchListener<string>) => fs.watch(p, l))
    try {
      this.watcher = watch(modeldockDir(), (_event, filename) => {
        // 引擎自己 apply 远端也会写这三个文件：此刻 lastSyncedHash 已更新，tick 空转跳过，不会回环推送
        if (filename !== 'config.toml' && filename !== 'secrets.json' && filename !== 'presets.json') return
        clearTimeout(this.debounce)
        this.debounce = setTimeout(() => void this.beginTick('safe'), this.opts.debounceMs ?? DEFAULT_DEBOUNCE_MS)
      })
      // watcher 同步构造不抛、但异步失败（EMFILE/ENOSPC 或目录被删）会发 'error'：
      // 不接则变成 uncaught exception 杀网关，这里挂兜底——清理引用、降级为仅轮询（只损失「即时推」）
      this.watcher.on('error', (err) => {
        // 置空前显式 close（belt-and-braces）：error 后 Node 通常已自行销毁句柄（HandleWrap 对
        // 已停句柄的重复 close 是 no-op），但个别态（含测试 stub 非 real watcher）仍可能抛——
        // 降级路径只损失即时推，不得叠加清理异常，吞掉
        try {
          this.watcher?.close()
        } catch {
          /* 死句柄 close 抛错忽略 */
        }
        this.watcher = undefined
        const msg = t('[modeldock] 配置同步本地文件监听失效（{msg}）：不再即时推送，改为仅轮询同步（不影响网关工作）', '[modeldock] Local file watcher for config sync failed ({msg}): realtime push disabled, polling only (gateway unaffected)', { msg: (err as Error).message })
        // 生产构造点（gateway/main.ts remountSyncEngine）恒不传 log：log 缺席时 console.error 兜底，
        // 否则「即时推变慢」这条静默降级在前台/日志零痕迹（tick 错误路径先例同款）；有 log 则不双写防噪声
        if (this.opts.log) this.opts.log(msg)
        else console.error(msg)
        // daemon 形态无 stdout 观众，console 兜底不可见：debug 开启时降级事件再落 logs/debug-<date>.jsonl
        //（--debug/MODELRDOCK_DEBUG/config [gateway] debug 任一即效，热加载重算）；debugLog 不自带
        // 开关判定，须先 debugOn() 短路，否则关态也落盘
        if (debugOn()) debugLog('sync', 'watch-degrade', { msg })
      })
    } catch {
      /* 目录监听失败只损失「即时推」，轮询兜底 */
    }
  }

  /** 停止并等待在飞 tick 结束（此后不再有任何本循环的写盘） */
  async stop(): Promise<void> {
    this.stopped = true
    clearTimeout(this.timer)
    clearTimeout(this.debounce)
    this.watcher?.close()
    await this.inflight?.catch(() => {})
    if (this.opts.__testStopGate) await this.opts.__testStopGate()
  }

  /** 测试确定性栅栏（只读观测，零行为面）：在飞 tick 已完全收尾。trailing 补跑在 finally 内
   *  同步重挂 inflight（观测者不见中间空窗），故 inflight 空即「本 tick 及其补跑已全收尾」。
   *  why：sync-engine-gaps 防抖用例的「窗口内不推」负断言须等启动 tick 清理后再投递文件事件——
   *  事件落在在飞窗口会被 trailing 补跑吸收（绕过防抖立即推）→ 假红；时间缓冲在慢 CI 不可靠
   *  （tick 收尾无固定上界），waitFor 需要显式条件而非拍脑袋毫秒数 */
  get tickSettled(): boolean {
    return this.inflight === null
  }

  private schedulePoll(): void {
    const poll = this.opts.pollMs ?? DEFAULT_POLL_MS
    const jitter = this.opts.jitterRatio ?? 0.3
    const ms = Math.max(1_000, Math.round(poll * (1 + (Math.random() * 2 - 1) * jitter)))
    this.timer = setTimeout(() => {
      if (this.stopped) return
      void this.beginTick('safe')
      this.schedulePoll()
    }, ms)
  }

  async tick(): Promise<TickOutcome> {
    if (this.stopped) return 'skipped'
    return this.beginTick('raw')
  }
}

// 网关进程内挂载（单例）

let active: SyncLoop | null = null
let activeSig: string | null = null
/** remount / stop 的串行队列（同 gateway/state/state-file.ts 的 promise 链写法）：
 *  并发 remount 曾在「置空 active → await 在飞 tick 收尾」窗口内交错——后到者看不到旧循环就直接
 *  新建，先到者恢复后又用旧签名建一个覆盖 active，留下 stopSyncEngine 停不掉的孤儿循环对同一
 *  目标双写。链上任务串行，后到者等前者落定后重新读盘决策。 */
let remountChain: Promise<void> = Promise.resolve()

function enqueueRemount(task: () => Promise<void>): Promise<void> {
  const next = remountChain.then(task, task)
  remountChain = next.catch(() => {})
  return next
}

function stateSignature(st: SyncState | null): string | null {
  if (!st || st.paused || !st.key) return null
  if (st.mode === 'target' && st.target) return JSON.stringify({ mode: 'target', target: st.target, devid: st.devid })
  if (st.mode === 'cloud' && st.cloud) return JSON.stringify({ mode: 'cloud', url: st.cloud.url, token: st.cloud.token, devid: st.cloud.devid })
  return null
}

async function stopLoop(): Promise<void> {
  const loop = active
  active = null
  activeSig = null
  await loop?.stop().catch(() => {})
}

async function remountOnce(opts?: SyncLoopOpts): Promise<void> {
  let st: SyncState | null = null
  try {
    st = await readSyncState()
  } catch {
    await stopLoop()
    return
  }
  const sig = stateSignature(st)
  if (sig === null) {
    if (active) opts?.log?.(t('[modeldock] 配置同步已停用或暂停', '[modeldock] Config sync disabled or paused'))
    await stopLoop()
    return
  }
  if (active && activeSig === sig) return
  await stopLoop()
  // 等旧循环在飞 tick 收尾期间盘上 sync.json 可能又变（用户正在重新配置）：按最新签名挂载，
  // 不复用进函数时的快照，否则会把旧配置的循环覆盖到 active 上。读失败按「无同步态」处理。
  try {
    st = await readSyncState()
  } catch {
    return
  }
  const latestSig = stateSignature(st)
  if (latestSig === null) {
    opts?.log?.(t('[modeldock] 配置同步已停用或暂停', '[modeldock] Config sync disabled or paused'))
    return
  }
  // cloud 模式 60s±20%（D4 心跳节奏）；target 模式 120s±30%
  const pollMs = st?.mode === 'cloud' ? (opts?.pollMs ?? CLOUD_POLL_MS) : (opts?.pollMs ?? DEFAULT_POLL_MS)
  const jitterRatio = st?.mode === 'cloud' ? (opts?.jitterRatio ?? 0.2) : (opts?.jitterRatio ?? 0.3)
  active = new SyncLoop({ ...opts, pollMs, jitterRatio, pinnedHome: modeldockDir() })
  activeSig = latestSig
  active.start()
}

/** 按 sync.json 现状挂载/摘除/重挂引擎（幂等）：签名未变则不动。网关启动与 sync.json 变更时调用。
 *  并发调用串行化（见 remountChain 注），返回的 promise 在本次挂载决策落地后 resolve。 */
export function remountSyncEngine(opts?: SyncLoopOpts): Promise<void> {
  return enqueueRemount(() => remountOnce(opts))
}

/** 网关退出与测试收尾调用，返回可等待的停止 promise：**测试必须在 restoreHomes/清 env 前 await**
 *  （两次事故论证见 SyncLoopOpts.pinnedHome 注；与 SyncLoop home 钉扎互为双保险，不得放开钉扎）。
 *  网关退出路径维持 fire-and-forget（进程将退，钉扎层兜底）。同样入队：排在在途 remount 之后，
 *  否则挂在停止之后落地的 remount 会留下无人回收的循环。 */
export function stopSyncEngine(): Promise<void> {
  return enqueueRemount(stopLoop).catch(() => {})
}

/** 测试专用：触发单例 loop 的一轮 raw tick（home 钉扎等用例观察用）；无挂载 loop 返回 null */
export function __testTickActiveSyncLoop(): Promise<TickOutcome> | null {
  return active ? active.tick() : null
}

/** 手动「立即同步」（面板按钮）：对当前挂载循环触发一次 tick（raw——错误抛给调用方就近回显，
 *  不写 lastError 也不动失败计数：手动验证不该污染自动健康度）。无挂载循环返回 null。 */
export function triggerSyncNow(): Promise<TickOutcome> | null {
  return active ? active.tick() : null
}

/** 测试专用：当前挂载签名（无挂载 / 已停为 null），并发 remount 用例断言不挂旧签名 */
export function __testActiveSyncSig(): string | null {
  return activeSig
}

export interface SyncStatusView {
  mode: 'off' | 'target' | 'cloud'
  paused: boolean
  running: boolean
  targetKind: string | null
  targetLabel: string | null
  devid: string | null
  lastAppliedRev: number | null
  lastPushTs: string | null
  lastPullTs: string | null
  lastError: string | null
  lastConflictTs: string | null
  /** 链路健康（sync-link-health）：unreachable=连续失败≥3 / stalled=localdir 谱系停滞 /
   *  warn=最近一次失败未达阈值（pill 保绿只进面板） / ok；off/paused 为 null */
  health: 'ok' | 'warn' | 'stalled' | 'unreachable' | null
  consecutiveFailures: number
  lastTickOkAt: string | null
  lastRemoteSeenAt: string | null
  lineageSize: number | null
}

/** 停滞判定窗（原型 Q4 拍板固定 10 分钟：拉取周期 ~2 分钟的 5 倍，不做配置键） */
const STALL_MS = 10 * 60_000

/** 空闲 presence 心跳节流（sync-presence-heartbeat）：live 成员的动静最大滞后 5 分钟 < 停滞窗
 *  10 分钟——存活不会被对端误判停滞；同时把 manifest 空闲重写频次压到每机约 5 分钟一次 */
const PRESENCE_MIN_MS = 5 * 60_000

/** 链路健康派生（读 sync.json 即算，不落盘）：顺序 unreachable → stalled → warn → ok。
 *  stalled 只对非 WebDAV/非 cloud（localdir 网盘客户端）：**曾见过真实他者动静**（lastRemoteSeenAt
 *  非空——本机回声已在上游排除）后停滞超窗。不看 lineageSize：manifest 残留的死设备条目
 *  （反复解除/重配后 devid 变化）会撑出假谱系（2026-12-03 船东实测误报）；「从未见过他者动静」
 *  的单机/新谱系无从归因，不判定。localdir 读写本地成功 ≠ 云端可达，停滞只能标「可疑」。 */
function deriveHealth(st: SyncState, kind: string | null): SyncStatusView['health'] {
  if ((st.consecutiveFailures ?? 0) >= 3) return 'unreachable'
  const remoteSeen = st.lastRemoteSeenAt ? Date.parse(st.lastRemoteSeenAt) || 0 : 0
  if (kind !== 'webdav' && kind !== 'cloud' && remoteSeen > 0 && Date.now() - remoteSeen > STALL_MS) {
    return 'stalled'
  }
  return st.lastError ? 'warn' : 'ok'
}

/** 状态总览（overview 端点与 CLI status 共用，只读不副作用） */
export async function syncStatus(): Promise<SyncStatusView> {
  let st: SyncState | null = null
  let corrupt: string | null = null
  try {
    st = await readSyncState()
  } catch (e) {
    corrupt = (e as Error).message
  }
  if (!st || st.mode === 'off' || (st.mode === 'target' && !st.target) || (st.mode === 'cloud' && !st.cloud)) {
    return { mode: 'off', paused: false, running: false, targetKind: null, targetLabel: null, devid: null, lastAppliedRev: null, lastPushTs: null, lastPullTs: null, lastError: corrupt ?? st?.lastError ?? null, lastConflictTs: null, health: null, consecutiveFailures: 0, lastTickOkAt: null, lastRemoteSeenAt: null, lineageSize: null }
  }
  // 守卫已保证：mode=target ⇒ target 必在（T25-⑥：此前连续 5 处 st.target! 收敛为一次局部提取）
  const target = st.mode === 'target' ? st.target : undefined
  const kind = st.mode === 'cloud' ? 'cloud' : target?.kind ?? null
  const label =
    st.mode === 'cloud'
      ? st.cloud!.url
      : target?.kind === 'webdav'
        ? `${target.url}${target.dir ? '/' + target.dir : ''}`
        : displayPath(target!.dir)
  return {
    mode: st.mode,
    paused: st.paused,
    running: !!active,
    targetKind: kind,
    targetLabel: label,
    devid: st.devid,
    lastAppliedRev: st.lastAppliedRev,
    lastPushTs: st.lastPushTs,
    lastPullTs: st.lastPullTs,
    lastError: corrupt ?? st.lastError,
    lastConflictTs: st.lastConflictTs,
    health: st.paused ? null : deriveHealth(st, kind),
    consecutiveFailures: st.consecutiveFailures ?? 0,
    lastTickOkAt: st.lastTickOkAt,
    lastRemoteSeenAt: st.lastRemoteSeenAt,
    lineageSize: st.lineageSize,
  }
}
