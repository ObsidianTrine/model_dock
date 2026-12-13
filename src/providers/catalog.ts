import fs from 'node:fs'
import { atomicWrite } from '../util/fsx.js'
import { t } from '../util/i18n.js'
import { modelCatalogCachePath } from '../util/paths.js'
import { saneContextWindow, saneMaxOutput } from './known.js'
import { modelCandidates, normModelKey } from './model-match.js'
import { CATALOG_SNAPSHOT_JSON, CATALOG_SNAPSHOT_FETCHED_AT } from './catalog-snapshot.generated.js'

// 懒解析 memo（PERF-03）：snapshot 以 JSON 字符串形态捆绑，解析推迟到首次触达模型目录——
// --help / gateway stop 等不查模型元数据的命令不再白付 789KB 的解析成本。同步语义不变
// （JSON.parse 同步），resolveModelMeta 等调用点零改动；进程内解析一次后共享同一只读对象。
let snapshotMemo: CatalogData | undefined

export function catalogSnapshot(): CatalogData {
  if (!snapshotMemo) snapshotMemo = JSON.parse(CATALOG_SNAPSHOT_JSON) as CatalogData
  return snapshotMemo
}

/**
 * 模型元数据远程目录（数据源 models.dev 社区数据库，226 家厂商 / 八千余模型，含 context/output 上限）。
 *
 * 三层来源，新的盖旧的：构建期捆绑快照（离线开箱可用）≤ 本地缓存（refreshCatalog 拉取结果，TTL 7 天）。
 * 目录只做「填空」的最低优先级来源（用户手填 > 上游返回 > 内置表 > 本目录，见 resolve.ts），
 * 拉取失败静默保留旧缓存，绝不影响网关服务——与节假日日历（holidays.ts）同一套约束。
 */

export interface CatalogEntry {
  context_window?: number
  max_output?: number
  /** 官方牌价（USD / 百万 token，models.dev cost 字段）；cache_read/cache_write 可缺省。
   *  计费口径见 src/gateway/pricing.ts：实际单价以 pricing.json 用户覆盖为准，此处只是兜底。 */
  cost?: ModelCost
}

/** 单价表形状在零依赖叶子 ./pricing-core.ts（CLI 记账闭包不拖目录大模块）；此处类型转发保持既有导入面 */
import type { ModelCost } from './pricing-core.js'
export type { ModelCost }

export interface CatalogData {
  fetchedAt: string
  /** 键 = models.dev provider id；api = 该厂商 API 根地址（按 host 精确匹配用，可能缺省） */
  providers: Record<string, { api?: string | null; models: Record<string, CatalogEntry> }>
}

export interface CatalogRefreshResult {
  ok: boolean
  providers: number
  models: number
  fetchedAt: string
  /** 未拉取原因：disabled=环境开关停用；fresh=缓存仍在新鲜期内 */
  skipped?: 'disabled' | 'fresh'
  error?: string
}

const DEFAULT_CATALOG_URL = 'https://models.dev/api.json'
const FETCH_TIMEOUT_MS = 20_000
const MAX_BODY_BYTES = 30 * 1024 * 1024
/** 缓存新鲜期：期内自动刷新直接跳过（手动刷新不受限） */
const FRESH_TTL_MS = 7 * 24 * 3600_000

/** 目录数据源；可用环境变量换镜像 */
export function catalogUrl(): string {
  return (process.env.MODELRDOCK_CATALOG_URL ?? '').trim() || DEFAULT_CATALOG_URL
}

/** models.dev api.json → 归一化目录：只留通过边界校验的 limit.context / limit.output，空厂商丢弃 */
export function normalizeApiCatalog(raw: unknown, fetchedAt: string): CatalogData {
  const out: CatalogData = { fetchedAt, providers: {} }
  if (typeof raw !== 'object' || raw === null) return out
  for (const [pk, pv] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof pv !== 'object' || pv === null) continue
    const pvRec = pv as Record<string, unknown>
    const modelsRaw = pvRec.models
    if (typeof modelsRaw !== 'object' || modelsRaw === null) continue
    const models: Record<string, CatalogEntry> = {}
    for (const [id, mv] of Object.entries(modelsRaw as Record<string, unknown>)) {
      if (typeof mv !== 'object' || mv === null) continue
      const limit = (mv as Record<string, unknown>).limit
      if (typeof limit !== 'object' || limit === null) continue
      const lim = limit as Record<string, unknown>
      const ctx = saneContextWindow(lim.context)
      const mo = saneMaxOutput(lim.output)
      if (ctx === undefined && mo === undefined) continue
      const entry: CatalogEntry = {}
      if (ctx !== undefined) entry.context_window = ctx
      if (mo !== undefined) entry.max_output = mo
      const cost = saneCost((mv as Record<string, unknown>).cost)
      if (cost) entry.cost = cost
      models[id] = entry
    }
    if (Object.keys(models).length === 0) continue
    out.providers[pk] = { api: typeof pvRec.api === 'string' && pvRec.api ? pvRec.api : null, models }
  }
  return out
}

/** models.dev cost 字段边界校验：input/output 必为有限非负数；cache_read/cache_write 同规则、
 *  合法才保留（models.dev 曾出现 0 价（免费/反射价）与畸形字符串——一律不猜，非法即丢）。 */
function saneCost(raw: unknown): ModelCost | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const r = raw as Record<string, unknown>
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)
  const input = num(r.input)
  const output = num(r.output)
  if (input === undefined || output === undefined) return undefined
  const cost: ModelCost = { input, output }
  const cacheRead = num(r.cache_read)
  if (cacheRead !== undefined) cost.cache_read = cacheRead
  const cacheWrite = num(r.cache_write)
  if (cacheWrite !== undefined) cost.cache_write = cacheWrite
  return cost
}

// 缓存读取按 mtime 做进程内 memo：解析一次 400KB+ 的目录 JSON 不便宜，
// 而 resolveModelMeta 在展示 / 编辑 / 适配器写配置的多条路径上被高频调用
let cacheMemo: { path: string; mtimeMs: number; data: CatalogData | undefined } | undefined

/** 读取本地目录缓存（损坏 / 缺失视为无缓存）；供测试与刷新后失效 memo */
export function readCatalogCache(): CatalogData | undefined {
  const p = modelCatalogCachePath()
  let st: fs.Stats
  try {
    st = fs.statSync(p)
  } catch {
    cacheMemo = undefined
    return undefined
  }
  if (cacheMemo && cacheMemo.path === p && cacheMemo.mtimeMs === st.mtimeMs) return cacheMemo.data
  let data: CatalogData | undefined
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, unknown>
    if (j && typeof j === 'object' && j.providers && typeof j.providers === 'object') {
      data = { fetchedAt: typeof j.fetchedAt === 'string' ? j.fetchedAt : '', providers: j.providers as CatalogData['providers'] }
    }
  } catch {
    data = undefined
  }
  cacheMemo = { path: p, mtimeMs: st.mtimeMs, data }
  return data
}

export function clearCatalogMemo(): void {
  cacheMemo = undefined
  baseMemo = undefined
  familyQueryMemo.clear()
}

// 合并视图 memo（perf-p2-polish）：catalogModelMeta 在展示/编辑/适配器写配置的多条路径上高频调用，
// 此前每次调用都重建 226 家合并对象并重新 sort；重建只在指纹变化或 clearCatalogMemo 时发生。
// 键 = 缓存文件 path+mtime+size（snapshot 构建期常量）；回验窗 5s 仅窗外付一次 statSync，
// 外部 refreshCatalog 改写缓存最迟一窗生效。data/sortedKeys/flat 共享同一份，返回共享只读对象，调用方不得修改。
interface CatalogBaseMemo {
  path: string
  mtimeMs: number
  size: number
  data: CatalogData
  sortedKeys: string[]
  flat: Record<string, CatalogEntry>
  /** 家族归一索引：normModelKey(目录 id) → 目录 id（首见优先，与 flat 同序同指纹）。
   *  家族匹配（pricing 查价第 4 级）的接受判据：候选经 modelCandidates 生成、norm 后查本表，
   *  命中才采纳——生成宽、锚定严，绝不无锚猜。 */
  family: Map<string, string>
  checkedAt: number
}
let baseMemo: CatalogBaseMemo | undefined

const CATALOG_RECHECK_MS = 5_000

function catalogBaseMemo(): CatalogBaseMemo {
  const p = modelCatalogCachePath()
  const now = Date.now()
  if (baseMemo && now - baseMemo.checkedAt < CATALOG_RECHECK_MS) return baseMemo
  let mtimeMs = -1
  let size = 0
  try {
    const st = fs.statSync(p)
    mtimeMs = st.mtimeMs
    size = st.size
  } catch {
    /* 无缓存文件：mtime 记 -1，纯 snapshot 态 */
  }
  if (baseMemo && baseMemo.path === p && baseMemo.mtimeMs === mtimeMs && baseMemo.size === size) {
    baseMemo.checkedAt = now
    return baseMemo
  }
  // mtimeMs 浮点抖动兜底：Windows NTFS 的 FILETIME→double 转换让同一次写入的两次 statSync 得到
  // 微漂移的 mtimeMs（mac 本地不可复现，Windows CI 实证 catalogView 引用键恒 miss → gateway.test
  // 「第二次命中缓存」失败）。mtime 差在 2ms 内且 size 相等视为同一文件内容，刷新基准并复用旧
  // memo 保引用稳定——文件真被重写时 size 几乎必变；此 memo 只稳引用不缓存内容语义，同 size 同
  // 毫秒级 mtime 的原地改写会在下次 JSON 解析时自然反映，无陈旧读风险。
  if (baseMemo && baseMemo.path === p && baseMemo.size === size && mtimeMs >= 0 && baseMemo.mtimeMs >= 0) {
    const drift = Math.abs(baseMemo.mtimeMs - mtimeMs)
    if (drift > 0 && drift < 2) {
      baseMemo.mtimeMs = mtimeMs
      baseMemo.checkedAt = now
      return baseMemo
    }
  }
  const cache = readCatalogCache()
  const snapshot = catalogSnapshot()
  const data =
    !cache || Object.keys(cache.providers).length === 0
      ? snapshot
      : { fetchedAt: cache.fetchedAt || CATALOG_SNAPSHOT_FETCHED_AT, providers: { ...snapshot.providers, ...cache.providers } }
  const sortedKeys = Object.keys(data.providers).sort()
  const flat: Record<string, CatalogEntry> = {}
  for (const k of sortedKeys) {
    for (const [id, e] of Object.entries(data.providers[k].models)) {
      if (!flat[id]) flat[id] = e
    }
  }
  const family = new Map<string, string>()
  for (const id of Object.keys(flat)) {
    const key = normModelKey(id)
    if (key && !family.has(key)) family.set(key, id)
  }
  baseMemo = { path: p, mtimeMs, size, data, sortedKeys, flat, family, checkedAt: now }
  familyQueryMemo.clear() // 目录内容已换（缓存刷新/首建），旧查询 memo 一律作废
  return baseMemo
}

// hostOf 结果 memo：catalogModelMeta 按 baseUrl 查找时会对全部厂商（226 家）逐个解析 api host，
// fetch-models 这类逐模型批量查询就是 N 模型 × 全厂商次 URL parse。host 对同一字符串幂等，输入
// 集合有界（目录 api 值 + 本机 provider 地址）；带上限防异常输入把 Map 撑大
const hostMemo = new Map<string, string>()
function hostOf(u: string | null | undefined): string {
  if (!u) return ''
  const hit = hostMemo.get(u)
  if (hit !== undefined) return hit
  let host = ''
  try {
    host = new URL(u).hostname.toLowerCase()
  } catch {
    /* 非法 URL 视为无 host */
  }
  if (hostMemo.size > 4096) hostMemo.clear()
  hostMemo.set(u, host)
  return host
}

/**
 * 在目录里查模型元数据：优先 api 字段 host 与 baseUrl 匹配的厂商（同 id 不同厂商限额可能不同）；
 * 无 baseUrl / 无命中时按 provider 键字母序取首个命中——确定性优先，测试可断言。
 */
export function catalogModelMeta(id: string, baseUrl?: string): CatalogEntry | undefined {
  if (!id) return undefined
  const base = catalogBaseMemo()
  const cat = base.data
  const host = hostOf(baseUrl)
  if (host) {
    for (const p of Object.values(cat.providers)) {
      if (hostOf(p.api) === host) {
        const e = p.models[id]
        if (e) return e
      }
    }
  }
  for (const k of base.sortedKeys) {
    const e = cat.providers[k].models[id]
    if (e) return e
  }
  return undefined
}

/** 目录的扁平 id 索引（字母序遍历、首见优先），供 knownModels 合并表 / 前端自动补值。
 *  返回 memo 内的共享对象，调用方不得修改（要改请先展开拷贝）。 */
export function catalogFlatTable(): Record<string, CatalogEntry> {
  return catalogBaseMemo().flat
}

// 家族查询 memo：raw 查询名 → 命中的目录 id（miss 也入 memo）。候选生成含多次正则剥离，
// 热路径（每成功请求查价）不能每次重算；模型名集合有界，带上限防异常输入撑大。
const familyQueryMemo = new Map<string, string | undefined>()
const FAMILY_QUERY_MEMO_MAX = 4096

/**
 * 家族匹配：模型名不在目录精确 id 时，经 modelCandidates 候选阶梯在归一索引里找家族
 * （大小写/点连字符互换/日期戳/版本标签/命名空间/私有前缀变体全部覆盖）。返回命中的
 * 目录 id 与条目；未命中 undefined（调用方按「查不到」处置，绝不猜）。
 * memo 随 baseMemo 指纹失效（重建即清），refreshCatalog 换目录后不串味。
 */
export function catalogFamilyMatch(id: string): { id: string; entry: CatalogEntry } | undefined {
  const raw = id.trim()
  if (!raw) return undefined
  if (familyQueryMemo.has(raw)) {
    const hit = familyQueryMemo.get(raw)
    return hit ? { id: hit, entry: catalogBaseMemo().flat[hit] } : undefined
  }
  let found: string | undefined
  for (const cand of modelCandidates(raw)) {
    const key = normModelKey(cand)
    const hit = catalogBaseMemo().family.get(key)
    if (hit) {
      found = hit
      break
    }
  }
  if (familyQueryMemo.size > FAMILY_QUERY_MEMO_MAX) familyQueryMemo.clear()
  familyQueryMemo.set(raw, found)
  return found ? { id: found, entry: catalogBaseMemo().flat[found] } : undefined
}

export function catalogCacheFresh(): boolean {
  const c = readCatalogCache()
  if (!c?.fetchedAt) return false
  const ts = Date.parse(c.fetchedAt)
  return Number.isFinite(ts) && Date.now() - ts < FRESH_TTL_MS
}

/**
 * 拉取 models.dev 目录并写缓存（写盘即生效）。manual=false 的自动刷新在缓存新鲜期内跳过；
 * MODELRDOCK_DISABLE_CATALOG_FETCH=1 停用（测试 / 离线环境）。失败返回 error，不抛出——
 * 调用方（网关启动定时器）fire-and-forget，绝不能让目录问题影响网关。
 */
export async function refreshCatalog(opts?: { manual?: boolean }): Promise<CatalogRefreshResult> {
  const empty = { providers: 0, models: 0, fetchedAt: readCatalogCache()?.fetchedAt ?? '' }
  if (process.env.MODELRDOCK_DISABLE_CATALOG_FETCH === '1') {
    return { ...empty, ok: false, skipped: 'disabled' }
  }
  if (opts?.manual !== true && catalogCacheFresh()) {
    return { ...empty, ok: false, skipped: 'fresh' }
  }
  try {
    const res = await fetch(catalogUrl(), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const len = Number(res.headers.get('content-length') ?? 0)
    if (Number.isFinite(len) && len > MAX_BODY_BYTES) {
      throw new Error(t('响应体异常偏大（{len} 字节）', 'Response body abnormally large ({len} bytes)', { len }))
    }
    const data = normalizeApiCatalog(JSON.parse(await res.text()), new Date().toISOString())
    const providers = Object.keys(data.providers).length
    if (providers === 0) throw new Error(t('目录内容为空', 'Catalog is empty'))
    const models = Object.values(data.providers).reduce((s, p) => s + Object.keys(p.models).length, 0)
    await atomicWrite(modelCatalogCachePath(), JSON.stringify(data), 0o600)
    clearCatalogMemo()
    return { ok: true, providers, models, fetchedAt: data.fetchedAt }
  } catch (e) {
    return { ...empty, ok: false, error: (e as Error).message }
  }
}
