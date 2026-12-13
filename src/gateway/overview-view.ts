/** 总览/视图域：buildConfigView、overview 缓存簇（TTL/单飞/SWR 决策）与 buildOverview、overview/tray/presence 端点。 */
import { createHash } from 'node:crypto'
import { AdminCtx, jsonRequestBody, profileRefForProvider } from './admin-shared.js'
import { allAdapters } from '../adapters/registry.js'
import { getFirstProviderSecret } from '../config/secrets.js'
import { DEFAULT_GATEWAY_PORT, type Protocol, type ProviderConfig } from '../config/types.js'
import { projectModel } from './shared.js'
import { resolveInstallCommand } from '../adapters/types.js'
import { sandboxNpmPrefix } from '../util/paths.js'
import { autostartOverview } from '../autostart.js'
import { sandboxInstallCapability } from './install.js'
import { PRESETS } from '../presets/data.js'
import { autoRouteInfo, isMeltdown, parseFallbackEntry, type GatewayRuntime } from './state.js'
import { resolveProbeModel } from './probe/engine.js'
import { usageTodayView } from './state/logs.js'
import { familyMatchedModels } from './pricing.js'
import { probeCapabilityView, probeContextWindowView } from './probe/verdict.js'
import { ensurePresetsLoaded, presetModels, presetsGenerationNow } from '../presets/data.js'
import { markUiLeaving, markUiPing, pendingTrayLiteRequest, requestTrayLite, trayLiteActive } from './presence.js'
import { peekSyncRequest } from './lan.js'
import { syncStatus } from '../sync/engine.js'
import { bi, getLang } from '../util/i18n.js'
/** provider 支持的协议集（config 层 Protocol 命名，与 adapter 的 clientProtocols 同一口径，
 *  编排侧派发前直接对拍两侧即可发现「该客户端 → 该服务会 404」）：默认协议（protocol，走
 *  base_url）∪ endpoints 的键（每协议端点）。排序保证输出稳定。 */
export function providerProtocols(p: ProviderConfig): Protocol[] {
  const set = new Set<Protocol>([p.protocol, ...(Object.keys(p.endpoints ?? {}) as Protocol[])])
  return [...set].sort()
}

export async function buildConfigView(rt: GatewayRuntime): Promise<Record<string, unknown>> {
  const cfg = rt.config
  const port = rt.port ?? cfg.gateway?.port ?? DEFAULT_GATEWAY_PORT
  // 各适配器 status 相互独立、只读，并发执行；Promise.all 保序，row 顺序与 allAdapters 一致
  const adapters = allAdapters(cfg)
  const statuses = await Promise.all(adapters.map((a) => a.status(cfg, port)))
  const harnessRows = adapters.map((a, i) => {
    const st = statuses[i]
    return {
      id: a.id,
      label: a.label,
      attached: !!cfg.harness[a.id],
      mode: cfg.harness[a.id]?.mode ?? null,
      route: cfg.harness[a.id]?.route ?? null,
      pointing: st.pointing ?? 'unknown',
      detail: st.detail ?? '',
      // 客户端能讲的协议集（adapter clientProtocols 原样投影）：null = 未声明（多协议自适应如
      // zcode/dsh、无法判定如 generic——与 pinProtocolConflict 的「未声明不校验」口径一致，
      // 编排侧对 null 不做协议对拍，宁漏检不误拦）
      protocols: a.clientProtocols ? [...a.clientProtocols] : null,
    }
  })
  return {
    active_profile: cfg.active_profile ?? null,
    gateway: { port },
    providers: Object.entries(cfg.providers).map(([id, p]) => ({
      id,
      name: p.name ?? id,
      base_url: p.base_url,
      protocol: p.protocol,
      // 该服务各协议端点的支持集（默认协议 + endpoints 键，providerProtocols 注）：
      // 编排侧与 harness.protocols 求交集，空集 = 派发必 404 的协议不兼容组合
      protocols: providerProtocols(p),
      auth_style: p.auth_style,
      key_ref: p.key_ref,
      proxy: p.proxy ?? 'direct',
      // 并发闸配置只读透出（编排器供给闸判定用：max_concurrency>=2 才允许 worker 扩容到 2）
      max_concurrency: p.max_concurrency ?? null,
      models: Object.entries(p.models ?? {}).map(([mid, meta]) => projectModel(mid, meta, { includeCapabilities: true, includeSource: true })),
    })),
    profiles: Object.entries(cfg.profiles).map(([name, p]) => ({
      name,
      provider: p.provider,
      default_model: p.default_model ?? null,
      aliases: p.aliases ?? {},
    })),
    harness: harnessRows,
    uptime_ms: Date.now() - rt.startedAt,
    reloads: rt.reloads,
  }
}

/** overview 短 TTL 缓存（UI 每 5s 轮询，避免每次全量 adapter IO；绑定 runtime 实例 + 配置重载代数，任一变化即失效）。
 *  data 存序列化后的字符串：TTL 内命中直接 end 缓存串，不再对几十-几百 KB 的 view 逐次重复 stringify。
 *  TTL 必须**大于** UI 轮询间隔（5000ms）才会在两次轮询之间有命中——曾为 2000ms，下次 5s 轮询前必过期，
 *  稳态每次轮询全量重跑 buildOverview（每 provider 一次 keychain getSecret + 适配器 status 探测），缓存形同虚设。 */
export const OVERVIEW_TTL_MS = 6_000
// parsed：与 data 同一次 buildOverview 产出的对象（可选，旧字面量/测试可不带）——hTrayState 投影
// 用它免掉每 5s 对几十-几百 KB 缓存串的重复 JSON.parse
export let overviewCache: { at: number; rt: GatewayRuntime; reloads: number; lang: string; data: string; parsed?: unknown } | null = null

// 显式失效代数：invalidateOverviewCache 每次 +1。rebuildOverview 写缓存前对拍构建起点快照——
// 构建期间发生的显式失效不被在飞重建的旧快照写回顶掉（POST /autostart 后紧随的 overview GET
// 回灌旧态竞态即此）。reloads 守卫只覆盖 persistConfig 的 reloads++ 路径，两条守卫各管各的。
let overviewInvalidationEpoch = 0

/** 立即失效 overview 缓存（轻量模式广播 / 页面加载用）：与 reloads++ 同效，但不虚增「重载次数」展示口径 */
export function invalidateOverviewCache(): void {
  overviewInvalidationEpoch++
  overviewCache = null
}

/** overview 缓存命中判定（`now` 可注入便于单测给定 TTL 窗口）：
 *  命中须同 runtime 实例 + 同配置重载代数 + 同语言（overview 文案随请求语言生成，语言不同不能互借）+ 未过 TTL。 */
export function overviewCacheHit(
  cached: NonNullable<typeof overviewCache>,
  rt: GatewayRuntime,
  reloads: number,
  lang: string,
  now: number
): boolean {
  return overviewServeDecision(cached, rt, reloads, lang, now) === 'hit'
}

/** overview 响应决策（`now` 可注入便于单测）：
 *  - hit：键匹配且 TTL 内——直发缓存串；
 *  - stale：键匹配但过 TTL，或配置重载代数已前进（reloads 不等）——先回旧快照（零等待），
 *    后台单飞重建，UI 下一轮轮询（≤5s）拿到新数据。Windows 冷探测（桌面客户端 reg query
 *    全树、DPAPI 解密 spawn PowerShell、PATH 同步全扫）只发生在后台，不再挡在用户打开页面
 *    的关键路径上；保存后的刷新同理（perf-p2-polish）：旧版 reloads 不等走 miss 同步重建，
 *    Windows 冷探测 memo 叠加时挡请求线程秒级，现降级 SWR + persistConfig 后预热追新；
 *  - miss：runtime 实例或请求语言不匹配——同步重建（旧串完全不可借：换代/异语言）。 */
export function overviewServeDecision(
  cached: NonNullable<typeof overviewCache>,
  rt: GatewayRuntime,
  reloads: number,
  lang: string,
  now: number
): 'hit' | 'stale' | 'miss' {
  if (cached.rt !== rt || cached.lang !== lang) return 'miss'
  if (cached.reloads !== reloads) return 'stale' // 保存后的旧串仍可先回：预热/SWR 单飞已在后台追新
  return now - cached.at < OVERVIEW_TTL_MS ? 'hit' : 'stale'
}

export let overviewRebuilding: Promise<unknown> | null = null

export async function rebuildOverview(rt: GatewayRuntime): Promise<string> {
  // 构建前快照代数/语言：构建期间恰有保存落盘（reloads++）时，完成后若盖新代数，旧数据会被
  // 当新鲜命中最多一个 TTL（用户「保存了页面不变」）；盖旧代数则下一轮决策自然判 stale 触发
  // 重建，不谎报新鲜。
  const reloadsAtStart = rt.reloads
  const langAtStart = getLang()
  const epochAtStart = overviewInvalidationEpoch
  const view = await buildOverview(rt)
  const data = JSON.stringify(view)
  // 构建期间发生显式失效（epoch 前进）则跳过写缓存、仅返回 data：旧快照写回会顶掉失效语义，
  // 被当新鲜命中回灌旧态（POST /autostart 后 overview 回灌旧态竞态即此）；下一次读取见 null
  // 缓存自然走同步重建。
  if (epochAtStart === overviewInvalidationEpoch) {
    overviewCache = { at: Date.now(), rt, reloads: reloadsAtStart, lang: langAtStart, data, parsed: view }
  }
  return data
}

/** overview 视图对象（hTrayState 投影用）：返回串与缓存串一致时直接复用缓存里 parse 好的对象，
 *  只有拿不到（无缓存/字面量没带 parsed）才真正 JSON.parse——托盘 5s 轮询不再每次付大串解析。 */
export async function overviewViewParsed(rt: GatewayRuntime): Promise<unknown> {
  const data = await overviewViewData(rt)
  const cached = overviewCache
  if (cached && cached.data === data && cached.parsed !== undefined) return cached.parsed
  return JSON.parse(data)
}

/** overview 视图串（hOverview 与 hTrayState 共用）。hit/stale/miss 决策见 overviewServeDecision 注；
 *  写后读契约：stale 因 reloads 前进且重建已在飞（写后预热刚开跑）时 join 它拿新数据——UI 保存后
 *  立即 load() 不吃旧串。缓存键含请求语言：文案随请求语言生成，语言不同不能互借缓存。 */
export async function overviewViewData(rt: GatewayRuntime): Promise<string> {
  const cached = overviewCache
  if (!cached) return rebuildOverview(rt)
  const decision = overviewServeDecision(cached, rt, rt.reloads, getLang(), Date.now())
  if (decision === 'hit') return cached.data
  if (decision === 'stale') {
    const written = cached.reloads !== rt.reloads
    if (written && overviewRebuilding) return overviewRebuilding.then(() => overviewViewData(rt))
    void startOverviewRebuild(rt)
    return cached.data
  }
  return rebuildOverview(rt)
}

/** 启动预热：后台构建一次 overview（顺带焐热适配器探测 memo、secrets 解密缓存与缓存串本身），
 *  把 Windows 冷探测的数秒成本（见 overviewServeDecision 注）付在无人等待时；失败静默（下次请求/轮询照常重建）。 */
export function warmupOverview(rt: GatewayRuntime, delayMs = 2_000): void {
  const timer = setTimeout(() => {
    overviewViewData(rt).catch(() => {})
  }, delayMs)
  timer.unref?.()
}

/** 配置写后预热（reloadRuntime 调用，perf-p2-polish）：SWR 降级后紧随写操作的 overview 读取
 *  经 join 在飞重建拿到新数据（见 overviewViewData 注），旧串可见窗口从下一轮轮询缩到毫秒级。
 *  仅当已有缓存（页面打开过）才预热——冷启动由 warmupOverview 兜；保存落在重建期间由完成回调补排；
 *  失败不追（等下一次请求/轮询按既有路径再试），防持续异常空转。 */
export function prewarmOverviewAfterWrite(rt: GatewayRuntime): void {
  const cached = overviewCache
  if (!cached || cached.rt !== rt) return
  if (cached.reloads === rt.reloads && cached.lang === getLang()) return
  void startOverviewRebuild(rt)
}

/** 后台单飞重建：SWR 追新与写后预热共用同一在飞 promise；完成时若期间又有保存落下则再排一轮。 */
function startOverviewRebuild(rt: GatewayRuntime): Promise<unknown> {
  if (overviewRebuilding) return overviewRebuilding
  overviewRebuilding = rebuildOverview(rt)
    .catch(() => null)
    .then((ok) => {
      overviewRebuilding = null
      if (ok !== null) prewarmOverviewAfterWrite(rt)
    })
  return overviewRebuilding
}

/** 控制台 v2 总览：全部用用户语言（服务/客户端），不含 provider/profile 等内部概念 */
export async function buildOverview(rt: GatewayRuntime): Promise<Record<string, unknown>> {
  const cfg = rt.config
  // 唯一「正在使用」口径：钉定 > 可用窗口 > 默认（含 enabled/熔断过滤，与转发同源）。
  // 服务卡、客户端行、手机页、/v1/models 全部消费它，不再各自用 active_profile 推算。
  const route = autoRouteInfo(rt)
  // harness → 当前路由到的 provider（钉死的 route 优先，否则跟随全局生效路由）
  const hidSvc: Record<string, string> = {}
  const hidFollows: Record<string, boolean> = {}
  for (const [hid, he] of Object.entries(cfg.harness ?? {})) {
    const pinned = !!(he.route && he.route !== 'default')
    const routeName = pinned ? he.route : cfg.active_profile
    const prof = routeName ? cfg.profiles[routeName] : undefined
    if (prof) hidSvc[hid] = prof.provider
    hidFollows[hid] = !pinned
  }
  const services = []
  // key 是否已配置并行预取：串行 await 在 keychain 后端下是逐 provider spawn 外部进程（overview
  // 稳态约每几秒重建一次，串行 N 次造成周期性延迟尖峰），结果与逐个 await 完全一致
  const providerEntries = Object.entries(cfg.providers)
  // 单个坏条目（key_ref 缺失/非法 → getSecret 抛可操作 SecretsError）降级为「未配置 key」
  // 展示，不炸整个 overview——一个手编坏 provider 不该把控制台首页打 500。
  // 多 key 池按序尝试（getFirstProviderSecret），池内有一把可读即视为已配置 key
  const keyPresence = new Map(await Promise.all(providerEntries.map(async ([id, p]) => {
    try {
      return [id, !!(await getFirstProviderSecret(p))] as const
    } catch {
      return [id, false] as const
    }
  })))
  for (const [id, p] of providerEntries) {
    // 引用该 provider 的 profile：active_profile 优先（与 /service/update 写 default_model/候选链的选择逻辑一致）
    const profileRef = profileRefForProvider(cfg, id)
    const profileEntry = profileRef ? cfg.profiles[profileRef] : undefined
    const models = Object.keys(p.models ?? {})
    const hasKey = keyPresence.get(id) ?? false
    const h = rt.health.get(id)
    const melted = isMeltdown(rt, id)
    services.push({
      id,
      label: p.name ?? id,
      base_url: p.base_url,
      protocol: p.protocol,
      endpoints: p.endpoints ?? undefined,
      hasKey,
      modelsCount: models.length,
      defaultModel: profileEntry?.default_model ?? models[0] ?? null,
      // 探针代表模型（probe-model-select，resolveProbeModel 统一口径）：服务健康弹层的探针模型
      // 下拉回显值。探针模型非每请求易变字段（跟随配置），进 overview 主载荷不击穿文本 diff
      probeModel: resolveProbeModel(cfg, id),
      probeModelExplicit: typeof p.probe_model === 'string' && p.probe_model.trim() !== '',
      fallback: (profileEntry?.fallback ?? [])
        .map((e) => parseFallbackEntry(e))
        .filter((x): x is { providerId: string; model?: string } => x !== null)
        .map((x) => ({ provider: x.providerId, model: x.model ?? null })),
      // 「正在使用」= 全局生效主服务（钉定/定时窗口/默认，含可用性过滤），不是 active_profile
      inUse: id === route.provider,
      enabled: p.enabled !== false,
      priority: p.priority ?? 0,
      down: melted,
      meltdown_until: melted ? (h?.meltdown_until ?? null) : null,
      // lastMs 不进 overview：每请求都变的字段会击穿 UI 文本 diff（有流量时串恒变 → 每轮询全量
      // 重传 + 全页重绘），与 usageToday 一并拆到 /usage-live 轻端点（hUsageLive）按需更新
      // 探针实测能力按 (provider, model) 派生进投影：能力徽标据此区分 实测（带探针时间）/目录；
      // ctx 档位实测同构派生（两级回退，model-meta-evolution 任务 3）进 context_window 投影位
      models: Object.entries(p.models ?? {}).map(([mid, meta]) => {
        const pc = probeCapabilityView(rt, id, mid)
        const cw = probeContextWindowView(rt, id, mid)
        // at 归 capabilities 徽标（capability_at）；context_window 只带值（ctx 徽标一期无消费面）
        const probe = pc
          ? { capabilities: pc.capabilities, at: pc.at, ...(cw ? { context_window: cw.context_window } : {}) }
          : cw
            ? { context_window: cw.context_window, at: cw.at }
            : undefined
        return projectModel(mid, meta, { includeCapabilities: true, ...(probe ? { probe } : {}) })
      }),
    })
  }
  // 兼容旧字段名：isCurrent 与 inUse 同值（移动端/PWA 旧页面可能仍读它）
  services.forEach((s: { isCurrent?: boolean; inUse: boolean }) => { s.isCurrent = s.inUse })
  const current = route.provider
    ? { id: route.provider, label: route.providerLabel ?? route.provider, model: route.model }
    : null
  // 默认路由（active_profile）：配置态语义（接入跟随/直连目标），与「正在使用」分开
  const defaultRoute = route.defaultProvider
    ? { id: route.defaultProvider, label: route.defaultProviderLabel ?? route.defaultProvider, model: route.defaultModel }
    : null
  const port = rt.port ?? cfg.gateway?.port ?? DEFAULT_GATEWAY_PORT
  const usedByMap: Record<string, string[]> = {}
  // 各适配器 status 相互独立、只读，并发执行；Promise.all 保序，按 adapter 取回，顺序不受并发影响。
  // clientProfileOptions 与 status 一并并发：曾放在下方 clients 组装循环里逐个 await（当前仅 dsh
  // 实现，读 YAML 目录），是 overview 重建路径上唯一的串行点，并行后与 status 同窗口完成
  const adapters = allAdapters(cfg)
  const [statuses, profileOptsList] = await Promise.all([
    Promise.all(adapters.map(async (a) => [a, await a.status(cfg, port)] as const)),
    Promise.all(adapters.map((a) => (a.clientProfileOptions ? a.clientProfileOptions() : Promise.resolve(null)))),
  ])
  const statusByAdapter = new Map(statuses)
  const clients = []
  for (const [i, a] of adapters.entries()) {
    const st = statusByAdapter.get(a)!
    const he = cfg.harness[a.id]
    const baseProviderId = he && hidSvc[a.id] ? hidSvc[a.id] : undefined
    // 跟随全局的客户端：服务随「正在使用」走（含定时窗口）；钉定路由的仍写自己的服务
    const providerId = he && hidFollows[a.id] ? (route.provider ?? baseProviderId) : baseProviderId
    // 钉定信息：route 存钉住的 profile 名（null = 跟随全局），pinnedProvider 是该 profile 指向的服务 id（UI 下拉回显用）
    const pinnedRoute = he?.route && he.route !== 'default' ? he.route : null
    clients.push({
      id: a.id,
      label: a.label,
      installed: st.installed,
      attached: st.attached,
      pointing: st.pointing ?? 'unknown',
      detail: st.detail ?? '',
      service: providerId ? (cfg.providers[providerId]?.name ?? providerId) : null,
      followsActive: !!(he && hidFollows[a.id]),
      mode: he?.mode ?? null,
      directSupported: a.directMode === true,
      route: pinnedRoute,
      pinnedProvider: pinnedRoute ? (cfg.profiles[pinnedRoute]?.provider ?? null) : null,
      // 客户端自身 profile（dsh 的 desktop/web 等）：未接入时 UI 据此渲染接入范围选择；attached 后回显已选范围
      clientProfiles: profileOptsList[i],
      clientScope: he?.client_profiles ?? null,
      // 沙箱安装能力（枚举语义见 sandboxInstallCapability）：'unsupported' 时 UI 降级为只展示安装指引
      install: a.install ? {
        auto: !!a.install.command,
        command: resolveInstallCommand(a.install.command),
        guide: a.install.guide,
        homepage: a.install.homepage ?? null,
        sandboxInstall: sandboxInstallCapability(a),
        // 自动卸载能力：null=未声明（UI 不出卸载按钮）；sandbox=卸载是否只落沙箱（FAKE_HOME 下
        // npm 全局卸载经 prefix 重定向，只卸装进沙箱的副本）
        uninstall: resolveInstallCommand(a.install.uninstall)
          ? { command: resolveInstallCommand(a.install.uninstall)!, sandbox: sandboxNpmPrefix() !== null }
          : null,
      } : null,
    })
    if (he && providerId) (usedByMap[providerId] ||= []).push(a.label)
  }
  // 每个服务被哪些客户端使用
  services.forEach((s: any) => { s.usedBy = usedByMap[s.id] ?? [] })
  return {
    ok: true,
    gateway: {
      port,
      running: true,
      // dev 沙箱实例（run_dev 设置）：配置/日志/客户端写入全部隔离在沙箱 home，UI 据此显示徽标与写操作警示
      sandbox: process.env.MODELRDOCK_DEV_SANDBOX === '1',
      home: (await import('../util/paths.js')).modeldockDir(),
      autoRoute: {
        ...autoRouteInfo(rt),
        failoverOn429: (rt.config.gateway?.failover_status_codes ?? []).includes(429),
        autoFallback: rt.config.gateway?.auto_fallback !== false,
      },
      autostart: autostartOverview(),
      // 轻量模式（派生态，不落盘）：无任何 Web UI 打开时为 true；trayLiteRequest 供已开页面
      // 轮询感知「进入轻量模式」的关闭广播（时间戳，页面侧按新于上次所见去重）
      trayLite: trayLiteActive(Date.now()),
      trayLiteRequest: pendingTrayLiteRequest(),
    },
    current: current ? { id: current.id, label: current.label, model: current.model } : null,
    // 默认路由（active_profile）：与 current（正在使用）区分，供电台「跟随全局」/直连目标等配置态使用
    defaultRoute,
    services,
    clients,
    // 多机同步状态行（M2）：只读展示，控制台不做同步配置（去电脑端命令行）
    sync: await syncStatus(),
    // 附近电脑的待确认拉取请求（sync-nearby，单槽 120s）：确认卡据此显示
    syncRequest: peekSyncRequest(),
    // usageToday 不进 overview（每请求易变，会击穿 UI 文本 diff），拆到 /usage-live 轻端点，
    // 同 model-catalog「不进 overview」的先例
  }
}

/** 实时字段轻端点：今日用量（内存累计器 + 重启回填当日日志）与各服务最近一次成功延迟。
 *  全内存读零 IO；UI 每 5s 轮询本端点做定向 DOM 更新，overview 主载荷因此保持稳定。 */
export async function hUsageLive(c: AdminCtx): Promise<void> {
  const { rt, res } = c
  const ms: Record<string, number | null> = {}
  for (const [id, h] of rt.health) {
    if (rt.config.providers[id]) ms[id] = h.lastMs ?? null
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  // 家族匹配 registry 传入：usageTodayView 内部按今日窗口 by_model 键过滤（pricing-family-match）
  res.end(JSON.stringify({ ok: true, usageToday: usageTodayView(familyMatchedModels()), ms }))
  return
}

export async function hOverview(c: AdminCtx): Promise<void> {
  const { rt, res } = c
  markUiPing(Date.now()) // 控制台页面的 5s overview 轮询即在场心跳（免新端点高频调用）
  // 先构建再发头（P2-8）：构建失败时头未发出，顶层兜底（server.ts handleRequest catch）能走
  // sendError 回可操作错误 JSON——先发 200 再 await 的旧写法在构建抛点时只能 res.destroy()，
  // 5s 轮询的控制台拿到 200 空体/连接 RST，UI 误报「网关未响应」而非真实错误
  const data = await overviewViewData(rt)
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(data) // 命中直接写缓存串，不再重复 stringify（view 几十-几百 KB）
  return
}

/** 预设目录端点（perf-p2-polish）：预设附带模型目录从 overview 轮询载荷拆出——presets 在进程内
 *  近似恒定（ensurePresetsLoaded 幂等；例外：同步导入 applyImportedDoc 会在进程内 reloadPresets，
 *  缓存按 presetsGenerationNow 代数判失效），旧形态每 5s 轮询重复携带 ~30KB 静态数据。
 *  「添加服务」浮层打开时才拉。序列化缓存 + ETag（hModelCatalog 同款）：重复打开命中 304，
 *  连 stringify 都省。presets.json 格式错误在此首次触达时抛出
 *  （原 buildOverview 首屏报错点移到这里，BUG-12 的可操作报错不丢）。 */
let presetsViewCache: { gen: number; data: string; etag: string } | null = null
export function presetsView(): { data: string; etag: string } {
  // 缓存按预设表代数判失效：同步导入（applyImportedDoc → reloadPresets）在网关进程内改了
  // PRESETS 后，「添加服务」目录必须即时反映新预设——旧实现只认「进程内恒定」，导入后
  // 旧串 + 旧 ETag 一路 304，直到重启才翻新
  const gen = presetsGenerationNow()
  if (presetsViewCache && presetsViewCache.gen === gen) return presetsViewCache
  ensurePresetsLoaded()
  const data = JSON.stringify({
    ok: true,
    presets: PRESETS.map((p) => {
      const pm = presetModels(p)
      return {
        id: p.id, label: p.label, vendor: p.vendor, base_url: p.base_url, protocol: p.protocol,
        endpoints: p.endpoints ?? undefined, docs_url: p.docs_url ?? null,
        models: pm ? Object.fromEntries(Object.entries(pm).map(([mid, m]) => [mid, { display_name: m.display_name, context_window: m.context_window, max_output: m.max_output, capabilities: m.capabilities ?? [] }])) : undefined,
      }
    }),
  })
  const etag = '"' + createHash('sha256').update(data).digest('base64url').slice(0, 22) + '"'
  presetsViewCache = { gen, data, etag }
  return presetsViewCache
}

export async function hPresetsCatalog(c: AdminCtx): Promise<void> {
  const { req, res } = c
  const { data, etag } = presetsView()
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { etag, 'cache-control': 'no-cache' })
    res.end()
    return
  }
  res.writeHead(200, { 'content-type': 'application/json', etag, 'cache-control': 'no-cache' })
  res.end(data)
  return
}

/** 托盘状态数据源：overview 的瘦身投影（托盘菜单需要的字段，几 KB）。
 *  复用 overview 的 6s TTL 缓存——托盘 5s 轮询与控制台轮询共享同一份重建，不抬高 buildOverview 频率；
 *  两平台托盘共用本端点（C# 侧无 Decodable，正则解析吃不动嵌套数组，载荷必须小） */
export async function hTrayState(c: AdminCtx): Promise<void> {
  const { rt, res } = c
  const view = await overviewViewParsed(rt) as {
    gateway?: { autoRoute?: { forced?: string | null; schedule?: { applied?: boolean } } }
    current?: { id: string; label: string; model?: string | null } | null
    services?: Array<{ id: string; label: string; inUse?: boolean; enabled?: boolean; down?: boolean; defaultModel?: string | null; models?: Array<{ id: string; display_name?: string | null }> }>
    clients?: Array<{ id: string; label: string; installed?: boolean; attached?: boolean; mode?: string | null; route?: string | null; pinnedProvider?: string | null; followsActive?: boolean; service?: string | null }>
  }
  const payload = {
    ok: true,
    // 轻量模式为派生态，live 求值而非读 6s 缓存的 overview 串：托盘勾选态少一档陈旧
    trayLite: trayLiteActive(Date.now()),
    current: view.current ?? null,
    autoPin: view.gateway?.autoRoute?.forced ?? null,
    scheduleApplied: view.gateway?.autoRoute?.schedule?.applied === true,
    services: (view.services ?? []).map((s) => ({
      id: s.id,
      label: s.label,
      inUse: s.inUse === true,
      enabled: s.enabled !== false,
      down: s.down === true,
      defaultModel: s.defaultModel ?? null,
      models: (s.models ?? []).map((m) => ({ id: m.id, display: m.display_name ?? null })),
    })),
    clients: (view.clients ?? [])
      .filter((cl) => cl.installed === true)
      .map((cl) => ({
        id: cl.id,
        label: cl.label,
        attached: cl.attached === true,
        mode: cl.mode ?? null,
        route: cl.route ?? null,
        pinnedProvider: cl.pinnedProvider ?? null,
        followsActive: cl.followsActive === true,
        service: cl.service ?? null,
      })),
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
  return
}

/** 轻量模式入口（托盘菜单点击）：向已开页面广播关闭请求（overview 的 trayLiteRequest 字段，
 *  页面感知后 window.close()，被浏览器拦截时页面显示手动关闭提示）。请求体不解析
 *  （托盘双端发 {} / {"enabled":true}，仅读取以复用连接） */
export async function hTrayLite(c: AdminCtx): Promise<void> {
  const { req, res, audit } = c
  await jsonRequestBody(req)
  requestTrayLite(Date.now())
  invalidateOverviewCache() // 广播时间戳即刻可见：页面最迟下一个 5s 轮询拿到
  audit(bi('进入轻量模式', 'Enter lightweight mode'), '-')
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, trayLite: trayLiteActive(Date.now()) }))
  return
}

/** 页面在场心跳（页面 15s 一次，不受 document.hidden 门控——后台标签页也算「打开的 UI」）；
 *  pagehide 的 sendBeacon 带 {"leaving":true} 即刻离场，不等 TTL */
export async function hUiPresence(c: AdminCtx): Promise<void> {
  const { req, res } = c
  const b = await jsonRequestBody(req)
  if (b.leaving === true) markUiLeaving(Date.now())
  else markUiPing(Date.now())
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true }))
  return
}

