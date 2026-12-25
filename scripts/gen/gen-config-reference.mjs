#!/usr/bin/env node
// 生成 docs/reference/config-reference.md 与 docs/en/reference/config-reference.md：config.toml 全部可配键的权威参考（双语）。
// 键清单与类型从 src/config/types.ts 解析（唯一事实来源）；每键的语义/默认值/示例在本脚本 METAS 维护。
// 对拍纪律（同 gen-catalog-snapshot）：解析出的键与 METAS 必须一一对应，缺一条/多一条都拒绝生成——
// types.ts 新增键而没补说明时这里 loud fail，文档永不静默漂移。
// 用法：node scripts/gen/gen-config-reference.mjs            # 重新生成两份文档
//       node scripts/gen/gen-config-reference.mjs --check    # 只比对不落盘，漂移退出码 1（freshness 测试同源）
// 注意：typescript@7（tsgo）npm 包只有原生启动器、无 JS 编译器 API，故这里手写行解析
// （types.ts 为受控格式：interface 成员单行、JSDoc 规整）；解析失配会在对拍处暴露。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))))
const TYPES_SRC = path.join(root, 'src', 'config', 'types.ts')
const I18N_SRC = path.join(root, 'src', 'util', 'i18n.ts')
const OUTS = {
  zh: path.join(root, 'docs', 'reference', 'config-reference.md'),
  en: path.join(root, 'docs', 'en', 'reference', 'config-reference.md'),
}

// ---------------------------------------------------------------- 解析 types.ts

const readSrc = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n')

/** 字面量联合类型别名（types.ts 的 export type X = 'a' | 'b' + i18n.ts 的 Lang） */
function parseAliases() {
  const types = readSrc(TYPES_SRC)
  const aliases = {}
  for (const m of types.matchAll(/^export type (\w+) = (.+?);?\s*$/gm)) aliases[m[1]] = m[2].trim()
  const i18n = readSrc(I18N_SRC)
  const lm = i18n.match(/^export type Lang = (.+?);?\s*$/m)
  if (!lm) throw new Error('无法从 src/util/i18n.ts 解析 Lang 类型（文档生成阻断）')
  aliases.Lang = lm[1].trim()
  return aliases
}

const cleanComment = (lines) =>
  lines
    .map((l) => l.replace(/^\s*\/\*\*/, '').replace(/\*\/\s*$/, '').replace(/^\s*\*\s?/, '').trim())
    .filter(Boolean)
    .join(' ')

/** 解析全部 export interface：{ name, members: [{ name, opt, rawType, comment }] }（成员单行类型） */
function parseInterfaces(text) {
  const interfaces = {}
  let cur = null
  let comment = []
  let inComment = false
  for (const line of text.split('\n')) {
    const t = line.trim()
    const head = t.match(/^export interface (\w+) \{$/)
    if (head) {
      cur = { name: head[1], members: [] }
      comment = []
      inComment = false
      continue
    }
    if (!cur) continue
    if (t === '}') {
      interfaces[cur.name] = cur
      cur = null
      comment = []
      continue
    }
    if (inComment) {
      comment.push(line)
      if (t.endsWith('*/')) inComment = false
      continue
    }
    if (t.startsWith('/**')) {
      comment.push(line)
      if (!t.endsWith('*/')) inComment = true
      continue
    }
    if (t.startsWith('//') || t === '' || t.startsWith('export const') || t.startsWith('export function')) continue
    const mem = t.match(/^(\w+)(\?)?: (.+?)[,;]?$/)
    if (mem) {
      cur.members.push({ name: mem[1], opt: mem[2] === '?', rawType: mem[3].trim(), comment: cleanComment(comment) })
      comment = []
    }
  }
  return interfaces
}

/** 内联对象类型 `{ a?: X; b?: Y }` 拆成员（本文件内联类型无嵌套花括号） */
function splitInlineObject(raw) {
  const inner = raw.startsWith('{') && raw.endsWith('}') ? raw.slice(1, -1) : raw
  return inner
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const m = s.match(/^(\w+)(\?)?: (.+?)$/)
      if (!m) throw new Error(`无法解析内联类型成员：「${s}」（文档生成阻断）`)
      return { name: m[1], opt: m[2] === '?', rawType: m[3].trim(), comment: '' }
    })
}

// ---------------------------------------------------------------- 键树展开

/** map/array 键的占位 token（与 usage.md §7 示例的叫法一致） */
const TOKENS = { providers: '<id>', profiles: '<profile>', harness: '<client>', adapter_packs: '<pack>', models: '<model>' }

function classify(rawType, interfaces) {
  let m
  if ((m = rawType.match(/^Record<string,\s*(\w+)>$/)) && interfaces[m[1]]) return { kind: 'map', iface: m[1] }
  if ((m = rawType.match(/^(\w+)\[\]$/)) && interfaces[m[1]]) return { kind: 'array', iface: m[1] }
  if (interfaces[rawType]) return { kind: 'object', iface: rawType }
  if (rawType.startsWith('{') && rawType.endsWith('}')) return { kind: 'inline' }
  return { kind: 'leaf' }
}

function renderType(rawType, aliases) {
  return rawType.replace(/\b[A-Za-z_]\w*\b/g, (tok) => {
    const a = aliases[tok]
    return a && /^['"]/.test(a) ? a : tok
  })
}

function expand(members, prefix, interfaces, aliases, out) {
  for (const mem of members) {
    const p = prefix ? `${prefix}.${mem.name}` : mem.name
    const c = classify(mem.rawType, interfaces)
    if (c.kind === 'map') {
      const tok = TOKENS[mem.name] ?? '<id>'
      expand(interfaces[c.iface].members, `${p}.${tok}`, interfaces, aliases, out)
    } else if (c.kind === 'object') {
      expand(interfaces[c.iface].members, p, interfaces, aliases, out)
    } else if (c.kind === 'array') {
      expand(interfaces[c.iface].members, `${p}[]`, interfaces, aliases, out)
    } else if (c.kind === 'inline') {
      expand(splitInlineObject(mem.rawType), p, interfaces, aliases, out)
    } else {
      out.push({ path: p, required: !mem.opt, type: renderType(mem.rawType, aliases) })
    }
  }
}

/** 全量叶子键清单（含类型；对拍的事实来源） */
export function parseInventory() {
  const aliases = parseAliases()
  const interfaces = parseInterfaces(readSrc(TYPES_SRC))
  const configIface = interfaces.Config
  if (!configIface) throw new Error('src/config/types.ts 缺少 Config 接口（文档生成阻断）')
  const leaves = []
  expand(configIface.members, '', interfaces, aliases, leaves)
  const paths = leaves.map((l) => l.path)
  if (new Set(paths).size !== paths.length) throw new Error('解析出的键路径有重复：' + paths.join(', '))
  return { leaves, paths }
}

// ---------------------------------------------------------------- 每键元数据（语义/默认/示例——手工维护区）

// def: 默认值展示（双语同值写字符串；措辞不同用 [zh, en]）
// toml: 示例取值——纯值则渲染成 `键 = 值`；含 `=` 视为整行（点号路径如 endpoints.openai）原样使用
// managed: 程序维护（表格说明前置标记；示例中注释掉，noCommentExample = true 例外）
// typeOverride: 表格类型列覆盖
const M = (zh, en, def, toml, extra = {}) => ({ zh, en, def, toml, ...extra })

export const METAS = {
  // ---- 全局
  version: M('配置格式版本号，随程序升级自动迁移，请勿手改。', 'Config format version, migrated automatically as the program upgrades. Do not edit.', ['`1`（勿改）', '`1` (do not change)'], '1', { managed: true, noCommentExample: true }),
  language: M('界面语言：`zh` 中文、`en` 英文，作用于命令行输出、报错与网关日志消息。命令行 `--lang` 与环境变量 `MODELRDOCK_LANG` 可临时覆盖。', 'Interface language: `zh` Chinese, `en` English — applies to CLI output, errors and gateway log messages. The `--lang` flag and the `MODELRDOCK_LANG` env var override it temporarily.', ['`zh`', '`zh`'], '"zh"'),
  active_profile: M('当前生效的路由方案（`[profiles.*]` 里的一个 id），决定「跟随默认路由」的客户端实际走哪个服务。', 'The active profile (an id under `[profiles.*]`) — which service "follow default route" clients actually use.', ['无（未选定）', 'none (unset)'], '"ark-coding"'),

  // ---- providers.<id>
  'providers.<id>.name': M('服务显示名，缺省用 id；控制台与列表里展示。', 'Provider display name; defaults to the id.', ['同 id', 'same as id'], '"ACME"'),
  'providers.<id>.base_url': M('上游 API 基地址。', 'Upstream API base URL.', ['—', '—'], '"https://api.acme.com/v1"'),
  'providers.<id>.protocol': M('上游接口协议：`anthropic`（Anthropic 兼容）、`openai`（OpenAI 兼容对话接口）、`responses`（OpenAI Responses）。', 'Upstream protocol: `anthropic` (Anthropic-compatible), `openai` (OpenAI-compatible chat), `responses` (OpenAI Responses).', ['—', '—'], '"anthropic"'),
  'providers.<id>.auth_style': M('鉴权头风格：`bearer`（`Authorization: Bearer …`）或 `x-api-key`（`x-api-key: …`）。', 'Auth header style: `bearer` (`Authorization: Bearer …`) or `x-api-key` (`x-api-key: …`).', ['—', '—'], '"bearer"'),
  'providers.<id>.key_ref': M('上游 API Key 的引用：`file:<id>`（本地密钥文件）、`keychain:<id>`（系统钥匙环）、`env:<VAR>`（环境变量）；也可直接写明文，但强烈不建议。', 'Reference to the upstream API key: `file:<id>` (local secret file), `keychain:<id>` (OS keychain), `env:<VAR>` (environment variable); plaintext works but is strongly discouraged.', ['—', '—'], '"file:acme"'),
  'providers.<id>.keys': M('多 Key 池（可选）：元素格式与 `key_ref` 相同。网关在池内各 key 间自动轮转（多个客户端不再挤同一把 key 撞限流），上游 401/403 时自动把失效 key 冷却 15 分钟并轮转到其余 key，全部失效时切备用服务。配置后以池为准（`key_ref` 仅作缺省回落基准）；追加新 key 用 `modeldock provider set-key <服务id> --add`。', 'Optional multi-key pool; entries use the same format as `key_ref`. The gateway rotates across pool keys automatically (concurrent clients no longer pile onto one key and trip rate limits), cools a key down for 15 minutes on upstream 401/403 and rotates to the rest, and moves on to fallback services once every key is rejected. When set, the pool takes precedence (`key_ref` only serves as the fallback); append a new key with `modeldock provider set-key <providerId> --add`.', ['无（回落 `[key_ref]`）', 'none (falls back to `[key_ref]`)'], '["file:acme-2", "file:acme-3"]'),
  'providers.<id>.proxy': M('出站代理：`direct` 直连；`env` 跟随系统环境变量代理；或写 `http://host:port` 指定代理。', 'Outbound proxy: `direct` (no proxy), `env` (follow proxy environment variables), or an explicit `http://host:port`.', ['`direct`', '`direct`'], '"direct"'),
  'providers.<id>.enabled': M('设 `false` 手动下线该服务：不再探测，也不参与自动路由与故障切换。', 'Set `false` to take the service offline manually: no probing, excluded from auto routing and failover.', ['`true`', '`true`'], 'true'),
  'providers.<id>.priority': M('自动路由候选排序权重，数值大者优先；仅在「程序自动选主」开启时生效。', 'Sorting weight for auto-routing candidates; higher wins. Only effective when "program picks the primary" is on.', ['`0`', '`0`'], '10'),
  'providers.<id>.endpoints': M('按协议覆盖基地址：同一服务商同时提供 anthropic / openai / responses 多协议端点、供不同客户端直连时使用；未写的协议回落 `base_url`。', 'Per-protocol base URL overrides: for vendors serving anthropic / openai / responses at different addresses; protocols without an entry fall back to `base_url`.', ['无', 'none'], 'endpoints.openai = "https://api.acme.com/openai"', { typeOverride: '{ anthropic?, openai?, responses? }' }),
  'providers.<id>.max_concurrency': M('该服务的并发请求数上限（网关侧排队）：多 agent worker 并发打上游容易触发上游限流（429）时，设为上游可承受的并发数，超额请求在网关内排队等待而不是压垮上游；排队时长见 `gateway.queue_wait_ms`。', 'Concurrency cap for this service (queued at the gateway): when parallel agent workers trigger upstream 429 rate limits, set it to what the upstream tolerates — excess requests queue at the gateway instead of hammering the upstream; see `gateway.queue_wait_ms` for the queue wait.', ['`0`（不限）', '`0` (unlimited)'], '2'),
  'providers.<id>.model_fallback': M('模型级容灾映射（同服务商内）：上游模型 ID → 备用模型 ID。仅额度耗尽类错误（HTTP 402 或 429 且错误体带额度特征）且该服务的备用服务链全部走完后触发，改发同服务的备用模型重试；未映射的模型永不触发（审查/规划等质量敏感角色的模型保护由此成立）。写入口（CLI/控制台）检查价格闸：两模型 input/output 单价差超 5% 或查不到单价时弹警告，确认后可放行（CLI 加 `--force`），不确认不落盘；config.toml 手编只做形状校验。', 'Model-level failover map (within the same provider): upstream model ID → backup model ID. Triggered only by quota-exhaustion errors (HTTP 402, or 429 with a quota-flavored body) after the provider fallback chain is exhausted, retrying on the backup model of the same service; unmapped models never trigger (quality-sensitive roles like reviewers stay protected by not being mapped). Write paths (CLI/console) run a price gate: when input/output unit prices differ by more than 5% or no price is found, a warning is shown — you can still save after confirming (CLI: add `--force`); without confirmation nothing is written. Hand-edited config.toml only gets a shape check.', ['无（不启用模型级容灾）', 'none (model-level failover disabled)'], '{ "glm-5.3-flash" = "glm-5.2" }'),
  'providers.<id>.probe_model': M('探针代表模型：探针套件与被动聚合用哪个模型代表本服务发请求（健康结论按 服务×key×模型 三元组记录）。贵模型当代表探针不划算时可指定为便宜模型；须填本服务模型表内的模型 ID，填了不在表内的值按「服务默认模型」回落。解析顺序：probe_model 指定 > 服务默认模型（引用本服务的 profile 的 default_model）> 模型表第一个。', 'Probe representative model: which model probes and passive aggregation use to represent this service (health verdicts are recorded per service×key×model triple). When the current model is expensive to probe, point this at a cheaper one; the value must be a model ID from this service\'s model list — values outside the list fall back to the service default model. Resolution order: explicit probe_model > service default model (the default_model of the profile referencing this provider) > first model in the list.', ['未设 = 跟随服务默认模型', 'unset = follow the service default model'], '"glm-5.3-flash"'),

  // ---- providers.<id>.models.<model>
  'providers.<id>.models.<model>.display_name': M('模型显示名，缺省用模型 id。', 'Model display name; defaults to the model id.', ['同模型 id', 'same as model id'], '"Fast Model"'),
  'providers.<id>.models.<model>.context_window': M('输入上下文窗口（tokens），控制台展示用。', 'Input context window in tokens, shown in the console.', ['无', 'none'], '131072'),
  'providers.<id>.models.<model>.max_output': M('最大输出（tokens）。', 'Maximum output in tokens.', ['无', 'none'], '8192'),
  'providers.<id>.models.<model>.capabilities': M('模型能力标签，控制台展示用（如 `tools`、`reasoning`）。', 'Capability tags for display (e.g. `tools`, `reasoning`).', ['无', 'none'], '["tools", "reasoning"]'),
  'providers.<id>.models.<model>.source': M('模型来源标记：`preset` 内置预设、`fetched` 从上游目录拉取、`manual` 手动添加（由程序维护）。', 'Where the model entry came from: `preset` (built-in preset), `fetched` (pulled from the upstream catalog), `manual` (added by hand; maintained by the program).', ['—', '—'], '"preset"'),

  // ---- profiles.<profile>
  'profiles.<profile>.name': M('路由方案显示名，缺省用 id。', 'Profile display name; defaults to the id.', ['同 id', 'same as id'], '"Coding"'),
  'profiles.<profile>.provider': M('该路由指向的服务 id（`[providers.*]` 里的一个）。', 'The provider id (under `[providers.*]`) this profile routes to.', ['—', '—'], '"acme"'),
  'profiles.<profile>.default_model': M('请求模型名未命中别名重写时使用的上游模型；不写则用上游自己的默认。', 'Upstream model used when the requested model name matches no alias; if unset, the upstream default applies.', ['无（用上游默认）', 'none (upstream default)'], '"fast-model"'),
  'profiles.<profile>.aliases': M('请求模型名 → 上游模型名的映射，支持 `*` 通配（如 `"claude-sonnet-*"`）；命中后按映射改写。', 'Mapping from requested model names to upstream model names; `*` wildcards supported (e.g. `"claude-sonnet-*"`).', ['无（不改写模型名）', 'none (no rewriting)'], '{ "claude-sonnet-*" = "fast-model" }'),
  'profiles.<profile>.fallback': M('手动备用链：主服务不可达时依次尝试。条目为 `"<服务id>"`（透传原模型名）或 `"<服务id>:<模型id>"`（改写为该模型）。', 'Manual failover chain, tried in order when the primary is unreachable. Entries: `"<providerId>"` (pass the model through) or `"<providerId>:<modelId>"` (rewrite the model).', ['无（不启用手动备用链）', 'none (no manual chain)'], '["backup", "backup:slow-model"]'),
  'profiles.<profile>.tier': M('任务等级标签（自由短标签，如 `heavy` / `light`）：故障切换隔离依据——自动备用链与避开补链只在「被同 tier 路由引用的服务」内倒换，防止重活静默落到便宜服务（反之亦然）。未设 = 不隔离；手动备用链与「下一个切换」人工钉定不受限。', 'Task tier tag (free-form short label, e.g. `heavy` / `light`): basis for failover isolation — the auto fallback chain and avoid-window extras only rotate among services referenced by profiles of the same tier, so heavy tasks never silently land on cheap providers (or vice versa). Unset = no isolation; the manual chain and the manual "next" pin are not restricted.', ['未设（不隔离）', 'unset (no isolation)'], '"heavy"'),

  // ---- harness.<client>
  'harness.<client>.mode': M('接入模式：`gateway` 流量走本地网关；`file` 接管配置文件但客户端自管路由；`direct` 独立直连上游（不经网关）。', 'Attach mode: `gateway` traffic goes through the local gateway; `file` the config file is managed but the client routes itself; `direct` connects straight to the upstream (no gateway).', ['—', '—'], '"gateway"'),
  'harness.<client>.route': M('路由指向：`default` 跟随 active_profile；写具体 profile id 则钉死到它；`direct` 模式下为直连目标 profile。', 'Route: `default` follows the active profile; a concrete profile id pins the client to it; in `direct` mode, the direct target profile.', ['`default`（跟随当前路由方案）', '`default` (follows the active profile)'], '"default"'),
  'harness.<client>.direct_base': M('`direct` 模式实际写入客户端的直连地址（接入时写入）。', 'The direct URL actually written into the client in `direct` mode (written at attach).', ['接入时写入', 'written at attach'], '"https://api.acme.com/v1"', { managed: true }),
  'harness.<client>.token': M('该客户端访问网关用的令牌（接入时写入或指定）。', 'The token this client uses to reach the gateway (written at attach, or chosen by you).', ['接入时写入', 'written at attach'], '"mdk_..."'),
  'harness.<client>.attached_at': M('最近接入时间。', 'When the client was last attached.', ['接入时写入', 'written at attach'], '"2026-01-01T00:00:00.000Z"', { managed: true }),
  'harness.<client>.files': M('已接管的客户端配置文件列表（断开时据此还原）。', 'Client config files under management (restored on detach).', ['接入时写入', 'written at attach'], '["~/.claude/settings.json"]', { managed: true }),
  'harness.<client>.client_profiles': M('接入时选定的客户端自身配置档（如 dsh 的 desktop / web）；模式切换时按此范围重写。', "Client's own profiles selected at attach (e.g. dsh's desktop / web); mode switches rewrite within this scope.", ['接入时写入', 'written at attach'], '["desktop"]', { managed: true }),
  'harness.<client>.gateway_base': M('接入时写入的网关地址；断开时据此精确还原，不误删你自己的其他本地代理配置。', 'The gateway URL written at attach; detach matches on it precisely so your other local proxy settings are not touched.', ['接入时写入', 'written at attach'], '"http://127.0.0.1:8687"', { managed: true }),
  'harness.<client>.limits.rpm': M('数据面限流：该客户端每分钟最大请求数，超过返回 429（防失控客户端打爆上游；计数在网关内存，重启清零）。', 'Data-plane rate limit: max requests per minute for this client; excess requests get 429 (protects upstreams from a runaway client; counted in gateway memory, reset on restart).', ['不限', 'unlimited'], '60'),
  'harness.<client>.limits.daily_tokens': M('日花费上限：该客户端当日 token 用量（输入含缓存 + 输出）达到即返回 429，次日自动重置。', 'Daily spend cap: once this client\'s token usage for the day (input incl. cache + output) reaches it, requests get 429 until the next day.', ['不限', 'unlimited'], '5000000'),

  // ---- adapter_packs.<pack>
  'adapter_packs.<pack>.format': M('客户端配置文件格式：`json` / `toml` / `yaml`。', 'Client config file format: `json` / `toml` / `yaml`.', ['—', '—'], '"json"'),
  'adapter_packs.<pack>.config_file': M('客户端配置文件路径（支持 `~`）。', 'Path of the client config file (`~` supported).', ['—', '—'], '"~/.config/opencode/opencode.json"'),
  'adapter_packs.<pack>.detect.file_exists': M('探测条件（可选）：该文件存在才视为客户端已安装。', 'Detection (optional): the client counts as installed only if this file exists.', ['无', 'none'], 'true'),
  'adapter_packs.<pack>.detect.key_path': M('探测条件（可选）：客户端配置里该 JSONPath 能取到值才视为已接入。', 'Detection (optional): the client counts as attached only if this JSONPath resolves in its config.', ['无', 'none'], '"$.modeldock"'),
  'adapter_packs.<pack>.upsert': M('写入条目：配置路径表达式 → 值模板。模板变量 `{token}` `{port}` `{base_url}` `{base_url_openai}`。', 'Entries to write: config path expression → value template. Template variables: `{token}` `{port}` `{base_url}` `{base_url_openai}`.', ['—', '—'], '{ "$.provider.modeldock.baseURL" = "{base_url}", "$.provider.modeldock.apiKey" = "{token}" }'),

  // ---- gateway
  'gateway.port': M('网关监听端口，仅监听本机（127.0.0.1）；被占用自动 +1，并以实际端口写入客户端。', 'Gateway listen port, localhost only (127.0.0.1); if taken, auto-increments and clients get the actual port.', ['`8687`', '`8687`'], '8687'),
  'gateway.idle_timeout_ms': M('上游数据之间的最长等待间隔（毫秒）：流式回答超过该间隔没有新数据则中断。想容忍更久的停顿（长思考、慢上游）就调大。', 'Max gap between upstream data (ms): a streaming answer that stalls longer than this is cut off. Raise it to tolerate long pauses (long thinking, slow upstreams).', ['`600000`（10 分钟）', '`600000` (10 minutes)'], '600000'),
  'gateway.retries': M('上游连接失败时的重试次数（仅连接类错误重试，已发出的请求不重复）。', 'Retries when connecting to the upstream fails (connection errors only; an already-sent request is not re-sent).', ['`1`', '`1`'], '1'),
  'gateway.headers_timeout_ms': M('等待上游响应头的时限（毫秒）：非流式长推理可能超过 60 秒才回头，报超时时调大。', 'How long to wait for upstream response headers (ms). Non-streaming long generations can exceed 60s — raise this if you hit header timeouts.', ['`60000`', '`60000`'], '60000'),
  'gateway.max_body_mb': M('网关缓冲请求体的上限（MB）：模型别名改写需要完整读入请求体，超限返回 413；要发大 PDF / 多附件时上调。', 'Request body buffering limit (MB): model alias rewriting needs the full body, oversize gets 413. Raise it for large PDFs / many attachments.', ['`16`', '`16`'], '16'),
  'gateway.log_retention_days': M('请求日志按天文件保留的天数：更早的日志文件在网关启动时与每日定时自动删除；`0` = 永不清理。', 'How many days of daily request-log files to keep: older files are deleted at gateway startup and by a daily sweep; `0` = keep everything.', ['`30`', '`30`'], '30'),
  'gateway.debug': M('debug 日志开关：开启后向 `logs/debug-<日期>.jsonl` 记录管理面访问与子进程调用等诊断明细（默认关）。与 `MODELRDOCK_DEBUG=1` 环境变量、`gateway start --debug` 旗标任一为真即生效；本键随热加载即时生效，排障时临时开启、定位后关闭。', 'Debug logging switch: when on, admin-API access and child-process details are written to `logs/debug-<date>.jsonl` (off by default). Takes effect if any of this key, the `MODELRDOCK_DEBUG=1` env var, or the `gateway start --debug` flag is set; this key hot-applies — flip it while troubleshooting, flip it back when done.', ['`false`（关）', '`false` (off)'], 'true'),
  'gateway.auto_failover': M('「程序自动选主」开关：开启后按时段 / 优先级 / 实测耗时自动挑选主服务；关闭（默认）= 主服务由人工钉定或默认路由决定。主服务不可达时切备用始终可用，不受此开关影响。', 'Whether the program picks the primary automatically (time windows / priority / measured latency). Off (default) = the primary is whatever you pinned or the default route. Failing over when the primary is down always stays available regardless of this switch.', ['`false`（关）', '`false` (off)'], 'false'),
  'gateway.auto_route_provider': M('人工钉定的主服务 id：设置后路由优先走它（优先于程序自动与定时时段）；留空 = 程序按时段 / 默认路由选主。与控制台「当前」下拉同款。', 'Manually pinned primary provider id: routing prefers it (over program automation and time windows); empty = the program picks by window / default route. Same as the "Current" dropdown in the console.', ['空（自动）', 'empty (automatic)'], '"acme"'),
  'gateway.failover_status_codes': M('响应已开始送达后，仍允许切换备用服务的上游状态码白名单（如 `[429, 503]`）；缺省空 = 已送达的响应原样返回、不切换。例外：上游 404 且错误体明确点名请求模型不被支持（如 `UnsupportedModel`）时，备用链中段自动切下一可用服务，无需列入白名单。', 'Upstream status codes that still allow switching to a backup after the response has started (e.g. `[429, 503]`); empty by default = a delivered response is passed through as-is, no switch. Exception: when an upstream replies 404 and the body explicitly names the requested model as unsupported (e.g. `UnsupportedModel`), the gateway switches to the next alive candidate mid-chain without the code being whitelisted.', ['`[]`（不切换）', '`[]` (no switch)'], '[429, 503]'),
  'gateway.failover_on_reset': M('连接被对端重置（ECONNRESET/EPIPE）时是否切换备用服务（默认 `true` = 保持切换）。这类错误可能在请求体已完整送达之后才发生——上游可能已处理甚至已计费，切换 = 可能重复计费；但 reset 绝大多数发生在连接/请求早期，双计只是尾部风险。`false` = 严格不重放（计费敏感场景）：reset 类错误不再切备用、也不原地重发，直接按连接失败落错，请求日志留痕「连接重置(可能已送达)」可审计。其它传输错误（连接被拒 / 域名解析失败 / 连接超时等，确未送达）不受本开关影响、照常切换。', 'Whether to fail over when the connection is reset by the peer (ECONNRESET/EPIPE; default `true` = keep switching). Such errors can happen after the request body was fully delivered — the upstream may have processed and even billed the request, so switching may double-bill; in practice resets almost always happen early (connect / request start), making double-billing a tail risk. `false` = strict no-replay (for billing-sensitive setups): reset errors no longer switch candidates nor retry in place — the request fails as a connection error, with a "connection reset (possibly delivered)" note in the request log for auditability. Other transport errors (connection refused / DNS failure / connect timeout etc., never delivered) keep switching regardless of this switch.', ['`true`（保持切换）', '`true` (keep switching)'], 'true'),
  'gateway.queue_wait_ms': M('服务并发满载（`max_concurrency`）时的排队等待上限（ms）：等不到空位就跳下一候选 / 回 429。', 'Queue wait cap (ms) when a service is at its `max_concurrency` limit: no free slot in time means the next candidate is tried / a 429 is returned.', ['`2000`', '`2000`'], '5000'),
  'gateway.rate_limit_retries': M('上游 429 限流的原地重试预算（整条备用链共享，不按服务重置）：带 `Retry-After` 头按其等待（≤5 秒才等），无头按 1s / 2s 指数退避，同服务重试后再考虑切换备用；额度耗尽（额度 / 配额 / 余额 / 欠费特征）不重试——重试只会放大账单。瞬时限流就地吸收，运行中任务不再被一次 429 打断。取值钳到 0–10（上界防大值配长时间的 Retry-After 把并发槽占满）。', 'In-place retry budget for upstream 429 rate limits (shared across the whole fallback chain, not reset per provider): with a `Retry-After` header the gateway waits as told (≤5s only), without one it backs off 1s / 2s exponentially and retries the same provider before considering a switch; quota-exhausted bodies (额度 / 配额 / 余额 / 欠费 markers) are never retried — retrying only amplifies the bill. Transient rate limits are absorbed in place, so a running task no longer dies from a single 429. Clamped to 0–10 (the cap prevents a large value plus long Retry-After waits from pinning concurrency slots for a long time).', ['`2`', '`2`'], '3'),
  'gateway.route_next': M('人工钉定的「下一个切换」：主服务不可达时优先切到它（排到备用链首位）；留空按优先级 / 实测耗时自动排序。', 'Manually pinned "next in line": when the primary is down, this one is tried first (ahead of the backup chain); empty = ordered automatically by priority / measured latency.', ['空（自动排序）', 'empty (automatic order)'], '"backup"'),
  'gateway.auto_fallback': M('「自动备用链」开关：手动备用链之外，自动把其他已启用服务补进切换候选（按定时窗口 / 优先级 / 实测耗时排序，模型名透传）；仅显式 `false` 关闭。', 'Automatic backup chain: beyond your manual chain, other enabled services are added as failover candidates automatically (ordered by window / priority / measured latency, models passed through); only an explicit `false` turns it off.', ['`true`（开）', '`true` (on)'], 'true'),

  // ---- gateway.schedule
  'gateway.schedule.enabled': M('定时切换总开关：配了时段缺省即生效；设 `false` 临时停用全部时段（配置保留）。', 'Master switch for scheduled switching: effective by default once windows exist; `false` pauses all windows (config kept).', ['`true`（配了时段即生效）', '`true` (active once windows exist)'], 'true'),
  'gateway.schedule.windows[].start': M('窗口开始，本地时间 `HH:mm`（含）。', 'Window start, local time `HH:mm` (inclusive).', ['—', '—'], '"09:00"'),
  'gateway.schedule.windows[].end': M('窗口结束，本地时间 `HH:mm`（不含）；小于 start 表示跨午夜，后半夜归属窗口起始日。', "Window end, local time `HH:mm` (exclusive); less than start means overnight — the small hours belong to the window's start day.", ['—', '—'], '"18:00"'),
  'gateway.schedule.windows[].target': M('窗口目标：`"<服务id>"`（透传模型）或 `"<服务id>:<模型id>"`（改写为该模型）。', 'Window target: `"<providerId>"` (pass the model through) or `"<providerId>:<modelId>"` (rewrite to that model).', ['—', '—'], '"acme"'),
  'gateway.schedule.windows[].days': M('生效星期（1=周一 … 7=周日）；缺省不限；与 `dayFilter` 同时配置时取交集。', 'Days of week the window applies (1=Mon … 7=Sun); all by default; combined with `dayFilter` by intersection.', ['全部星期', 'every day'], '[1, 2, 3, 4, 5]'),
  'gateway.schedule.windows[].dayFilter': M('按日历日类型生效：`workday` 工作日（周一至五与调休补班日，不含法定假日）、`weekend` 周末、`holiday` 法定假日；缺省每天。节假日数据来自 holiday-cn。', 'Apply by calendar day type: `workday` (Mon–Fri plus makeup workdays, excluding public holidays), `weekend`, `holiday`; every day by default. Holiday data from holiday-cn.', ['每天', 'every day'], '"workday"'),
  'gateway.schedule.windows[].mode': M('窗口模式：`prefer`（缺省）= 时段内优先走 target；`avoid` = 时段内避开 target 服务（其余服务照常按优先级顺延；仅到服务粒度，模型部分被忽略）。', 'Window mode: `prefer` (default) prefer the target during the window; `avoid` steer away from the target provider (others proceed by priority; provider granularity only, model part ignored).', ['`prefer`', '`prefer`'], '"prefer"'),

  // ---- lan
  'lan.enabled': M('手机简版控制台开关（默认关）：开启后局域网内的手机可以访问只读状态页并做切换；第二监听器，与主网关互不影响。', 'Phone console switch (off by default): devices on the LAN get a read-only status page with switching; a second listener, independent of the main gateway.', ['`false`（关）', '`false` (off)'], 'true'),
  'lan.port': M('手机控制台监听端口；被占用自动 +1。', 'Phone console listen port; auto-increments if taken.', ['`8787`', '`8787`'], '8787'),

  // ---- probe
  'probe.enabled': M('探针套件总开关（默认开）：设 `false` 后探针一律拒绝执行（含零 token 的被动聚合探针）。', 'Probe suite master switch (on by default): `false` rejects all probe runs, including the zero-token passive probe.', ['`true`（开）', '`true` (on)'], 'false'),
  'probe.concurrency': M('探针全局并发闸：同一时刻最多同时在飞几个探针（整数，限 2–4，默认 2）；同一服务内的探针始终串行执行。', 'Global probe concurrency gate: how many probes may be in flight at once (integer, 2–4, default 2); probes within one service always run serially.', ['`2`', '`2`'], '2'),
  'probe.budget_tokens': M('探针月度预算（tokens）：自然月内探针累计实际 tokens 达到该值即停止全部主动探针并把目标标为「预算耗尽」，调高预算或次月自动重置前不再花费。控制台「探针自耗」弹层可改（写入即生效）；默认 200 万 ≈ 人工用法月耗的 10 倍，等效不设限、bug 风暴仍可刹住。', 'Monthly probe budget (tokens): once probes accrue this many actual tokens in a calendar month, all active probes stop and their targets are marked "budget exhausted" — no more spend until you raise the budget or the month resets. Editable in the console "Probe self-usage" dialog (takes effect at once); the default of 2M is roughly 10× observed manual monthly spend — effectively unlimited for human usage while still capping runaway loops.', ['`2000000`', '`2000000`'], '50000'),
  'probe.schedule_hours': M('周期调度触发时刻（0–23 整数小时，如 `[9, 21]`）；缺省空 = 周期调度只跑零 token 的被动聚合探针，不产生模型推理请求。', 'Hours of day (integers 0–23, e.g. `[9, 21]`) when the periodic scheduler triggers; empty by default = the scheduler only runs the zero-token passive probe, generating no model inference requests.', ['`[]`（只跑被动聚合）', '`[]` (passive probe only)'], '[9, 21]'),
  'probe.cost_ack': M('周期调度执行含 token 探针（P1–P14）的持久成本授权（默认 false）：`true` 才允许周期调度跑这些探针，且仍受 `budget_tokens` 月度预算约束；手动触发的探针不走此键，每次运行前另有逐次确认。', 'Standing cost acknowledgment for token-spending scheduled probes (P1–P14, `false` by default): `true` lets the periodic scheduler run them, still bounded by the monthly `budget_tokens`; manually triggered probes do not use this key — each run has its own confirmation.', ['`false`（周期调度只跑零 token 探针）', '`false` (scheduler runs zero-token probes only)'], 'true'),
  'probe.disabled_ids': M('周期调度中排除的探针 id 清单（如 `["p10"]`）：列出的探针不被周期调度执行；缺省空 = 不排除。', 'Probe ids excluded from the periodic scheduler (e.g. `["p10"]`); empty by default = none excluded.', ['`[]`（不排除）', '`[]` (none excluded)'], '["p10"]'),
  'probe.deep_flags': M('深度档开关名单（自由短词，如 `["long-context"]`）：探针实现按名单决定是否执行更深的探测档；缺省空 = 只跑标准档。', 'Deep-tier flags (free-form words, e.g. `["long-context"]`): probe implementations consult the list to run deeper probe tiers; empty by default = standard tiers only.', ['`[]`（只跑标准档）', '`[]` (standard tiers only)'], '["long-context"]'),

  // ---- evolve
  'evolve.enabled': M('元数据自进化总闸（三态，缺省 `confirm` 确认模式）：不写（缺省）= 确认模式——读类活动（实测/目录对账、沉淀、提案生成）自动跑，花钱的 ctx 上下文长度探针（`provider test --probe ctx`）垫包实测转「待确认单」等人工放行（30 分钟放行窗，过期作废）；`true` = 全自动；`false` = 彻底关（ctx 探针只留 skip 记录、零上游请求，差异检测器不跑）。审阅走 CLI：`modeldock evolve list / approve / reject`。', 'Metadata evolution master switch (three-state, `confirm` mode by default): unset (default) = confirm mode — read-only activity (measurement/catalog reconciliation, consolidation, proposal generation) runs automatically, while the token-spending ctx context-length probe (`provider test --probe ctx`) turns padded runs into pending-confirmation tickets awaiting manual approval (30-minute approval window, expiring afterwards); `true` = fully automatic; `false` = fully off (the probe only records a skip entry with zero upstream requests, and the diff detector does not run). Review via the CLI: `modeldock evolve list / approve / reject`.', ['`confirm`（确认模式）', '`confirm` (confirmation mode)'], 'true'),
  'evolve.budget_tokens': M('进化活动独立月预算（tokens）：自然月内 ctx 探针累计实际 tokens 达到该值即停发；与探针月度预算 `probe.budget_tokens` 完全独立、互不挤占。非正值或非法值不表示「禁花」，按缺省值处理。', 'Independent monthly budget for evolution activity (tokens): once the ctx probe accrues this many actual tokens in a calendar month it stops spending; fully independent of the probe budget `probe.budget_tokens` — neither eats the other\'s quota. Non-positive or invalid values do not mean "no spend"; the default applies.', ['`100000000`', '`100000000`'], '500000'),
  'evolve.ctx_probe_max_runs_per_model': M('ctx 探针月度次数闸（每模型，按上游调用计次）：自然月内对同一模型最多计几次垫包调用，超出即 skip 留痕。按账本逐次计次、从紧口径——一次运行的降档重试每次调用都计次，单次运行最多可消耗整个额度。', 'Monthly call-count gate for the ctx probe (per model, counted per upstream call): at most this many padded calls per model per calendar month; beyond that the probe skips and records it. Counting is per ledger entry and deliberately strict — every downgrade retry within a single run counts, so one run may consume the whole quota.', ['`4`', '`4`'], '10'),
  'evolve.ctx_probe_max_pad_tokens': M('ctx 探钢单次垫包硬钳（tokens）：单次请求的垫包体（≈声明档位×90%）超过该值即不发请求、直接 skip 留痕，防误配的超大声明值烧钱。', 'Hard clamp on a single ctx padding request (tokens): when a request\'s padding body (≈90% of the declared tier) exceeds this value, no request is sent and the probe skips — protects against a misconfigured huge declared tier.', ['`200000`', '`200000`'], '300000'),

  // ---- security
  'security.store': M('密钥存储后端：`file`（本地文件；Windows 为系统级加密）/ `keychain`（系统钥匙环）。缺省按平台自动选择（macOS 钥匙环、Windows 加密文件、Linux 系统钥匙环、不可用时回退本地文件）；存量明文密钥会在启动时自动迁移，一般无需手改。', 'Secret storage backend: `file` (local file; OS-encrypted on Windows) / `keychain` (OS keychain). Chosen per platform automatically (macOS keychain, Windows encrypted file, Linux secret service falling back to file); existing plaintext secrets migrate automatically at startup. Rarely needs editing.', ['按平台自动', 'automatic per platform'], '"file"'),

  // ---- backup
  'backup.keep': M('每次改动前的自动快照滚动保留份数（最小 1）：超出后最旧的自动清除。', 'How many automatic before-change snapshots to keep (minimum 1); the oldest are pruned beyond that.', ['`20`', '`20`'], '20'),

  // ---- update
  'update.repo': M('检查更新的源仓库（owner/name）；默认公开主仓库，改指私有仓库时需配 `token_ref`。', 'Repository to check updates from (owner/name); the public main repo by default — pair `token_ref` when pointing at a private one.', ['公开主仓库', 'the public main repo'], '"ObsidianTrine/model_dock"'),
  'update.api_base': M('更新源 API 基地址（默认 GitHub API）；自建更新源时覆盖。', 'API base of the update feed (GitHub API by default); override for a self-hosted feed.', ['GitHub API', 'GitHub API'], '"https://api.github.com"'),
  'update.token_ref': M('访问更新源令牌的密钥引用（可选）：私有仓库必需；公开仓库配了可把匿名限流提高到登录额度。令牌本体存密钥库，不进 config 明文。', 'Key reference for the update-feed token (optional): required for private repos; on public repos it raises the anonymous rate limit to the authenticated quota. The token itself lives in the secret store, never in plaintext here.', ['无（匿名访问）', 'none (anonymous)'], '"file:github_pat"'),
  'update.mirror': M('下载镜像前缀列表，按序尝试；`[]` = 关闭镜像只走官方直连；缺省用内置镜像链。校验文件始终走官方源，防镜像篡改。', 'Download mirror prefixes, tried in order; `[]` = mirrors off, official direct only; a built-in mirror chain by default. The checksum file always comes from the official source to guard against mirror tampering.', ['内置镜像链', 'built-in mirror chain'], '["https://gh-proxy.com/", "https://ghfast.top/"]'),
  'update.prefetch': M('预取：发现新版本后后台静默预下载并校验适配安装包到本机缓存，一键更新时跳过下载直接安装（秒级完成）；下载支持断点续传。`false` 关闭，回到「点击更新后才开始下载」。', 'Prefetch: once a new version is found, the matching package is downloaded and verified in the background; one-click update then installs instantly without waiting for the download. Downloads resume across interruptions. `false` reverts to downloading only after you click update.', ['开启', 'enabled'], 'false'),

  // ---- import
  'import.dismissed': M('一键导入里「暂不导入」过的候选地址：不再重复弹卡提醒；「添加服务 → 勾选导入」的手动入口不受影响。', 'Import candidates you dismissed: they stop re-appearing; the manual "add service → import" path is unaffected.', ['无（程序维护）', 'none (program-managed)'], '["https://api.example.com"]', { managed: true }),

  // ---- sync_assets
  'sync_assets.dirs': M('文本资产同步白名单：这些目录（home 相对路径）里的文本文件随同步包跨机收敛——远端有则写入、相同则跳过、本机多出的绝不删除，改动前自动快照。~/.modeldock 与 node_modules 永不入包，二进制自动跳过（单文件 ≤512KB、总量 ≤4MB、≤200 个文件）。管理命令：modeldock sync assets add / list / rm。', 'Text-asset sync whitelist: text files inside these home-relative directories converge across machines via the sync package — written when missing, skipped when identical, extra local files never deleted; a snapshot is taken before changes. ~/.modeldock and node_modules are never packaged; binaries are skipped (≤512KB per file, ≤4MB total, ≤200 files). Manage with modeldock sync assets add / list / rm.', ['无（不随包同步文本资产）', 'none (no text assets synced)'], '["skills"]'),
}

// ---------------------------------------------------------------- 分节（与 types.ts 结构对应）

// cut: 表格里「键」列显示路径时截掉的分节前缀长度
const SECTIONS = [
  { id: 'root', title: ['全局', 'Global'], cut: () => 0, intro: ['作用于整个 ModelDock 的顶层键，直接写在 config.toml 根层级。', 'Top-level keys that apply to ModelDock as a whole, written at the root of config.toml.'], pick: (p) => !p.includes('.') },
  { id: 'providers', title: ['服务（providers）', 'Providers (providers)'], cut: () => 'providers.<id>.'.length, intro: ['每个上游模型服务一段，`<id>` 是你起的服务名（小写字母、数字、下划线）。模型元数据（`models`）见下一节。', 'One block per upstream provider; `<id>` is a name you choose (lowercase letters, digits, underscore). Model metadata (`models`) is covered in the next section.'], pick: (p) => p.startsWith('providers.<id>.') && !p.startsWith('providers.<id>.models.') },
  { id: 'models', title: ['模型元数据（models）', 'Model metadata (models)'], cut: () => 'providers.<id>.models.<model>.'.length, intro: ['每个模型一条，记录展示用元信息；模型实际可用性由上游决定，这里不影响请求。', 'One entry per model, holding display metadata; actual availability is decided upstream — nothing here affects requests.'], pick: (p) => p.startsWith('providers.<id>.models.<model>.') },
  { id: 'profiles', title: ['路由方案（profiles）', 'Profiles (profiles)'], cut: () => 'profiles.<profile>.'.length, intro: ['路由方案 = 走哪个服务 + 默认模型 + 别名映射。客户端的 route 指向一个 profile id，或 `default` 跟随 active_profile。', "A profile = which provider + default model + alias mapping. A client's route points at a profile id, or `default` follows active_profile."], pick: (p) => p.startsWith('profiles.<profile>.') },
  { id: 'harness', title: ['客户端接入（harness）', 'Harness attachment (harness)'], cut: () => 'harness.<client>.'.length, intro: ['每个被接管的客户端一段（`<client>` 为客户端标识，如 claude-code）。接入 / 断开一般用 `modeldock attach` / `detach` 完成，这里用于查看与微调（`mode` / `route` / `token`）。', 'One block per attached client (`<client>` is the client id, e.g. claude-code). Attach / detach is normally done with `modeldock attach` / `detach`; use this section to inspect and tweak (`mode` / `route` / `token`).'], pick: (p) => p.startsWith('harness.<client>.') },
  { id: 'adapter_packs', title: ['声明式接入包（adapter_packs）', 'Declarative adapter packs (adapter_packs)'], cut: () => 'adapter_packs.<pack>.'.length, intro: ['零代码接入新客户端：描述「写哪个文件、写哪些键」，之后 `modeldock attach <pack>` 即可接管。', 'Onboard a new client with zero code: describe which file gets which keys, then `modeldock attach <pack>` takes over.'], pick: (p) => p.startsWith('adapter_packs.<pack>.') },
  { id: 'gateway', title: ['网关（gateway）', 'Gateway (gateway)'], cut: () => 'gateway.'.length, intro: ['网关监听、超时、日志与故障切换行为。定时切换（schedule）单独见下一节。', 'Gateway listening, timeouts, logs and failover behavior. Scheduled switching (`schedule`) has its own section below.'], pick: (p) => p.startsWith('gateway.') && !p.startsWith('gateway.schedule') },
  { id: 'schedule', title: ['定时切换（gateway.schedule）', 'Scheduled switching (gateway.schedule)'], cut: () => 'gateway.schedule.'.length, intro: ['时段内优先（或避开）某个服务，按本地时钟在每次请求时实时判定；法定节假日由日历数据（holiday-cn）判定。`windows[]` 是时段列表，每个时段一条。', 'Prefer (or avoid) a provider during time windows, evaluated per request against the local clock; public holidays come from calendar data (holiday-cn). `windows[]` is the list of windows, one entry each.'], pick: (p) => p.startsWith('gateway.schedule.') },
  { id: 'lan', title: ['手机控制台（lan）', 'Phone console (lan)'], cut: () => 'lan.'.length, intro: ['局域网内的手机简版控制台：只读状态 + 快捷切换，与主网关互不影响。', 'The phone-sized console on your LAN: read-only status plus quick switching, independent of the main gateway.'], pick: (p) => p.startsWith('lan.') },
  { id: 'probe', title: ['探针套件（probe）', 'Probe suite (probe)'], cut: () => 'probe.'.length, intro: ['服务商健康探针（`modeldock provider test --probe` 与控制台探针共用）的行为与预算：全字段有缺省，不配即按缺省工作；月度预算与成本授权防止探针悄悄烧 token。', 'Provider health probes (shared by `modeldock provider test --probe` and the console): every key has a default, so the suite works out of the box; the monthly budget and cost acknowledgment keep probes from quietly burning tokens.'], pick: (p) => p.startsWith('probe.') },
  { id: 'evolve', title: ['元数据自进化（evolve）', 'Metadata evolution (evolve)'], cut: () => 'evolve.'.length, intro: ['模型元数据自进化（ctx 实证探针 + 实测/目录对账提案，CLI `modeldock evolve list/approve/reject` 人工裁决）的成本三闸：总闸三态（缺省确认模式，显式 `false` 时 ctx 探针零上游请求）；独立月预算、月度次数与单次垫包硬钳防止大垫包悄悄烧 token，与探针套件（probe）的预算互不挤占。', 'Cost gates for model metadata evolution (the ctx context-length probe, proposals adjudicated via the CLI `modeldock evolve list/approve/reject`): the master switch is three-state (confirm mode by default; zero upstream requests only when explicitly `false`); an independent monthly budget, a per-model run limit and a single-request padding clamp keep big padded requests from quietly burning tokens — fully independent of the probe suite (probe) budget.'], pick: (p) => p.startsWith('evolve.') },
  { id: 'security', title: ['密钥存储（security）', 'Secret storage (security)'], cut: () => 'security.'.length, intro: ['API Key 等敏感信息的存放方式。', 'Where sensitive material such as API keys is stored.'], pick: (p) => p.startsWith('security.') },
  { id: 'backup', title: ['快照（backup）', 'Snapshots (backup)'], cut: () => 'backup.'.length, intro: ['每次改动配置或接入 / 断开客户端前，ModelDock 会自动留一份快照供还原。', 'Before every config change or attach / detach, ModelDock keeps an automatic snapshot for restoring.'], pick: (p) => p.startsWith('backup.') },
  { id: 'update', title: ['自动更新（update）', 'Auto-update (update)'], cut: () => 'update.'.length, intro: ['新版本检查与下载安装的来源。', 'Where new releases are checked, downloaded and installed from.'], pick: (p) => p.startsWith('update.') },
  { id: 'import', title: ['导入状态（import）', 'Import state (import)'], cut: () => 'import.'.length, intro: ['一键导入（存量配置收编）的记忆数据，由程序维护。', 'Bookkeeping for one-click import of existing configs; program-managed.'], pick: (p) => p.startsWith('import.') },
  { id: 'sync_assets', title: ['文本资产同步（sync_assets）', 'Text-asset sync (sync_assets)'], cut: () => 'sync_assets.'.length, intro: ['多机同步时随包收敛的白名单目录清单（每台机器自选，清单本身不随包同步）。', 'Whitelisted directories converged via multi-machine sync (chosen per machine; the list itself does not sync).'], pick: (p) => p.startsWith('sync_assets.') },
]

// ---------------------------------------------------------------- 文档渲染

// markdown 表格单元格转义：escape 字符 `\` 本身先转义，否则文本中的 `\` 会吞掉后续 `\|` 的转义（CodeQL incomplete-sanitization）
const esc = (s) => s.replace(/[\\|]/g, (c) => '\\' + c)

function metaOf(leaf) {
  const m = METAS[leaf.path]
  if (!m) throw new Error(`键 ${leaf.path} 缺少文档元数据：请在 scripts/gen/gen-config-reference.mjs 的 METAS 补充 zh/en 说明、默认值与示例（文档生成阻断）`)
  return m
}

/** 对拍：解析出的键与 METAS 一一对应；分节必须各自命中 */
function checkPairs(inventory) {
  const parsed = new Set(inventory.paths)
  const declared = new Set(Object.keys(METAS))
  const missing = [...parsed].filter((p) => !declared.has(p))
  const extra = [...declared].filter((p) => !parsed.has(p))
  if (missing.length) throw new Error('types.ts 里有键缺文档元数据（在 METAS 补上再生成）：\n  ' + missing.join('\n  '))
  if (extra.length) throw new Error('METAS 里的键在 types.ts 已不存在（删掉再生成）：\n  ' + extra.join('\n  '))
  const picked = new Set()
  for (const sec of SECTIONS) {
    const own = inventory.leaves.filter((l) => sec.pick(l.path))
    if (own.length === 0) throw new Error(`分节 ${sec.id} 没有命中任何键（分节定义与解析结果失配）`)
    for (const l of own) picked.add(l.path)
  }
  if (picked.size !== inventory.leaves.length) {
    const unpicked = inventory.leaves.filter((l) => !picked.has(l.path)).map((l) => l.path)
    throw new Error('以下键没有被任何分节覆盖：\n  ' + unpicked.join('\n  '))
  }
}

/** 段内示例：按 TOML 表分组；程序维护键注释掉 */
function renderExample(section, leaves, lang) {
  const managedNote = lang === 'zh' ? '程序维护，无需手改' : 'program-managed; no need to edit'
  const groups = []
  for (const leaf of leaves) {
    const m = metaOf(leaf)
    const tableParts = leaf.path.split('.').slice(0, -1)
    const isArrayTable = tableParts.length > 0 && tableParts[tableParts.length - 1].endsWith('[]')
    const tableKey = tableParts.join('.')
    let g = groups.find((x) => x.key === tableKey)
    if (!g) {
      g = { key: tableKey, isArrayTable, lines: [] }
      groups.push(g)
    }
    const line = m.toml.startsWith(`${leaf.path.split('.').pop()}.`) ? m.toml : `${leaf.path.split('.').pop()} = ${m.toml}`
    g.lines.push(m.managed && !m.noCommentExample ? `# ${line}  # ${managedNote}` : line)
  }
  const out = []
  for (const g of groups) {
    if (g.key) out.push(g.isArrayTable ? `[[${g.key.replace(/\[\]$/, '')}]]` : `[${g.key}]`)
    out.push(...g.lines, '')
  }
  while (out.length && out[out.length - 1] === '') out.pop()
  return out.join('\n')
}

function renderSection(idx, section, leaves, lang) {
  const t = (zh, en) => (lang === 'zh' ? zh : en)
  const out = []
  out.push(`## ${idx}. ${section.title[lang === 'zh' ? 0 : 1]}`)
  out.push('', section.intro[lang === 'zh' ? 0 : 1], '')
  out.push(`| ${t('键', 'Key')} | ${t('类型', 'Type')} | ${t('必填', 'Required')} | ${t('默认值', 'Default')} | ${t('说明', 'Description')} |`)
  out.push('|---|---|---|---|---|')
  for (const leaf of leaves) {
    const m = metaOf(leaf)
    const type = m.typeOverride ?? leaf.type
    const def = Array.isArray(m.def) ? m.def[lang === 'zh' ? 0 : 1] : m.def
    const managedMark = m.managed ? (lang === 'zh' ? '程序维护。' : 'Program-managed. ') : ''
    const rel = leaf.path.slice(section.cut(leaf.path))
    out.push(`| \`${rel}\` | \`${esc(type)}\` | ${t(leaf.required ? '是' : '否', leaf.required ? 'yes' : 'no')} | ${def} | ${managedMark}${esc(m[lang])} |`)
  }
  out.push('', t('示例：', 'Example:'), '', '```toml', renderExample(section, leaves, lang), '```', '')
  return out.join('\n')
}

const HEAD = {
  zh: {
    h1: 'config.toml 配置参考',
    switch: ['**简体中文** ｜ [English](../en/reference/config-reference.md)', '<!-- i18n-slot：新增语言时在上一行末尾追加链接（如 ｜ [日本語](ja/config-reference.md)），约定见 .dockmaster/conventions/docs-writing.md -->'],
    lead: '`~/.modeldock/config.toml` 是 ModelDock 的主配置文件：模型服务、路由方案、客户端接入与网关行为都在这里，可以直接手编。本页逐项列出全部配置键的**类型、默认值与说明**，并附可直接粘贴的示例；日常操作与命令见[使用指南](../guide/usage.md)。',
    genNote: '本页由脚本根据程序内置的配置定义自动生成，与代码同源更新；请勿直接编辑本页，发现描述与实际行为不符时以实际行为为准并反馈。',
    genComment: '<!-- 由 scripts/gen/gen-config-reference.mjs 生成（键清单源：src/config/types.ts，勿手改）；重新生成：node scripts/gen/gen-config-reference.mjs -->',
    tipsTitle: '读前须知',
    tips: [
      '**手编入口**：`modeldock config edit` 起编辑器并在保存时校验；网关运行中改动 config.toml 会自动热加载，无需重启。',
      '**手写注释与排版不会保留**：通过 Web 控制台或命令修改配置时，ModelDock 会重写整个 config.toml，你手写的注释与排版不会保留（配置项本身不丢失）；需要长期保留的备注建议放在别处。<!-- 已知取舍：mutateConfig 整包重序列化（known-issues CORRECT-03 相邻） -->',
      '**占位符**：键名里的 `<id>` `<model>` `<profile>` `<client>` `<pack>` 是你自己起的条目名；示例取值均为示意。',
      '**「程序维护」**：该键由 ModelDock 写入与管理，列出仅为完整；误改可由快照还原。',
    ],
  },
  en: {
    h1: 'config.toml Configuration Reference',
    switch: ['**English** ｜ [简体中文](../../reference/config-reference.md)', '<!-- i18n-slot: append new-language links on the line above; convention: .dockmaster/conventions/docs-writing.md -->'],
    lead: '`~/.modeldock/config.toml` is the main ModelDock config: model providers, routing profiles, client attachments and gateway behavior all live here, and it is safe to hand-edit. This page lists every config key with its **type, default and meaning**, plus paste-ready examples; for daily usage and commands see the [usage guide](../guide/usage.md).',
    genNote: 'This page is generated from the config definitions built into the program and updates with the code; please do not edit it directly. If a description disagrees with actual behavior, trust the behavior and report it.',
    genComment: '<!-- Generated by scripts/gen/gen-config-reference.mjs (key inventory from src/config/types.ts; do not hand-edit). Regenerate: node scripts/gen/gen-config-reference.mjs -->',
    tipsTitle: 'Before you start',
    tips: [
      '**Hand-editing**: `modeldock config edit` opens an editor and validates on save; while the gateway is running, changes to config.toml hot-reload automatically — no restart needed.',
      '**Hand-written comments and formatting are not preserved**: when the Web console or a command saves the config, ModelDock rewrites the whole config.toml — your comments and layout are lost (the settings themselves are not). Keep long-lived notes elsewhere.<!-- known tradeoff: mutateConfig reserializes the whole file; adjacent to known-issues CORRECT-03 -->',
      '**Placeholders**: `<id>` `<model>` `<profile>` `<client>` `<pack>` in key names stand for entry names you choose; example values are illustrative.',
      '**"Program-managed"**: the key is written and managed by ModelDock and listed for completeness; snapshots can restore accidental changes.',
    ],
  },
}

export function generateDocs() {
  const inventory = parseInventory()
  checkPairs(inventory)
  const docs = {}
  for (const lang of ['zh', 'en']) {
    const h = HEAD[lang]
    const out = [`# ${h.h1}`, '', h.switch[0], h.switch[1], '', `> ${h.lead}`, '', h.genNote, h.genComment, '', '---', '', `## ${h.tipsTitle}`, '']
    for (const tip of h.tips) out.push(`- ${tip}`)
    out.push('')
    let idx = 1
    for (const section of SECTIONS) {
      const leaves = inventory.leaves.filter((l) => section.pick(l.path))
      out.push(renderSection(idx, section, leaves, lang))
      idx++
    }
    docs[lang] = out.join('\n').replace(/\n{3,}/g, '\n\n') + '\n'
  }
  return docs
}

// ---------------------------------------------------------------- CLI

const isCheck = process.argv.includes('--check')
const docs = generateDocs()
const norm = (s) => s.replace(/\r\n/g, '\n')
let drifted = false
for (const lang of ['zh', 'en']) {
  const file = OUTS[lang]
  const cur = fs.existsSync(file) ? norm(fs.readFileSync(file, 'utf8')) : null
  if (cur !== docs[lang]) {
    drifted = true
    if (isCheck) console.error(`[drift] ${path.relative(root, file)} 与生成结果不一致 → 运行 node scripts/gen/gen-config-reference.mjs`)
  }
}
if (isCheck) {
  if (drifted) process.exit(1)
  console.log('config reference 双语文档均为最新')
} else {
  fs.mkdirSync(path.dirname(OUTS.en), { recursive: true })
  fs.writeFileSync(OUTS.zh, docs.zh)
  fs.writeFileSync(OUTS.en, docs.en)
  console.log(`已生成：${path.relative(root, OUTS.zh)}、${path.relative(root, OUTS.en)}（${Object.keys(METAS).length} 个键 × 2 语言）`)
}
