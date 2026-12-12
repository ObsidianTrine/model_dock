/**
 * Web 控制台 · 用量徽标与用量弹层（S-03 真 TS 通道首个迁移模块）。
 *
 * 源：src/gateway/ui/usage.ts 的模板字面量片段 UI_JS_USAGE（已删除，改由本文件打包注入）。
 * 行为逐字等价：函数体、文案、DOM id/class、事件接线与片段版本一一对应，仅补类型标注。
 * 运行位置：bundle 在独立 <script> 的全局作用域运行，宿主闭包内的 esc/t/createModal/fmtTok/
 * fmtUsd 由构建包装函数按名绑定；可变状态 view/liveUsage/LANG 经 window.__MDUI_HOST__ 的取值
 * 函数实时读取。既有调用点（services.ts / overview.ts）通过全局别名零改动。
 *
 * 数据源 GET /_modeldock/usage 流式聚合；读取类弹层，关路径三件套（头部 × + Esc +
 * closeOnScrim:true 遮罩），foot 只留 msg 槽（ui-kit §9 2026-11 修订口径）。
 */
import type { ModalHandle, ModalOptions, UiDocument, UiElement, UiEvent, UiHost } from './host.js'

// —— 宿主全局（同一页面内既有控制台脚本提供；bundle 在独立 <script> 中运行，经宿主桥接线）——
declare const document: UiDocument
declare const host: UsageHost
declare function esc(s: unknown): string
declare function t(zh: string, en: string, params?: Record<string, unknown>): string
declare function fmtTok(n: number): string
declare function fmtUsd(n: number): string
declare function createModal(opts: ModalOptions): ModalHandle

/** /usage-live 今日聚合里按服务桶的行（只用徽标展示需要的字段） */
interface UsageProviderRow {
  tokens: { input: number; output: number; cache_read?: number }
  cost: number
}

interface LiveUsage {
  usageToday?: { by_provider?: Record<string, UsageProviderRow> }
}

interface UsageView {
  services?: { id: string; label: string }[]
}

/** 宿主桥收窄：view/liveUsage 用本模块的载荷结构 */
interface UsageHost extends UiHost {
  view(): UsageView | null
  liveUsage(): LiveUsage | null
}

/** /usage 端点载荷：by_* 计数、token、成本三张分桶表 + 未定价模型清单 */
interface UsagePayload {
  usage?: {
    by_provider: Record<string, number>
    by_model: Record<string, number>
    tokens_by_provider?: Record<string, { input_tokens: number; output_tokens: number }>
    tokens_by_model?: Record<string, { input_tokens: number; output_tokens: number }>
    cost?: {
      by_provider?: Record<string, number>
      by_model?: Record<string, number>
    }
    unpriced_models?: string[]
    /** 家族匹配计价的模型（查询名 → 目录 id，牌价估算口径）；缺省 = 无（cost=0 或无命中） */
    estimated_models?: Record<string, string>
  }
}

interface UsageTableRow {
  id: string
  label: string
  del: boolean
  t: number
  c: number
  r: number
}

// ===== 用量徽标 + 用量弹层 =====
// 服务卡徽标槽位：renderServices 只画空 span（易变数据不进 overview 主载荷的既定约定），
// pollLive / render 后由 updateSvcUsage 从 liveUsage 定向填充——同 data-svcms 延迟显示配方
export function usageBadgeSlotHtml(pid: string): string {
  return ' <span data-svcusage="' + esc(pid) + '"></span>'
}
function svcUsagePillHtml(row: UsageProviderRow): string {
  var tok = row.tokens.input + row.tokens.output
  if (!tok) return '' // 零流量不出徽标（对齐 usageHtml 无流量不显示口径）；失败请求无 tokens 不出
  var cost = row.cost > 0 ? ' · ' + fmtUsd(row.cost) : ''
  var tip = t('今日输入 ', 'Input today ') + fmtTok(row.tokens.input) + ' · ' + t('输出 ', 'Output ') + fmtTok(row.tokens.output) +
    (row.tokens.cache_read ? ' · ' + t('缓存读 ', 'Cache read ') + fmtTok(row.tokens.cache_read) : '') +
    ' · ' + t('成本按百万 token 牌价估算（点击查看该服务按模型的用量明细）', 'Cost is estimated from per-million-token list prices (click for per-model usage)')
  return '<button type="button" class="pill" title="' + esc(tip) + '">' + esc(fmtTok(tok) + cost) + '</button>'
}
export function updateSvcUsage(): void {
  var lu = host.liveUsage()
  var u = lu && lu.usageToday
  Array.prototype.forEach.call(document.querySelectorAll('[data-svcusage]'), function (el: UiElement) {
    var row = u && u.by_provider ? u.by_provider[String(el.getAttribute('data-svcusage'))] : null
    el.innerHTML = row ? svcUsagePillHtml(row) : ''
  })
}
// 统一用量弹层：usageScope=null=全部服务（行=服务，可点下钻），服务 id=该服务（行=模型）
var usageScope: string | null = null
var usageWin = 'today' // today | 7d | 30d
var usageM = createModal({
  id: 'usageOverlay',
  titleId: 'usageTitle',
  align: 'top',
  modalClass: 'svcmodal',
  bodyHtml: '<p class="testline">' + esc(t('加载中…', 'Loading…')) + '</p>',
  closeOnScrim: true,
  foot: [
    { slot: 'msg', id: 'usageMsg', kind: 'err' },
  ],
})
function usageDayStr(offsetDays: number): string {
  var d = new Date()
  d.setDate(d.getDate() + offsetDays)
  return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2)
}
function usageSvcLabel(pid: string): string | null {
  var v = host.view()
  if (v && v.services) {
    for (var i = 0; i < v.services.length; i++) {
      if (v.services[i].id === pid) return v.services[i].label
    }
  }
  return null
}
// 弹层窗口 tab（今日/7 天/30 天，7/30=含今天的滚动窗口）：usageWin 变化只重拉重渲染
function usageTabsHtml(): string {
  var defs: [string, string][] = [['today', t('今日', 'Today')], ['7d', t('7 天', '7 days')], ['30d', t('30 天', '30 days')]]
  var out = '<div class="seg" id="usageWinTabs">'
  for (var i = 0; i < defs.length; i++) {
    out += '<button data-win="' + defs[i][0] + '"' + (usageWin === defs[i][0] ? ' class="on"' : '') + '>' + esc(defs[i][1]) + '</button>'
  }
  return out + '</div>'
}
function usageRowsHtml(rows: UsageTableRow[], labelHeader: string, clickable: boolean): string {
  var rowsHtml = ''
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i]
    var label = esc(r.label)
    if (r.del) label += ' <span class="delnote">' + esc(t('（已删除）', '(removed)')) + '</span>'
    rowsHtml += '<tr' + (clickable && !r.del ? ' class="click" data-svc="' + esc(r.id) + '"' : '') + '><td>' + label + '</td>' +
      '<td class="num">' + fmtTok(r.t) + '</td><td class="num">' + fmtUsd(r.c) + '</td><td class="num">' + r.r + '</td></tr>'
  }
  if (!rows.length) {
    rowsHtml = '<tr><td colspan="4" class="empty">' + esc(t('该窗口内没有用量', 'No usage in this window')) + '</td></tr>'
  }
  return '<div class="usage-total">' + esc(t('合计 ', 'Total ')) + fmtTok(usageRowsTotal.t) + ' tokens · ' + fmtUsd(usageRowsTotal.c) + ' · ' + usageRowsTotal.r + esc(t(' 请求', ' req')) + '</div>' +
    '<div class="tablescroll"><table id="usageTable"><thead><tr><th>' + esc(labelHeader) + '</th><th class="num">Tokens</th><th class="num">' + esc(t('花费', 'Cost')) + '</th><th class="num">' + esc(t('请求', 'Req')) + '</th></tr></thead><tbody>' + rowsHtml + '</tbody></table></div>'
}
var usageRowsTotal = { t: 0, c: 0, r: 0 }
function renderUsageView(j: UsagePayload): void {
  var u = j && j.usage
  if (!u) throw new Error('bad payload')
  var title = document.getElementById('usageTitle')
  if (title) title.textContent = usageScope ? t('用量 · ', 'Usage · ') + (usageSvcLabel(usageScope) || usageScope) : t('用量', 'Usage')
  // 三张分桶表求键并集（by_* 计数是超集，但旧版日志极端缺键时以并集兜底不丢行）
  var isAll = !usageScope
  var countMap = isAll ? u.by_provider : u.by_model
  var tokenMap = (isAll ? u.tokens_by_provider : u.tokens_by_model) || {}
  var costMap = (u.cost && (isAll ? u.cost.by_provider : u.cost.by_model)) || {}
  var rows: UsageTableRow[] = []
  var total = { t: 0, c: 0, r: 0 }
  for (var id in countMap) {
    var tk = tokenMap[id]
    var c = costMap[id] || 0
    // tokens 主列 = 总口径（输入含缓存读写 + 输出），与徽标/悬浮提示一致
    var t4 = tk ? tk.input_tokens + tk.output_tokens : 0
    var lbl = isAll ? (usageSvcLabel(id) || id) : id
    rows.push({ id: id, label: lbl, del: isAll && !usageSvcLabel(id), t: t4, c: c, r: countMap[id] })
    total.t += t4
    total.c += c
    total.r += countMap[id]
  }
  rows.sort(function (a, b) { return b.t - a.t || b.c - a.c })
  usageRowsTotal = total
  var body = '<div class="row"><button class="btn small" id="usageBack"' + (isAll ? ' hidden' : '') + '>' + esc(t('返回全部服务', 'All services')) + '</button>' + usageTabsHtml() + '</div>' +
    usageRowsHtml(rows, isAll ? t('服务', 'Service') : t('模型', 'Model'), isAll) +
    '<p class="help">' + esc(t('成本按百万 token 牌价估算，实际以服务商账单为准。', 'Cost is estimated from per-million-token list prices; vendor bills are authoritative.')) +
    (usageWin !== 'today' ? esc(t('窗口受请求日志保留期限制，超期日志已清理。', 'Windows are limited by the request-log retention period; expired day files are pruned.')) : '')
  // 家族匹配透明标注 + unpriced 修复指引（pricing-family-match）：估算了什么、按谁的牌价，一目了然；
  // 查不到价的给出补价路径（pricing.json 热生效，5s 回验窗）
  var estMap = (u && u.estimated_models) || {}
  var estKeys = Object.keys(estMap)
  if (estKeys.length) {
    body += esc(t('按家族牌价估算：', 'Estimated from family list prices: ')) +
      esc(estKeys.map(function (m) { return m + '→' + estMap[m] }).join(', '))
  }
  if (u.unpriced_models && u.unpriced_models.length) {
    body += esc(t('未匹配单价（按 $0 计）：', 'No price matched (counted as $0): ')) + esc(u.unpriced_models.join(', ')) +
      esc(t('可在 ~/.modeldock/pricing.json 为该模型补价（USD/百万 token）。', 'Add prices in ~/.modeldock/pricing.json (USD per M tokens).'))
  }
  body += '</p>'
  usageM.body.innerHTML = body
  var back = document.getElementById('usageBack')
  if (back) back.onclick = function () { openUsageModal(null) }
  var tabs = document.getElementById('usageWinTabs')
  if (tabs) {
    Array.prototype.forEach.call(tabs.querySelectorAll('button'), function (b: UiElement) {
      b.onclick = function () { setUsageWin(String(b.getAttribute('data-win'))) }
    })
  }
  if (isAll) {
    Array.prototype.forEach.call(usageM.body.querySelectorAll('tr.click'), function (tr: UiElement) {
      tr.onclick = function () { openUsageModal(tr.getAttribute('data-svc')) }
    })
  }
}
// 在途请求序号（eval-findings-fixes-b2）：loadUsageView 每次拉取递增，响应回来时序号与当前
// 不一致即丢弃——快速切窗/切服务时旧响应不得覆盖新视图（tab 高亮与表格静默错位），
// 旧响应的失败也不得写进新视图的 msg 槽
var usageLoadSeq = 0
function loadUsageView(): void {
  var seq = ++usageLoadSeq
  usageM.body.innerHTML = '<p class="testline">' + esc(t('加载中…', 'Loading…')) + '</p>'
  var qs: string[] = []
  if (usageWin === '7d') { qs.push('from=' + usageDayStr(-6)); qs.push('to=' + usageDayStr(0)) }
  else if (usageWin === '30d') { qs.push('from=' + usageDayStr(-29)); qs.push('to=' + usageDayStr(0)) }
  if (usageScope) qs.push('provider=' + encodeURIComponent(usageScope))
  fetch('/_modeldock/usage' + (qs.length ? '?' + qs.join('&') : ''), { headers: { 'x-modeldock-lang': host.lang() } }).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status)
    return r.json()
  }).then(function (j) {
    if (seq !== usageLoadSeq) return // 在途闸：期间又发起了新拉取，旧响应丢弃
    renderUsageView(j as UsagePayload)
  }).catch(function (e: unknown) {
    // 打开状态下失败写底栏 msg 槽（遮罩盖 toast，禁走全局 toast）；重开/切窗自动清。
    // 在途闸：旧请求的失败不写新视图的 msg 槽
    if (seq !== usageLoadSeq) return
    var msg = document.getElementById('usageMsg')
    var detail = (e && (e as { message?: unknown }).message) || e
    if (usageM.isOpen() && msg) msg.textContent = t('用量加载失败：', 'Failed to load usage: ') + String(detail)
  })
}
function setUsageWin(w: string): void { usageWin = w; loadUsageView() }
function openUsageModal(scope: string | null): void {
  usageScope = scope || null
  usageM.open()
  loadUsageView()
}
// 服务卡徽标点击：容器委托一次绑定（卡片 innerHTML 随轮询重建，徽标自身绑定会丢）
var svcList = document.getElementById('services')
if (svcList) svcList.addEventListener('click', function (e: UiEvent) {
  var hit = e.target && e.target.closest && e.target.closest('[data-svcusage]')
  if (hit) openUsageModal(hit.getAttribute('data-svcusage'))
})
// 顶部今日徽标点击（usageHtml 渲染的 #usageTodayPill）：#health 三路重建 innerHTML，
// 容器委托一次绑定（同 probeSelfPill 配方）
var healthBarUsage = document.getElementById('health')
if (healthBarUsage) healthBarUsage.addEventListener('click', function (e: UiEvent) {
  if (e.target && e.target.closest && e.target.closest('#usageTodayPill')) openUsageModal(null)
})
