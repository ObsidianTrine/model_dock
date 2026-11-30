// store.ts — 模型元数据沉淀层（model-meta-evolution，design §2.2）：~/.modeldock/model-meta.json。
// 探针层 7 天保鲜期过后实测结论不塌回内置旧值的持久投影：条目 = (provider, model) →
// { context_window?, capabilities? }，字段值 = { v, source, at }（source 溯源：probe:ctx|probe:p4…）。
// 写纪律与 config.toml 同款：withFileLock + atomicWrite + 写前快照（backups/evolve/）；
// 文件不存在/损坏/版本不识别 = 空沉淀零故障降级（R1.4）；条目级删除即回滚（塌回内置表，R1.3）。
// 读取按 mtime 做进程内 memo（catalog.ts 先例）：resolve/overview 投影链高频调用，不能每次重解析。

import fs from 'node:fs'
import { modeldockDir, modelMetaPath } from '../../util/paths.js'
import { atomicWrite, ensureDir, withFileLock } from '../../util/fsx.js'
import { snapshot } from '../../backup/snapshot.js'

/** 沉淀条目自身 ttl（design §2.2：缺省 90 天，过期不参与解析、塌回内置表） */
import { SEDIMENT_TTL_MS } from '../../evolve/diff.js'
// 与差异检测器同源单定义（review 2026-11-30 P3：同值双定义易漂移；导出名保留给既有消费方）
export const EVOLVE_META_TTL_MS = SEDIMENT_TTL_MS

/** 文件格式版本：不识别的版本号 = 空沉淀（R1.4，零故障降级） */
export const EVOLVE_META_VERSION = 1

/** 单字段沉淀值：v = 数值（context_window）或能力标记数组（capabilities） */
export interface EvolveMetaValue {
  v: number | string[]
  /** 溯源短码：`probe:<id>`（探针实测固化）/ models.dev / preset（design §2.2 枚举） */
  source: string
  /** 沉淀时间（epoch ms）：ttl 判定与新旧观测裁决基准 */
  at: number
}

export interface EvolveMetaEntry {
  context_window?: EvolveMetaValue
  capabilities?: EvolveMetaValue
  updated_at: number
}

export interface EvolveMetaFile {
  version: number
  entries: Record<string, Record<string, EvolveMetaEntry>>
  updated_at: number
}

/** 沉淀写入补丁：逐 (provider, model) 给出要固化的字段值（at 较新者胜，同 at 不覆盖） */
export type EvolvePatch = Record<string, Record<string, Partial<Pick<EvolveMetaEntry, 'context_window' | 'capabilities'>>>>

/** [evolve].enabled 总闸读取（缺省 false：一期 opt-in，不配整段即关） */
/** 沉淀写面开关读数（evolve-confirm-mode 三态）：off=false；confirm（缺省）与 auto=true——
 *  沉淀是读类活动（不花钱、不改动 config），确认模式下自动积累，无需弹窗。 */
export function evolveEnabled(cfg: { evolve?: { enabled?: boolean | 'confirm' } }): boolean {
  const v = cfg.evolve?.enabled
  return v !== false // 不写（confirm）与 true / 'confirm' 都开；显式 false 关
}

/** 字段值形状校验（读取容错单条目粒度）：v = 正整数或字符串数组（空数组合法 = 实测「明确无」表态，
 *  与鲜活 [] 短路语义同构）；source 非空；at 有限数 */
function parseValue(x: unknown): EvolveMetaValue | undefined {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return undefined
  const r = x as { v?: unknown; source?: unknown; at?: unknown }
  const okNum = typeof r.v === 'number' && Number.isInteger(r.v) && r.v > 0
  const okArr = Array.isArray(r.v) && r.v.every((t) => typeof t === 'string' && t.length > 0)
  if (!okNum && !okArr) return undefined
  if (typeof r.source !== 'string' || r.source.length === 0) return undefined
  if (typeof r.at !== 'number' || !Number.isFinite(r.at)) return undefined
  return { v: r.v as number | string[], source: r.source, at: r.at }
}

/** 全文解析（损坏/版本不识别 → undefined = 空沉淀）；逐条目坏值静默丢弃，好条目照常生效 */
function parseEvolveMeta(text: string): EvolveMetaFile | undefined {
  let j: unknown
  try {
    j = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return undefined
  const o = j as Record<string, unknown>
  if (o.version !== EVOLVE_META_VERSION) return undefined
  if (!o.entries || typeof o.entries !== 'object' || Array.isArray(o.entries)) return undefined
  const entries: EvolveMetaFile['entries'] = {}
  let updated = 0
  for (const [provider, models] of Object.entries(o.entries as Record<string, unknown>)) {
    if (!models || typeof models !== 'object' || Array.isArray(models)) continue
    for (const [model, raw] of Object.entries(models as Record<string, unknown>)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const e = raw as Record<string, unknown>
      const contextWindow = parseValue(e.context_window)
      const capabilities = parseValue(e.capabilities)
      if (!contextWindow && !capabilities) continue
      const ats = [contextWindow?.at ?? 0, capabilities?.at ?? 0, typeof e.updated_at === 'number' && Number.isFinite(e.updated_at) ? e.updated_at : 0]
      const entryUpdated = Math.max(...ats)
      ;(entries[provider] ??= {})[model] = {
        ...(contextWindow ? { context_window: contextWindow } : {}),
        ...(capabilities ? { capabilities } : {}),
        updated_at: entryUpdated,
      }
      if (entryUpdated > updated) updated = entryUpdated
    }
  }
  return { version: EVOLVE_META_VERSION, entries, updated_at: updated }
}

// 读取 memo（catalog.ts readCatalogCache 同款）：按 path+mtime 判缓存，外部改写文件最迟下次 stat 生效
let metaMemo: { path: string; mtimeMs: number; data: EvolveMetaFile | undefined } | undefined

/** 读取沉淀层（缺失/损坏/版本不识别 = undefined = 空沉淀）；写路径经 setEvolveMetaRaw 后 memo 已失效 */
export function readEvolveMeta(): EvolveMetaFile | undefined {
  const p = modelMetaPath()
  let st: fs.Stats
  try {
    st = fs.statSync(p)
  } catch {
    metaMemo = undefined
    return undefined
  }
  if (metaMemo && metaMemo.path === p && metaMemo.mtimeMs === st.mtimeMs) return metaMemo.data
  let data: EvolveMetaFile | undefined
  try {
    data = parseEvolveMeta(fs.readFileSync(p, 'utf8'))
  } catch {
    data = undefined
  }
  metaMemo = { path: p, mtimeMs: st.mtimeMs, data }
  return data
}

export function clearEvolveMetaMemo(): void {
  metaMemo = undefined
}

/** (provider, model) 的沉淀视图（未过 ttl 的字段）；全过期/无沉淀 = undefined（塌回内置表，R1.3） */
export function settledMetaView(
  provider: string,
  model: string,
  now = Date.now()
): { context_window?: EvolveMetaValue; capabilities?: EvolveMetaValue } | undefined {
  const e = readEvolveMeta()?.entries[provider]?.[model]
  if (!e) return undefined
  const out: { context_window?: EvolveMetaValue; capabilities?: EvolveMetaValue } = {}
  for (const field of ['context_window', 'capabilities'] as const) {
    const v = e[field]
    if (v && now - v.at < EVOLVE_META_TTL_MS) out[field] = v // 恰好 90 天算过期（与 diff.freshSediment 同侧，review P3 统一）
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function lockPath(): string {
  return modelMetaPath() + '.lock'
}

/** 沉淀写入（读-改-写全程持锁）：字段级 at 较新者胜、同 at 不覆盖（幂等）；无实际变化零写盘。
 *  写前快照到 backups/evolve/（design §2.2 写纪律；快照失败不阻断固化——条目级删除即回滚兜底）。 */
export async function settleEvolveMeta(patch: EvolvePatch): Promise<boolean> {
  return withFileLock(lockPath(), undefined, async () => {
    const p = modelMetaPath()
    let curText = ''
    try {
      curText = fs.readFileSync(p, 'utf8')
    } catch {
      /* 不存在 = 空沉淀起底 */
    }
    const cur = parseEvolveMeta(curText) ?? { version: EVOLVE_META_VERSION, entries: {}, updated_at: 0 }
    const next: EvolveMetaFile = { version: cur.version, entries: {}, updated_at: cur.updated_at }
    let changed = false
    let maxAt = cur.updated_at
    for (const [provider, models] of Object.entries(cur.entries)) next.entries[provider] = { ...models }
    for (const [provider, models] of Object.entries(patch)) {
      for (const [model, fields] of Object.entries(models)) {
        const entry: EvolveMetaEntry = { ...(next.entries[provider]?.[model] ?? { updated_at: 0 }) }
        let touched = false
        for (const field of ['context_window', 'capabilities'] as const) {
          const nv = fields[field]
          if (!nv) continue
          const ov = entry[field]
          if (ov && nv.at <= ov.at) continue
          entry[field] = nv
          if (nv.at > entry.updated_at) entry.updated_at = nv.at
          touched = true
        }
        if (!touched) continue
        ;(next.entries[provider] ??= {})[model] = entry
        if (entry.updated_at > maxAt) maxAt = entry.updated_at
        changed = true
      }
    }
    if (!changed) return false
    await snapshot('evolve', 'settle', fs.existsSync(p) ? [p] : []).catch(() => {})
    next.updated_at = maxAt
    await ensureDir(modeldockDir())
    await atomicWrite(p, JSON.stringify(next, null, 2) + '\n')
    metaMemo = undefined
    return true
  })
}

/** 条目级删除即回滚（R1.3）：model 缺省删整个 provider；无匹配 = false（零写盘）。走同一把锁。 */
export async function deleteEvolveMetaEntry(provider: string, model?: string): Promise<boolean> {
  return withFileLock(lockPath(), undefined, async () => {
    const p = modelMetaPath()
    let cur: EvolveMetaFile | undefined
    try {
      cur = parseEvolveMeta(fs.readFileSync(p, 'utf8'))
    } catch {
      return false
    }
    if (!cur || !cur.entries[provider]) return false
    const entries: EvolveMetaFile['entries'] = {}
    let changed = false
    for (const [pid, models] of Object.entries(cur.entries)) {
      if (pid === provider && model === undefined) {
        changed = true
        continue
      }
      if (pid === provider && model !== undefined && models[model]) {
        const rest = { ...models }
        delete rest[model]
        if (Object.keys(rest).length > 0) entries[pid] = rest
        changed = true
        continue
      }
      entries[pid] = models
    }
    if (!changed) return false
    await snapshot('evolve', 'delete', fs.existsSync(p) ? [p] : []).catch(() => {})
    await ensureDir(modeldockDir())
    await atomicWrite(p, JSON.stringify({ version: cur.version, entries, updated_at: Date.now() }, null, 2) + '\n')
    metaMemo = undefined
    return true
  })
}
