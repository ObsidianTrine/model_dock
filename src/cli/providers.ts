import { confirm, input, password, search, select } from '@inquirer/prompts'
import { readFileSync } from 'node:fs'
import { c, maskSecret, printTable, slugify, t } from '../util/index.js'
import { mutateConfig, loadConfig } from '../config/store.js'
import { addService, removeProviderCascade } from '../ops.js'
import { defaultStore, deleteSecret, getSecret, makeKeyRef, providerAllKeyRefs, setSecret, type SecretBackend } from '../config/secrets.js'
import { PRESETS, findPreset, ensurePresetsLoaded } from '../presets/data.js'
import { fetchModelIds } from '../providers/fetch.js'
import { resolveModelMeta } from '../providers/resolve.js'
import { refreshCatalog } from '../providers/catalog.js'
import { endpointRisks } from '../gateway/relay.js'
import { resolveModelFallback } from '../ops/service.js'
import { lookupPriceExact } from '../gateway/pricing.js'
import { exitWithError, exitWithThrown } from './shared.js'
import { displayPath, modelCatalogCachePath, secretsPath } from '../util/paths.js'
import { buildProbePlan, makeRelayProbeTransport, probeConfigView, runProbeSuite } from '../gateway/probe/engine.js'
import { getProbeRunner } from '../gateway/probe/runners/index.js'
import { PROBE_REGISTRY, getProbeDef, probeTitle } from '../gateway/probe/registry.js'
import { probeBudgetState, probeMonthBreakdown, readProbeLedger } from '../gateway/probe/ledger.js'
import { CTX_PROBE_ID, ctxClaimTokens, ctxLadderTokens, ctxMarkConfirmed, ctxMonthUsage, ctxPadTarget, evolveGateView } from '../gateway/probe/ctxgate.js'
import { probeVerdictView } from '../gateway/probe/verdict.js'
import { buildRuntime } from '../gateway/state.js'
import type { ProbeVerdictState } from '../gateway/state/types.js'

function backendLabel(backend: SecretBackend): string {
  if (backend === 'keychain') return 'macOS Keychain'
  if (backend === 'secret-service') return t('Linux Secret Service 钥匙环', 'Linux Secret Service keyring')
  return process.platform === 'win32'
    ? t('本地加密文件 {f}（DPAPI）', 'Local encrypted file {f} (DPAPI)', { f: displayPath(secretsPath()) })
    : t('本地文件 {f}（0600）', 'Local file {f} (0600)', { f: displayPath(secretsPath()) })
}
import type { AuthStyle, Config, Protocol } from '../config/types.js'
import { loadCfg } from './shared.js'

async function askKey(opts: { key?: string; keyEnv?: string }): Promise<string> {
  if (opts.keyEnv) {
    const v = process.env[opts.keyEnv]
    if (!v) {
      console.error(c.red(t('✗ 环境变量 {v} 未设置', '✗ Environment variable {v} is not set', { v: opts.keyEnv })))
      process.exit(1)
    }
    return v
  }
  if (opts.key === '-') return readFileSync(0, 'utf8').trim() // 约定：--key - 从 stdin 读（避免进 shell history）
  if (opts.key) {
    // 泄露面告警（不阻断，兼容既有脚本）：字面量 --key 会进 shell history 与进程列表
    console.error(c.yellow(t('⚠ --key 直传会进入 shell 历史与进程列表，有泄露风险；建议改用 --key -（stdin 读入）或 --key-env', '⚠ A literal --key lands in shell history and the process list; prefer --key - (stdin) or --key-env')))
    return opts.key
  }
  return password({ message: t('粘贴 API key（输入不回显）', 'Paste the API key (input is hidden)'), mask: '*' })
}

/** 校验 base_url 是合法 http(s) URL，不合法给可操作报错 */
function requireValidBaseUrl(url: string): void {
  try {
    const u = new URL(url)
    if (!/^https?:$/.test(u.protocol) || !u.hostname) throw new Error('bad')
  } catch {
    exitWithError(t('接口地址不合法：{u}', 'Invalid base URL: {u}', { u: url }), t('必须是完整 URL，含协议头（如 https://api.example.com）', 'Must be a full URL including the scheme (e.g. https://api.example.com)'))
  }
}

/** 合法但有风险的地址（明文 http、本机/内网）打印警告，不阻断 */
function warnEndpointRisks(url: string): void {
  for (const r of endpointRisks(url)) console.error(c.yellow(`⚠ ${r}`))
}

/** 从上游拉取模型列表并合并进模型目录；返回新增数与补齐了元数据的既有条目数。
 *  慢网络 I/O 在 mutateConfig 锁外进行；临界区内只合并 models 字段，不覆盖并发修改的其他字段（key_ref 等）。 */
export async function refreshModelsInto(providerId: string, cfg?: Config): Promise<{ added: number; filled: number }> {
  cfg = cfg ?? (await loadConfig())
  const provider = cfg.providers[providerId]
  if (!provider) throw new Error(t('provider「{id}」不存在', 'provider "{id}" does not exist', { id: providerId }))
  const fetched = await fetchModelIds(provider)
  let added = 0
  let filled = 0
  await mutateConfig((c) => {
    const p = c.providers[providerId]
    if (!p) throw new Error(t('provider「{id}」不存在', 'provider "{id}" does not exist', { id: providerId }))
    const models = { ...(p.models ?? {}) }
    for (const id of fetched.ids) {
      const ex = models[id]
      // 上游自带能力（含 []=明确无视觉）只补空落盘；内置表推断的能力不落盘——保持读时解析，表更新即时生效
      const upCaps = fetched.meta[id]?.capabilities
      // 填充链走 resolveModelMeta 分层解析（只补空；见 providers/resolve.ts）
      const r = resolveModelMeta(id, ex ?? null, { upstream: fetched.meta[id], baseUrl: provider.base_url })
      if (!ex) {
        models[id] = {
          display_name: fetched.display[id],
          source: 'fetched',
          ...(r?.context_window != null ? { context_window: r.context_window } : {}),
          ...(r?.max_output != null ? { max_output: r.max_output } : {}),
          ...(upCaps !== undefined ? { capabilities: [...upCaps] } : {}),
        }
        added++
      } else if (r && (ex.context_window == null || ex.max_output == null || (ex.capabilities == null && upCaps !== undefined))) {
        const patch: { context_window?: number; max_output?: number; capabilities?: string[] } = {}
        if (ex.context_window == null && r.context_window != null) patch.context_window = r.context_window
        if (ex.max_output == null && r.max_output != null) patch.max_output = r.max_output
        if (ex.capabilities == null && upCaps !== undefined) patch.capabilities = [...upCaps]
        if (patch.context_window !== undefined || patch.max_output !== undefined || patch.capabilities !== undefined) {
          models[id] = { ...ex, ...patch }
          filled++
        }
      }
    }
    p.models = models
  })
  return { added, filled }
}

export async function cmdProviderAdd(
  presetId: string | undefined,
  opts: { name?: string; baseUrl?: string; protocol?: Protocol; auth?: AuthStyle; key?: string; keyEnv?: string; noFetch?: boolean; yes?: boolean }
): Promise<void> {
  const cfg = await loadCfg()
  ensurePresetsLoaded()
  let preset = presetId ? findPreset(presetId) : undefined
  if (presetId && !preset) {
    console.error(c.red(t('✗ 未知预设「{id}」', '✗ Unknown preset: {id}', { id: presetId })))
    console.error(c.gray(t('可用预设：{list}', 'Available presets: {list}', { list: PRESETS.map((p) => p.id).join(', ') })))
    process.exit(1)
  }

  let baseUrl = opts.baseUrl
  let protocol = opts.protocol
  let authStyle = opts.auth
  let label = opts.name

  if (!preset && !baseUrl) {
    const picked = await search({
      message: t('选择 provider 预设（输入关键词过滤，url 会自动填好）', 'Pick a provider preset (type to filter; the URL is filled in for you)'),
      source: (term) => {
        const kw = (term ?? '').toLowerCase()
        const items = PRESETS.filter((p) => !kw || `${p.label} ${p.vendor} ${p.id}`.toLowerCase().includes(kw)).map(
          (p) => ({ name: `${p.label}  ${c.gray(p.base_url)}`, value: p.id })
        )
        items.push({ name: t('自定义…（手填 url / 协议）', 'Custom… (enter URL / protocol manually)'), value: '__custom__' })
        return Promise.resolve(items)
      },
    })
    if (picked === '__custom__') {
      baseUrl = await input({ message: t('base_url（如 https://api.example.com）', 'base_url (e.g. https://api.example.com)') })
      protocol = (await select({ message: t('协议', 'Protocol'), choices: [
        { name: t('anthropic（/v1/messages）', 'anthropic (/v1/messages)'), value: 'anthropic' as Protocol },
        { name: t('openai（/v1/chat/completions）', 'openai (/v1/chat/completions)'), value: 'openai' as Protocol },
      ] })) as Protocol
      authStyle = (await select({ message: t('鉴权方式', 'Auth style'), choices: [
        { name: t('Bearer（Authorization 头）', 'Bearer (Authorization header)'), value: 'bearer' as AuthStyle },
        { name: 'x-api-key', value: 'x-api-key' as AuthStyle },
      ] })) as AuthStyle
      label = await input({ message: t('显示名称', 'Display name'), default: slugify(baseUrl) })
    } else {
      preset = findPreset(picked)
    }
  }
  if (!preset && !baseUrl) {
    console.error(c.red(t('✗ 未选择预设也未提供 --base-url', '✗ No preset selected and no --base-url given')))
    process.exit(1)
  }
  requireValidBaseUrl(baseUrl ?? preset!.base_url)
  warnEndpointRisks(baseUrl ?? preset!.base_url)

  const key = await askKey(opts)
  const backend: SecretBackend = cfg.security?.store ?? (await defaultStore())

  // 是否设为默认路由：yes 直接设（仅空配置时生效），否则交互确认。委托 addService 时一并传入。
  let setActiveIfEmpty = opts.yes
  if (!opts.yes) {
    setActiveIfEmpty = await confirm({ message: t('设为默认路由？', 'Set as the default route?') })
  }

  // 全部委托 ops.addService：创建/查重/校验/命名（auto-<id>）/激活以 ops 版为准——
  // 不再无条件抢 active_profile（仅空配置且用户确认时才设）。CLI 与 Web 从此行为一致。
  let added: import('../ops.js').AddServiceResult
  try {
    added = await addService(preset?.id ?? 'custom', key, {
      setActiveIfEmpty,
      // 模型填入走下方 refreshModelsInto（还原 CLI 原有自动拉取），避免 addService 在线兜底重复拉
      fetch: false,
      name: label,
      base_url: opts.baseUrl,
      protocol,
      auth_style: authStyle,
    })
  } catch (e) {
    exitWithThrown(e)
  }
  const id = added.providerId
  console.log(c.green(t('✓ provider「{id}」已添加（key 存入 {b}）', '✓ provider "{id}" added (key stored in {b})', { id, b: backendLabel(backend) })))
  if (preset?.docs_url) console.log(c.gray(t('  获取 key：{u}', '  Get a key: {u}', { u: preset.docs_url })))

  if (!opts.noFetch) {
    try {
      const { added: nAdded } = await refreshModelsInto(id)
      // 统计口径：refreshModelsInto 内部经 mutateConfig 重新读盘合并，必须拉取后重新 loadConfig
      // 再数（对齐 cmdModelRefresh）——用拉取前的旧快照会把无预设服务报成「共 0 个」
      const cfgAfter = await loadConfig()
      const total = Object.keys(cfgAfter.providers[id]?.models ?? {}).length
      console.log(c.green(t('✓ 自动拉取模型：新增 {a} 个，共 {n} 个', '✓ Fetched models automatically: {a} new, {n} total', { a: nAdded, n: total })))
    } catch (e) {
      console.log(c.yellow(t('提示: {m}', 'Hint: {m}', { m: (e as Error).message })))
    }
  }
}

export async function cmdProviderList(): Promise<void> {
  const cfg = await loadCfg()
  const ids = Object.keys(cfg.providers)
  if (ids.length === 0) {
    console.log(c.gray(t('暂无 provider；modeldock provider add 添加', 'No providers yet. Add one: modeldock provider add')))
    return
  }
  // active_profile 解析到其引用的 provider id，`*` 标在服务上（此前误用 profile 名直接比较）
  const activeProvider = cfg.active_profile ? cfg.profiles[cfg.active_profile]?.provider : undefined
  const rows = []
  for (const id of ids) {
    const p = cfg.providers[id]
    // 单坏 key_ref 条目不炸整表（700e29f 同根残留，2026-11-02 复查）：缺字段/非串/解不开
    // 降级为「(不可读)」，行本身带 id 即点名；其余条目照常显示
    let key: string | null = null
    let unreadable = false
    try {
      if (typeof p.key_ref !== 'string') unreadable = true
      else key = await getSecret(p.key_ref)
    } catch {
      unreadable = true
    }
    rows.push({
      id: id === activeProvider ? `${id} *` : id,
      name: p.name ?? '',
      base_url: p.base_url,
      protocol: p.protocol,
      key: unreadable ? t('(不可读)', '(unreadable)') : maskSecret(key),
      models: String(Object.keys(p.models ?? {}).length),
    })
  }
  printTable(rows, ['id', 'name', 'base_url', 'protocol', 'key', 'models'])
  console.log(c.gray(t('* = 当前路由（active_profile）指向的服务；key 已脱敏', '* = the service the active route (active_profile) points to; keys are masked')))
}

export async function cmdProviderRm(id: string): Promise<void> {
  const cfg = await loadCfg()
  const p = cfg.providers[id]
  if (!p) {
    console.error(c.red(t('✗ provider「{id}」不存在', '✗ provider "{id}" does not exist', { id })))
    process.exit(1)
  }
  const usedBy = Object.entries(cfg.profiles).filter(([, prof]) => prof.provider === id).map(([k]) => k)
  // 钉定保护：这些 profile 被删除后，钉在上面的 harness.route 会悬空（请求 503），先解除再删。
  // file 模式客户端自管路由、不沿网关转发，删除服务不影响它，不拦截（其 route 随删除一并清掉）。
  const pinnedIds = Object.entries(cfg.harness ?? {})
    .filter(([, he]) => he.route && he.mode !== 'file' && usedBy.includes(he.route))
    .map(([hid]) => hid)
  if (pinnedIds.length > 0) {
    const pinnedProfiles = [...new Set(Object.values(cfg.harness ?? {}).filter((he) => he.mode !== 'file').map((he) => he.route).filter((r): r is string => !!r && usedBy.includes(r)))]
    console.error(c.red(t('✗ 有客户端钉定在引用该服务的路由上（{routes}）：{ids}', '✗ Clients are pinned to routes that reference this provider ({routes}): {ids}', { routes: pinnedProfiles.join('、'), ids: pinnedIds.join(', ') })))
    console.error(c.yellow(t('提示: 先解除钉定（modeldock harness route <id> default），再删除', 'Hint: unpin first (modeldock harness route <id> default), then delete')))
    process.exit(1)
  }
  if (usedBy.length > 0 && !(await confirm({ message: t('profile {list} 引用了它，仍要删除？', 'Profiles {list} reference it. Delete anyway?', { list: usedBy.join(', ') }) }))) return
  // 提交序：先配置写（可失败、原子回滚），成功后才删密钥（不可逆）——顺序反了的话，配置写
  // 失败会把 key 永久删掉而 provider 还留在配置里，无从回滚（与 add 路径「先存后写」对称）
  await mutateConfig((c) => {
    // 与 Web 控制台 /service/delete 共用：连带清理自动路由强制服务、备用链与定时切换窗口
    removeProviderCascade(c, id)
  })
  // 全量口径（providerAllKeyRefs）：keys[] 池 + 池存在时残留的 key_ref 旧引用，逐条尽力删
  const failed: string[] = []
  for (const ref of providerAllKeyRefs(p)) {
    try {
      await deleteSecret(ref, { source: 'cli', via: 'provider rm' })
    } catch (e) {
      failed.push((e as Error).message)
    }
  }
  if (failed.length > 0) {
    console.error(c.yellow(t('⚠ provider「{id}」已从配置删除，但 {n} 个密钥清理失败：{m}', '⚠ Provider "{id}" removed from config, but {n} key(s) failed to clean up: {m}', { id, n: String(failed.length), m: failed.join('; ') })))
    console.error(c.gray(t('提示: 可检查 {f} 后手动清理该条目', 'Hint: inspect {f} and clean the entry manually', { f: displayPath(secretsPath()) })))
    return
  }
  console.log(c.green(t('✓ provider「{id}」及 key 已删除', '✓ provider "{id}" and its key deleted', { id })))
}

export async function cmdProviderSetKey(
  id: string,
  opts: { key?: string; keyEnv?: string; add?: boolean }
): Promise<void> {
  const cfg = await loadCfg()
  const p = cfg.providers[id]
  if (!p) {
    console.error(c.red(t('✗ provider「{id}」不存在', '✗ provider "{id}" does not exist', { id })))
    process.exit(1)
  }
  const key = await askKey(opts)
  const backend: SecretBackend = cfg.security?.store ?? (await defaultStore())
  if (opts.add) {
    // 多 key 池追加（--add）：新 key 落 keys[] 池尾。密钥 id 不能直接复用 provider id（那会把
    // 上一把覆盖掉），用 <id>-k<序号> 并与池内既有引用去重；移除单把 key 在 config.toml 的
    // keys 数组里手删对应条目（secrets 条目残留无害，不会被读取）
    // 沙箱守卫与 setSecret 内部同规：FAKE_HOME 下外部后端强制落 file，预演的 slot 引用必须一致
    const effBackend: SecretBackend =
      process.env.MODELRDOCK_FAKE_HOME && (backend === 'keychain' || backend === 'secret-service') ? 'file' : backend
    // 建池即迁移（2026-11-12 审查 P1-2）：keys 从空建池时把原 key_ref 并入池首——
    // providerKeyRefs 池非空时只认 keys，不迁移的话原 key 静默退出轮转。key_ref 保持原值
    // 不清（provider list 等读路径按它展示；删除口径 providerAllKeyRefs 集合去重）。
    // 槽位预演同步 +1，密钥 id 保持连续（原 key_ref 占 k1 概念位）
    const migrateKeyRef = (p.keys?.length ?? 0) === 0 && typeof p.key_ref === 'string' && p.key_ref !== ''
    const taken = new Set([...(p.keys ?? []), p.key_ref])
    let slot = (p.keys?.length ?? 0) + (migrateKeyRef ? 1 : 0) + 1
    let slotRef = makeKeyRef(effBackend, `${id}-k${slot}`)
    while (taken.has(slotRef)) {
      slot++
      slotRef = makeKeyRef(effBackend, `${id}-k${slot}`)
    }
    const keyRef = await setSecret(`${id}-k${slot}`, key, backend, { source: 'cli', via: 'provider set-key' })
    let n = 0
    await mutateConfig((c) => {
      const cp = c.providers[id]
      const pool = (cp.keys ??= [])
      // 盘上实况复核（loadCfg 快照可能已被其他写者改掉）：仅当池真为空才迁移，绝不双迁
      if (pool.length === 0 && typeof cp.key_ref === 'string' && cp.key_ref) pool.unshift(cp.key_ref)
      pool.push(keyRef)
      n = pool.length
    })
    console.log(c.green(t('✓ key 已追加进 key 池（第 {n} 把，{b}）；网关热加载后自动轮转', '✓ Key appended to the pool ({n} keys total, {b}); the gateway rotates across them after hot-reload', { n, b: backendLabel(backend) })))
    return
  }
  const keyRef = await setSecret(id, key, backend, { source: 'cli', via: 'provider set-key' })
  await mutateConfig((c) => {
    c.providers[id].key_ref = keyRef
  })
  if ((p.keys?.length ?? 0) > 0) {
    // keys 池存在时转发以池为准（key_ref 只是缺省回落基准）：不提醒用户会以为「更新了 key 却没生效」
    console.log(c.yellow(t('⚠ 该服务配置了多 key 池（keys），转发以池为准，本次更新的 key_ref 不会参与轮转', '⚠ This provider has a multi-key pool (keys); forwarding uses the pool, so the key_ref just updated does not take part in rotation')))
    console.log(c.gray(t('提示: 用 --add 把新 key 追加进池，或在 config.toml [providers.{id}] 的 keys 数组里调整', 'Hint: append with --add, or edit the keys array under [providers.{id}] in config.toml', { id })))
  }
  console.log(c.green(t('✓ key 已更新（{b}）；网关热加载后立即生效', '✓ Key updated ({b}); the gateway hot-reloads it immediately', { b: backendLabel(backend) })))
}

// 模型目录

export async function cmdModelList(providerId?: string): Promise<void> {
  const cfg = await loadCfg()
  const ids = providerId ? [providerId] : Object.keys(cfg.providers)
  const rows: Record<string, string>[] = []
  for (const pid of ids) {
    const p = cfg.providers[pid]
    if (!p) {
      console.error(c.red(t('✗ provider「{pid}」不存在', '✗ provider "{pid}" does not exist', { pid })))
      process.exit(1)
    }
    const models = Object.entries(p.models ?? {})
    if (models.length === 0) {
      rows.push({ provider: pid, model: t('(空)', '(empty)'), ctx: '-', out: '-', caps: '-', source: '-' })
      continue
    }
    for (const [mid, meta] of models) {
      rows.push({
        provider: pid,
        model: mid,
        display: meta.display_name ?? '',
        ctx: meta.context_window ? String(meta.context_window) : c.gray('?'),
        out: meta.max_output ? String(meta.max_output) : c.gray('?'),
        caps: (meta.capabilities ?? []).join(','),
        source: meta.source,
      })
    }
  }
  printTable(rows, ['provider', 'model', 'display', 'ctx', 'out', 'caps', 'source'])
  console.log(c.gray(t('ctx=输入上下文 out=最大输出（tokens）；? 未知，可 modeldock model set 修改', 'ctx=input context, out=max output (tokens); ? = unknown, edit with modeldock model set')))
}

export async function cmdModelRefresh(providerId: string): Promise<void> {
  try {
    const cfg = await loadConfig()
    const before = Object.keys(cfg.providers[providerId]?.models ?? {}).length
    const { added, filled } = await refreshModelsInto(providerId)
    const cfgAfter = await loadConfig()
    const total = Object.keys(cfgAfter.providers[providerId]?.models ?? {}).length
    const filledNote = filled > 0 ? t('，补齐上下文/输出 {m} 个', ', filled in context/output for {m}', { m: filled }) : ''
    console.log(c.green(t('✓ 拉取完成：新增 {a} 个（{b} → {n}）{filled}', '✓ Fetch complete: {a} new ({b} → {n}){filled}', { a: added, b: before, n: total, filled: filledNote })))
  } catch (e) {
    exitWithError((e as Error).message, t('modeldock provider list 确认服务 id；或 modeldock model list {id}', 'Confirm the provider id with modeldock provider list, or run modeldock model list {id}', { id: providerId }))
  }
}

export async function cmdModelCatalogRefresh(): Promise<void> {
  if (process.env.MODELRDOCK_DISABLE_CATALOG_FETCH === '1') {
    exitWithError(
      t('模型目录拉取已被环境变量 MODELRDOCK_DISABLE_CATALOG_FETCH 停用', 'Catalog fetching is disabled by the MODELRDOCK_DISABLE_CATALOG_FETCH environment variable'),
      t('去掉该环境变量后重试', 'Remove that environment variable and retry')
    )
  }
  console.log(c.gray(t('正在拉取 models.dev 模型目录…', 'Fetching the models.dev catalog…')))
  const r = await refreshCatalog({ manual: true })
  if (!r.ok) {
    exitWithError(
      t('目录拉取失败：{msg}', 'Catalog fetch failed: {msg}', { msg: r.error ?? 'unknown' }),
      t('可设 MODELRDOCK_CATALOG_URL 换数据源；旧缓存仍生效，展示与补值不受影响', 'Set MODELRDOCK_CATALOG_URL to switch sources; the existing cache still serves display and auto-fill')
    )
  }
  console.log(c.green(t('✓ 目录已更新：{p} 个厂商 / {m} 个模型（缓存 {f}）', '✓ Catalog updated: {p} providers / {m} models (cache: {f})', { p: r.providers, m: r.models, f: displayPath(modelCatalogCachePath()) })))
}

export async function cmdModelSet(
  providerId: string,
  model: string,
  opts: { ctx?: number; maxOut?: number; display?: string; cap?: string }
): Promise<void> {
  // commander 的 Number 解析器对非法输入产出 NaN 且不报错，这里显式校验
  for (const [label, v] of [['--ctx', opts.ctx], ['--max-out', opts.maxOut]] as const) {
    if (v !== undefined && (!Number.isInteger(v) || v <= 0)) {
      exitWithError(t('{l} 必须是正整数（收到：{v}）', '{l} must be a positive integer (got: {v})', { l: label, v }), t('示例：modeldock model set {p} {m} --ctx 200000', 'Example: modeldock model set {p} {m} --ctx 200000', { p: providerId, m: model }))
    }
  }
  await mutateConfig((c) => {
    const p = c.providers[providerId]
    if (!p) throw new Error(t('provider「{id}」不存在', 'provider "{id}" does not exist', { id: providerId }))
    const models = (p.models ??= {})
    const meta = models[model] ?? { source: 'manual' as const }
    if (opts.ctx !== undefined) meta.context_window = opts.ctx
    if (opts.maxOut !== undefined) meta.max_output = opts.maxOut
    if (opts.display !== undefined) meta.display_name = opts.display
    if (opts.cap !== undefined) meta.capabilities = opts.cap.split(',').map((s) => s.trim()).filter(Boolean)
    meta.source = 'manual'
    models[model] = meta
  })
  console.log(c.green(t('✓ {p} / {m} 元数据已更新', '✓ {p} / {m} metadata updated', { p: providerId, m: model })))
}

// 模型级容灾（model_fallback）：同服务内 主模型 → 备用模型 的额度耗尽改发映射

/** 校验上下文构造：目录成员与价格闸门都取该服务实时状态（models 目录 + pricing.json 覆盖，
 *  models.dev 目录兜底）。挂在 mutateConfig 读改写内调用——校验对象是套用变更后的最终映射。 */
function modelFallbackCtx(
  providerId: string,
  models: Record<string, import('../config/types.js').ModelMeta> | undefined
): import('../ops/service.js').ModelFallbackCtx {
  return {
    models,
    // 闸门走精确链（lookupPriceExact）：跨档决策不吃家族匹配的估算价，查不到就报错让补 pricing.json
    lookupPrice: (m: string) => lookupPriceExact(providerId, m),
  }
}

/** 触发条件说明（成功确认与 --list 尾注共用一句口径，types.ts model_fallback 注释同源） */
function fallbackTriggerNote(): string {
  return t(
    '触发条件：仅当上游返回额度耗尽类错误（HTTP 402 或带额度特征的 429）且该服务的候选链走完后，才改发备用模型重试；未映射的模型永不触发',
    'Triggered only on quota-exhaustion errors (HTTP 402 or a quota-flavored 429) after the service failover chain is exhausted; unmapped models never trigger it'
  )
}

/** 用法提示：惰性函数每次现取（模块顶层禁直接求值 t()——语言解析晚于模块加载时会把语言固化，
 *  sync.ts untouchedLine 同款写法） */
function fallbackUsage(): string {
  return t(
    '用法：modeldock model fallback <providerId> <fromModel> <toModel>（配置，--force 确认放行价格闸）；--rm <fromModel>（删除）；--list（列出）',
    'Usage: modeldock model fallback <providerId> <fromModel> <toModel> (set; --force acknowledges the price gate); --rm <fromModel> (remove); --list (list)'
  )
}

export async function cmdModelFallback(
  providerId: string,
  fromModel: string | undefined,
  toModel: string | undefined,
  opts: { rm?: string; list?: boolean; force?: boolean }
): Promise<void> {
  const cfg = await loadCfg()
  if (!cfg.providers[providerId]) {
    exitWithError(
      t('provider「{id}」不存在', 'provider "{id}" does not exist', { id: providerId }),
      t('modeldock provider list 查看服务 id', 'Run modeldock provider list to check service ids')
    )
  }
  if (opts.list) {
    if (opts.rm !== undefined || fromModel !== undefined || toModel !== undefined) {
      exitWithError(t('参数冲突：--list 不能与其他参数同用', 'Conflicting arguments: --list cannot be combined with other arguments'), fallbackUsage())
    }
    const map = cfg.providers[providerId].model_fallback ?? {}
    const entries = Object.entries(map)
    if (entries.length === 0) {
      console.log(c.gray(t('该服务暂无模型容灾映射（未映射的模型永不触发）', 'No model failover mappings for this service (unmapped models never trigger)')))
      console.log(c.gray(t('配置一条：modeldock model fallback {p} <fromModel> <toModel>', 'To configure one: modeldock model fallback {p} <fromModel> <toModel>', { p: providerId })))
      return
    }
    for (const [from, to] of entries) console.log(`${c.bold(from)} → ${to}`)
    console.log(c.gray(fallbackTriggerNote()))
    return
  }
  if (opts.rm !== undefined) {
    if (fromModel !== undefined || toModel !== undefined) {
      exitWithError(t('参数冲突：--rm 只接受一个模型 ID', 'Conflicting arguments: --rm takes exactly one model ID'), fallbackUsage())
    }
    const from = opts.rm.trim()
    if (!from) exitWithError(t('要删除的模型 ID 不能为空', 'The model ID to remove cannot be empty'), fallbackUsage())
    let had = false
    let emptied = false
    // 删除不被价格闸拦（防呆不能挡清理动作）：剩余映射的价差只警告（含已 --force 存量的跨档映射），
    // 查环/形状等真错误仍照拦（手编坏映射在此暴露）
    const rmWarnings: string[] = []
    try {
      await mutateConfig((c) => {
        const p = c.providers[providerId]
        if (!p) throw new Error(t('provider「{id}」不存在', 'provider "{id}" does not exist', { id: providerId }))
        const next = { ...(p.model_fallback ?? {}) }
        had = from in next
        delete next[from]
        // 删空后整字段移除；剩余映射整体复检（查环/形状与配置口径一致，手编的坏映射也在此拦下）
        const resolved = resolveModelFallback(next, providerId, {
          ...modelFallbackCtx(providerId, p.models),
          ackPriceGap: true,
          warnings: rmWarnings,
        })
        if (resolved) p.model_fallback = resolved
        else delete p.model_fallback
        emptied = !resolved
      })
    } catch (e) {
      exitWithThrown(e)
    }
    for (const w of rmWarnings) console.log(c.yellow(t('警告（已放行）：{msg}', 'Warning (allowed): {msg}', { msg: w })))
    if (!had) {
      console.log(c.yellow(t('该服务本没有「{from}」的映射（无改动）', 'This service has no mapping for "{from}" (nothing changed)', { from })))
      return
    }
    if (emptied) console.log(c.green(t('✓ 已删除模型容灾映射：{from}（该服务的模型级容灾已关闭）', '✓ Removed model failover mapping: {from} (model-level failover is now off for this service)', { from })))
    else console.log(c.green(t('✓ 已删除模型容灾映射：{from}', '✓ Removed model failover mapping: {from}', { from })))
    return
  }
  if (!fromModel || !toModel) {
    exitWithError(t('缺少模型参数：配置一条映射需要 <fromModel> 和 <toModel>', 'Missing model arguments: setting a mapping needs both <fromModel> and <toModel>'), fallbackUsage())
  }
  const from = fromModel.trim()
  const to = toModel.trim()
  if (!from || !to) {
    exitWithError(t('模型 ID 不能为空', 'Model IDs cannot be empty'), fallbackUsage())
  }
  // --force 确认放行价格闸（跨档容灾/查不到价）：警告收集后随成功行黄字提示；未 --force 撞闸
  // 走 exitWithThrown（ConfigError hint 已注明「确要跨档请再次确认（CLI 加 --force）」）
  const setWarnings: string[] = []
  try {
    await mutateConfig((c) => {
      const p = c.providers[providerId]
      if (!p) throw new Error(t('provider「{id}」不存在', 'provider "{id}" does not exist', { id: providerId }))
      const next = { ...(p.model_fallback ?? {}), [from]: to }
      // 对套用变更后的最终映射整体跑校验（价格闸、自映射/环、目录成员），过闸才落盘
      const resolved = resolveModelFallback(next, providerId, {
        ...modelFallbackCtx(providerId, p.models),
        ackPriceGap: opts.force === true,
        warnings: setWarnings,
      })
      if (resolved) p.model_fallback = resolved
      else delete p.model_fallback
    })
  } catch (e) {
    exitWithThrown(e)
  }
  console.log(c.green(t('✓ 已配置模型容灾：{from} → {to}', '✓ Model failover configured: {from} → {to}', { from, to })))
  for (const w of setWarnings) console.log(c.yellow(t('警告（已 --force 放行）：{msg}', 'Warning (allowed via --force): {msg}', { msg: w })))
  console.log(c.gray(fallbackTriggerNote()))
}

// 服务探针（provider-probe-suite 任务 6）：provider test [providerId]

/** 探针 verdict 状态展示名（CLI 行与结论汇总共用） */
function verdictStateLabel(state: ProbeVerdictState): string {
  switch (state) {
    case 'healthy': return t('健康', 'healthy')
    case 'degraded': return t('降级', 'degraded')
    case 'quota': return t('额度耗尽', 'quota')
    case 'auth-dead': return t('鉴权失效', 'auth dead')
    case 'unreachable': return t('不可达', 'unreachable')
    case 'unverified': return t('未定论', 'unverified')
    case 'stale': return t('证据过期', 'stale')
  }
}

/** 判定明确为坏的终态（脚本退出码 1 的依据）；unverified/stale 只提示不定论 */
function verdictStateBad(state: ProbeVerdictState): boolean {
  return state === 'auth-dead' || state === 'unreachable' || state === 'quota' || state === 'degraded'
}

function probeSkipReasonLabel(reason: string): string {
  switch (reason) {
    case 'not-implemented': return t('未实现', 'not implemented')
    case 'cooldown': return t('探针冷却中（429 后 10 分钟负缓存）', 'probe cooldown (10-min negative cache after a 429)')
    case 'busy': return t('同服务探测进行中', 'a probe on this service is already running')
    case 'budget-exhausted': return t('月预算耗尽', 'monthly budget exhausted')
    case 'unconfirmed': return t('未确认', 'unconfirmed')
    case 'cancelled': return t('已取消', 'cancelled')
    case 'disabled': return t('探针已停用', 'probes disabled')
    case 'no-key': return t('无可用 key', 'no usable key')
    // ctx 三闸（model-meta-evolution 任务 2）：文案带修复指引，缺省回落裸串不可接受
    case 'evolve-disabled': return t('自进化未开启（config.toml [evolve] 段设 enabled = true 后重试）', 'self-evolution is off (set enabled = true under [evolve] in config.toml and retry)')
    case 'no-claim': return t('模型无声明上下文档位，无从验证', 'model has no declared context tier; nothing to verify')
    case 'ctx-clamp': return t('声明档位超出垫包硬钳（[evolve] ctx_probe_max_pad_tokens），已拒发', 'declared tier exceeds the pad clamp ([evolve] ctx_probe_max_pad_tokens); request not sent')
    case 'evolve-budget-exhausted': return t('ctx 独立月预算耗尽（调 [evolve] budget_tokens，与探针月预算 [probe] 独立）', 'ctx independent monthly budget exhausted (raise [evolve] budget_tokens; independent of the [probe] budget)')
    case 'run-limit': return t('该模型本月探针次数已达上限（[evolve] ctx_probe_max_runs_per_model）', 'model reached its monthly probe run limit ([evolve] ctx_probe_max_runs_per_model)')
    case 'pending-confirm': return t('确认模式：已生成待确认单，到控制台「元数据进化」面板批准后重试（30 分钟内有效；CLI 直跑的挂起单随进程退出失效，须经理网关）', 'confirm mode: a pending request was created; approve it in the console Meta Evolution panel and retry (valid for 30 minutes; pending requests from a direct CLI run die with the process — go through the gateway)')
    default: return reason
  }
}

/** 探针账本视图（--ledger）：月度总花费 + 按 probe_id 分解（与控制台账本页同一数据源） */
async function printProbeLedger(rt: ReturnType<typeof buildRuntime>, json: boolean): Promise<void> {
  const budget = await probeBudgetState(rt)
  const breakdown = probeMonthBreakdown(await readProbeLedger())
  if (json) {
    console.log(JSON.stringify({ ok: true, budget, breakdown }, null, 2))
    return
  }
  console.log(c.bold(t('探针账本（{month}）', 'Probe ledger ({month})', { month: breakdown.month })))
  console.log(
    t(
      '月度总花费：{t} tokens（预估 {e}）· 上游调用 {n} 次',
      'Monthly spend: {t} tokens (estimated {e}) · {n} upstream calls',
      { t: breakdown.total, e: breakdown.estimated_total, n: breakdown.requests }
    )
  )
  console.log(
    t('月预算：{b} · 已用 {s} · 剩余 {r}', 'Monthly budget: {b} · spent {s} · remaining {r}', {
      b: budget.budget,
      s: budget.spent,
      r: budget.remaining,
    })
  )
  if (breakdown.by_probe[CTX_PROBE_ID] != null) {
    // ctx 垫包不占上方 [probe] 月预算（互不挤占，probeBudgetState 读数已剔除 ctx）：单列一行
    // 防用户拿「月度总花费 > 月预算」误判烧穿
    console.log(
      c.gray(
        t(
          'ctx 垫包花费 {c} tokens 计 [evolve] 独立预算，不计入上方月预算',
          'ctx padding spend of {c} tokens is billed to the independent [evolve] budget, outside the monthly probe budget',
          { c: breakdown.by_probe[CTX_PROBE_ID] }
        )
      )
    )
  }
  const ids = Object.keys(breakdown.by_probe).sort()
  if (ids.length === 0) {
    console.log(c.gray(t('本月暂无探针调用', 'No probe calls this month')))
    return
  }
  const rows = ids.map((id) => {
    const def = getProbeDef(id)
    return {
      probe: def ? `${id} ${probeTitle(def)}` : id,
      tokens: String(breakdown.by_probe[id]),
      requests: String(breakdown.by_probe_requests[id] ?? 0),
    }
  })
  printTable(rows, ['probe', 'tokens', 'requests'])
  console.log(c.gray(t('探针花费记独立账本，不进请求日志与今日用量', 'Probe spend is kept in a separate ledger, outside the request log and daily usage')))
}

export async function cmdProviderTest(
  providerId: string | undefined,
  opts: { probe?: string; json?: boolean; yes?: boolean; ledger?: boolean }
): Promise<void> {
  const cfg = await loadConfig()
  // 服务缺省 = 当前默认路由指向的服务；无默认路由时要求显式指定
  const fallback = cfg.active_profile ? cfg.profiles[cfg.active_profile]?.provider : undefined
  const pid = providerId ?? fallback
  if (!pid || !cfg.providers[pid]) {
    exitWithError(
      t('provider「{id}」不存在', 'provider "{id}" does not exist', { id: providerId ?? t('（未指定）', '(not given)') }),
      t('modeldock provider list 查看服务 id；不带 id 运行时取默认路由的服务', 'Run modeldock provider list to check ids; without an id the default-route service is used')
    )
  }
  const rt = buildRuntime(cfg, 'cli-probe')
  if (opts.ledger) {
    await printProbeLedger(rt, opts.json === true)
    return
  }
  // [probe].enabled=false：探针整体停用，先给可操作报错再谈跑（与端点同口径）
  if (!probeConfigView(rt).enabled) {
    exitWithError(
      t('探针已被停用（[probe] enabled=false）', 'Probes are disabled ([probe] enabled=false)'),
      t('删除 config.toml [probe] 段的 enabled = false（或改为 true）后重试', 'Remove enabled = false from the [probe] section of config.toml (or set it to true) and retry')
    )
  }
  const activeIds = PROBE_REGISTRY.filter((d) => d.status === 'active').map((d) => d.id)
  const probeIds: string[] = []
  for (const raw of (opts.probe ?? 'p1').split(',')) {
    const id = raw.trim()
    if (!id) continue
    if (id === 'all') {
      for (const a of activeIds) if (!probeIds.includes(a)) probeIds.push(a)
      continue
    }
    if (!getProbeDef(id)) {
      exitWithError(
        t('未知探针「{id}」', 'Unknown probe "{id}"', { id }),
        t('可用探针：{list}（all = 全部）', 'Available probes: {list} (all = every one)', { list: activeIds.join(', ') })
      )
    }
    if (!probeIds.includes(id)) probeIds.push(id)
  }
  const plan = await buildProbePlan(rt, pid, probeIds)
  if (plan.keys.length === 0) {
    exitWithError(
      t('服务「{id}」没有可用 key，探针无法发请求', 'Service "{id}" has no usable key; probes cannot send requests', { id: pid }),
      t('modeldock provider set-key {id} 配置后重试', 'Configure one with modeldock provider set-key {id}', { id: pid })
    )
  }
  const budget = await probeBudgetState(rt)
  // 成本闸②（--yes 仅单探针单目标放行，卡面口径）：超出即逐次交互确认；--json 是机器形态，
  // 不弹交互，一律先回预估（needConfirm），确认由调用方带 --yes 复跑
  const autoConfirm = opts.yes === true && plan.planned === 1
  if (opts.json && !autoConfirm) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          needConfirm: true,
          reason: 'unconfirmed',
          provider: pid,
          probes: probeIds,
          targets: plan.planned,
          estimate: plan.estimate,
          per_probe_cost: plan.perProbeCost,
          budget: { month: budget.month, budget: budget.budget, spent: budget.spent, remaining: budget.remaining },
          verdicts: [],
          skipped: [],
        },
        null,
        2
      )
    )
    return
  }
  if (!opts.json) {
    console.log(c.bold(t('预估（S≤200 / M≤2000 / L≤10000 tokens/请求）', 'Estimate (S≤200 / M≤2000 / L≤10000 tokens per request)')))
    for (const id of probeIds) {
      const def = getProbeDef(id)
      if (!def) continue
      const n = plan.perProbeCost[id] ?? 0
      if (id === CTX_PROBE_ID) {
        // ctx 真实成本口径（≠ L 档 10k 名义值）：单请求 ≈首档×90%（可到十万量级），
        // 全档降档重试上限 = 阶梯合计；扣的是 [evolve] 独立预算，下方单列读数
        const ladder = ctxLadderTokens(ctxClaimTokens(rt, pid, plan.model))
        if (ladder.length > 0) {
          const m = plan.units.filter((u) => u.probeId === id).length
          const worst = ladder.reduce((a, x) => a + ctxPadTarget(x), 0)
          console.log(
            `  ${id} ${probeTitle(def)}：${t('垫包 ≈{p} tokens/请求（声明档位 {c} × 90%），全档降档重试上限 ≈{w} tokens × {m} 目标', 'padding ≈{p} tokens/request (declared tier {c} × 90%), full-ladder retry cap ≈{w} tokens × {m} target(s)', { p: ctxPadTarget(ladder[0]), c: ladder[0], w: worst, m })}`
          )
          continue
        }
      }
      console.log(
        `  ${id} ${probeTitle(def)}：${def.cost} × ${plan.units.filter((u) => u.probeId === id).length} ${t('目标', 'target(s)')} = ${n} tokens`
      )
    }
    console.log(
      t(
        '合计预估 {e} tokens · 月预算 {b}（本月已用 {s}，剩余 {r}）',
        'Total estimate {e} tokens · monthly budget {b} ({s} spent this month, {r} remaining)',
        { e: plan.estimate, b: budget.budget, s: budget.spent, r: budget.remaining }
      )
    )
    if (probeIds.includes(CTX_PROBE_ID)) {
      // ctx 扣 [evolve].budget_tokens 独立额度（互不挤占）：确认面前单列读数，防误以为上面
      // 的 [probe] 月预算兜底
      const eg = evolveGateView(rt)
      const usage = ctxMonthUsage(await readProbeLedger())
      console.log(
        t(
          'ctx 独立预算（[evolve].budget_tokens）：{b} · 本月已用 {s} · 剩余 {r}',
          'ctx independent budget ([evolve].budget_tokens): {b} · {s} spent this month · {r} remaining',
          { b: eg.budgetTokens, s: usage.spend, r: Math.max(0, eg.budgetTokens - usage.spend) }
        )
      )
    }
    if (opts.yes && !autoConfirm) {
      console.log(c.yellow(t('--yes 仅对单探针单目标生效：本次运行仍需逐次确认', '--yes only covers single-probe single-target runs; this run still asks for confirmation')))
    }
    if (!autoConfirm) {
      const okRun = await confirm({
        message: t('确认运行探针（将向上游发真实请求）？', 'Run the probes (real requests will be sent upstream)?'),
      })
      if (!okRun) {
        console.log(c.gray(t('已取消：未发出任何请求', 'Cancelled: no requests sent')))
        process.exit(1)
      }
      // 人工当场拍板 ctx 垫包花费（review 2026-11-30 P1）：同进程打放行标记——缺省 confirm 模式下
      // 闸只豁免 pending-confirm 档，无标记 CLI 确认后仍被拦（待确认单随 CLI 进程退出即失，死路）
      if (probeIds.includes(CTX_PROBE_ID) && plan.model) ctxMarkConfirmed(rt, pid, plan.model)
    }
  }
  const result = await runProbeSuite(rt, {
    probeIds,
    targets: plan.units.map((u) => u.target),
    transport: makeRelayProbeTransport(rt),
    runnerFor: getProbeRunner,
    confirmed: true,
    secrets: plan.secrets,
  })
  const badStates = result.verdicts.filter((v) => verdictStateBad(probeVerdictView(v).state))
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ok: result.ok,
          reason: result.reason,
          provider: pid,
          probes: probeIds,
          targets: plan.planned,
          dispatched: result.dispatched,
          upstreamRequests: result.upstreamRequests,
          tokens: result.tokens,
          estimate: plan.estimate,
          per_probe_cost: plan.perProbeCost,
          budget: { month: budget.month, budget: budget.budget, spent: budget.spent, remaining: budget.remaining },
          verdicts: result.verdicts.map(probeVerdictView),
          skipped: result.skipped,
        },
        null,
        2
      )
    )
  } else {
    for (const v of result.verdicts) {
      const view = probeVerdictView(v)
      const ev = view.evidence
      const mark = view.state === 'healthy' ? c.green('✓') : verdictStateBad(view.state) ? c.red('✗') : c.yellow('·')
      const detail = [
        ev.status != null ? `HTTP ${ev.status}` : '',
        ev.ms != null ? `${ev.ms}ms` : '',
        ev.err ?? '',
        view.advisory ? Object.entries(view.advisory).map(([k, val]) => `${k}=${JSON.stringify(val)}`).join(' ') : '',
      ]
        .filter(Boolean)
        .join(' · ')
      console.log(`${mark} ${view.provider} · ${view.model} · key ${view.key_fp} → ${verdictStateLabel(view.state)}${detail ? t('（', ' (') + detail + ')' : ''}`)
    }
    // 跳过原因折叠输出（--probe all 时未实现探针占多数，逐条刷屏没有信息量）
    const byReason = new Map<string, string[]>()
    for (const s of result.skipped) {
      const list = byReason.get(s.reason) ?? []
      const label = `${s.probeId} ${s.providerId}`
      if (!list.includes(label)) list.push(label)
      byReason.set(s.reason, list)
    }
    for (const [reason, labels] of byReason) {
      console.log(c.gray(t('· 跳过（{reason}）：{list}', '· skipped ({reason}): {list}', { reason: probeSkipReasonLabel(reason), list: labels.join(', ') })))
    }
    console.log(
      t(
        '上游请求 {n} 次 · 记账 {tok} tokens · 月预算剩余 {r}',
        '{n} upstream request(s) · {tok} tokens ledgered · monthly budget remaining {r}',
        { n: result.upstreamRequests, tok: result.tokens, r: (await probeBudgetState(rt)).remaining }
      )
    )
    if (probeIds.includes(CTX_PROBE_ID)) {
      // ctx 花的是 [evolve] 独立额度（上方「月预算剩余」是 [probe] 口径），单列读数防误读
      const eg = evolveGateView(rt)
      const usage = ctxMonthUsage(await readProbeLedger())
      console.log(
        c.gray(
          t(
            'ctx 独立预算剩余 {r}（[evolve].budget_tokens）',
            'ctx independent budget remaining {r} ([evolve].budget_tokens)',
            { r: Math.max(0, eg.budgetTokens - usage.spend) }
          )
        )
      )
    }
    if (badStates.length > 0) {
      console.error(
        c.red(t('✗ {n} 项结论异常（{states}）', '✗ {n} verdict(s) unhealthy ({states})', {
          n: badStates.length,
          states: [...new Set(badStates.map((v) => probeVerdictView(v).state))].join(', '),
        }))
      )
    }
  }
  // 退出码：闸门拦截/取消 = 1；运行完成但存在明确坏结论（auth-dead/quota/unreachable/degraded）= 1，
  // 供脚本感知；healthy/unverified/stale = 0
  if (!result.ok || badStates.length > 0) process.exit(1)
}
