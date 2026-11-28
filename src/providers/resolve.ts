import type { ModelMeta } from '../config/types.js'
import { knownModelMeta, type KnownMeta } from './known.js'
import { catalogFlatTable, catalogModelMeta } from './catalog.js'
import { knownMetaTable } from './known.js'

export interface ResolveOpts {
  /** 上游 /models 响应自带的元数据（fetchModelIds 解析所得），优先级仅次于配置里已有的值。
   *  capabilities 三态同 UpstreamMeta：undefined=上游未表态、[]=上游明确无视觉（会短路内置表） */
  upstream?: { context_window?: number; max_output?: number; capabilities?: string[] }
  /** 探针实测能力（probe/verdict.ts probeCapabilityView 从 rt.probeVerdicts 派生），位次
   *  夹在 upstream /models 与内置表之间：config 显式 > /models > 探针 > 内置表，永不覆盖前两级。
   *  三态同 upstream.capabilities：undefined=探针未实测（落内置表）、[]=实测明确无（短路内置表）。
   *  context_window 无本层探针位（五级链形状不变，model-meta-evolution 任务 3）：ctx 档位实测
   *  （probeContextWindowView，鲜活 verdict → 沉淀层 → undefined 两级回退）由投影层（shared.ts
   *  projectModel）应用，config 显式值仍最高 */
  probeCapabilities?: string[]
  /** 服务 base_url：目录按厂商 host 精确匹配用 */
  baseUrl?: string
}

/**
 * 模型元数据分层解析（只补空、不覆盖），优先级从高到低：
 * 配置已有值 > 上游 /models 返回值 > 探针实测（probeCapabilities）> 内置表（预设+EXTRA）> models.dev 目录（缓存/快照）。
 * 按字段独立下探（如 Kimi 只报上下文，最大输出落到更低层）；五层皆无返回 undefined。
 * config 传该模型在 config.toml 里的现有条目（可为 null）。
 */
export function resolveModelMeta(
  id: string,
  config?: Partial<ModelMeta> | null,
  opts?: ResolveOpts
): KnownMeta | undefined {
  const known = knownModelMeta(id)
  const cat = catalogModelMeta(id, opts?.baseUrl)
  const pick = (...vals: Array<number | undefined>): number | undefined => {
    for (const v of vals) {
      if (typeof v === 'number' && Number.isInteger(v) && v > 0) return v
    }
    return undefined
  }
  const ctx = pick(config?.context_window, opts?.upstream?.context_window, known?.context_window, cat?.context_window)
  const out = pick(config?.max_output, opts?.upstream?.max_output, known?.max_output, cat?.max_output)
  // 能力（如 vision）：配置显式值 > 上游 /models 自带 > 探针实测 > 内置表；目录快照无此字段。
  // 任一层已表态（含 []=明确无视觉）即短路更低层——高优来源可能领先于低优来源，不该再补；
  // [] 非 nullish 所以天然压过探针与内置表，探针层只在 config 与 /models 都未表态时生效
  const caps = config?.capabilities ?? opts?.upstream?.capabilities ?? opts?.probeCapabilities ?? known?.capabilities
  if (ctx === undefined && out === undefined && !caps?.length) return undefined
  const res: KnownMeta = {}
  if (ctx !== undefined) res.context_window = ctx
  if (out !== undefined) res.max_output = out
  if (caps?.length) res.capabilities = [...caps]
  return res
}

/** 配置条目为主、解析链补空的合并视图；目录 / 内置表都救不动的条目原样返回（zcode 适配器写模型规则用） */
export function resolvedModelView(id: string, meta: ModelMeta | undefined, baseUrl?: string): ModelMeta | undefined {
  if (!meta) return undefined
  const r = resolveModelMeta(id, meta, { baseUrl })
  if (!r) return meta
  return {
    ...meta,
    context_window: meta.context_window ?? r.context_window,
    max_output: meta.max_output ?? r.max_output,
    capabilities: meta.capabilities ?? r.capabilities,
  }
}

/** 内置表 ∪ 目录（内置优先）。overview.knownModels 用：前端「填模型名→自动补上下文/输出」覆盖到长尾模型。
 *  引用稳定化 memo：按两路来源的引用判缓存（catalogFlatTable 在 mtime 变化/clearCatalogMemo 时
 *  重建引用、knownMetaTable 在 clearKnownTable 时重建）——此前每次调用 spread 新对象，server 的
 *  目录视图缓存按表对象引用判键恒 miss（每请求全量 stringify 8000+ 条）。返回共享只读对象，调用方不得修改。 */
let fullKnownMemo: { flat: object; known: object; table: Record<string, KnownMeta> } | undefined
export function fullKnownTable(): Record<string, KnownMeta> {
  const flat = catalogFlatTable()
  const known = knownMetaTable()
  if (fullKnownMemo && fullKnownMemo.flat === flat && fullKnownMemo.known === known) return fullKnownMemo.table
  const table = { ...flat, ...known }
  fullKnownMemo = { flat, known, table }
  return table
}
