/**
 * Web 控制台 · services.ts —— 由单文件 ui.ts 按域拆分（T04 Phase 1，行为零变化）。
 * UI_JS_SERVICES：服务卡：列表渲染/过滤排序与状态 pill 的开关 API
 * 片段为模板字面量源文本：ui.ts 按原次序拼装后与拆分前逐字节一致；勿改动片段内换行/转义/次序。
 */
export const UI_JS_SERVICES = `  // 搜索分词：小写化后按空白拆词，多词=每词都须命中任一字段（名称/地址/服务 id/默认模型/协议/被哪些客户端使用/模型 ID）
  function svcSearchTokens() {
    var q = svcQ.trim().toLowerCase()
    return q ? q.split(/\\s+/) : []
  }
  // 名称命中高亮：在原文上定位词首现位置，切片逐段 esc 后拼接 <mark>——每段都过 esc，注入安全由构造保证
  function svcHighlightName(label, tokens) {
    var raw = String(label == null ? '' : label)
    var low = raw.toLowerCase()
    if (!tokens || !tokens.length) return esc(raw)
    var marks = []
    tokens.forEach(function (tk) {
      if (!tk) return
      var i = low.indexOf(tk)
      if (i >= 0) marks.push([i, i + tk.length])
    })
    if (!marks.length) return esc(raw)
    marks.sort(function (a, b) { return a[0] - b[0] })
    var out = '', pos = 0
    marks.forEach(function (m) {
      if (m[1] <= pos) return
      var st = Math.max(m[0], pos)
      out += esc(raw.slice(pos, st)) + '<mark>' + esc(raw.slice(st, m[1])) + '</mark>'
      pos = m[1]
    })
    return out + esc(raw.slice(pos))
  }
  // 过滤下拉的动态项（协议/使用中客户端）：随服务列表变化重建选项表，签名不变零开销；
  // 首轮必重建（init 签名特殊值）——持久化还原的过滤值要等选项表齐了才能回灌
  var svcFilterStaticHtml = null, svcFilterDynSig = '\\u0000'
  function refreshSvcFilterDyn() {
    var sel = document.getElementById('svcFilter')
    if (!sel || !view || !view.services) return
    var protos = {}, clients = {}
    view.services.forEach(function (s) {
      if (s.protocol) protos[String(s.protocol)] = true
      ;(s.usedBy || []).forEach(function (c) { clients[c] = true })
    })
    var pKeys = Object.keys(protos).sort(), cKeys = Object.keys(clients).sort()
    var sig = pKeys.join(',') + '|' + cKeys.join(',')
    if (sig === svcFilterDynSig) return
    svcFilterDynSig = sig
    if (!svcFilterStaticHtml) svcFilterStaticHtml = sel.innerHTML
    var html = svcFilterStaticHtml
    if (pKeys.length) html += '<optgroup label="' + esc(t('协议', 'Protocol')) + '">' + pKeys.map(function (p) {
      return '<option value="proto:' + esc(p) + '">' + esc(t('协议 · ', 'Protocol · ') + p) + '</option>'
    }).join('') + '</optgroup>'
    if (cKeys.length) html += '<optgroup label="' + esc(t('使用中客户端', 'In-use clients')) + '">' + cKeys.map(function (c) {
      return '<option value="client:' + esc(c) + '">' + esc(t('客户端 · ', 'Client · ') + c) + '</option>'
    }).join('') + '</optgroup>'
    sel.innerHTML = html
    applySvcToolbarControls()
    syncSvcSelTitle()
  }
  // 关闭态框内省略号时悬浮看全名：title 跟随当前选中项文本（黄金比定宽后，长客户端名/排序文案的补全出口）
  function syncSvcSelTitle() {
    ;[document.getElementById('svcSort'), document.getElementById('svcFilter')].forEach(function (sel) {
      if (sel && sel.selectedIndex >= 0) sel.title = sel.options[sel.selectedIndex].textContent || ''
    })
  }
  // 一键清空工具栏条件（计数行/空态按钮与搜索框 Esc 同路径）：变量、控件、持久化三处同步
  function resetSvcToolbar() {
    svcQ = ''; svcSort = 'default'; svcFilter = 'all'
    var qi = document.getElementById('svcQ'); if (qi) qi.value = ''
    var ss = document.getElementById('svcSort'); if (ss) ss.value = svcSort
    var sf = document.getElementById('svcFilter'); if (sf) sf.value = svcFilter
    saveSvcToolbar()
    renderServices()
  }
  function visibleServices() {
    var list = view.services.filter(function (s) {
      if (svcFilter === 'key') return s.hasKey
      if (svcFilter === 'nokey') return !s.hasKey
      if (svcFilter === 'current') return s.inUse
      if (svcFilter === 'offline') return s.enabled === false
      if (svcFilter === 'down') return !!s.down
      if (svcFilter === 'badhealth') return svcVerdictRank(s.id) >= 3 // degraded 及更差（quota/unreachable/auth-dead）
      if (svcFilter === 'chain') return (s.fallback || []).length > 0
      if (svcFilter.indexOf('proto:') === 0) return String(s.protocol || '') === svcFilter.slice(6)
      if (svcFilter.indexOf('client:') === 0) return (s.usedBy || []).indexOf(svcFilter.slice(7)) >= 0
      return true
    })
    var tokens = svcSearchTokens()
    if (tokens.length) {
      list = list.filter(function (s) {
        var hay = [s.label, s.base_url, s.id, s.defaultModel, s.protocol, (s.usedBy || []).join(' ')].join('\\n').toLowerCase()
        var modIds = ' ' + (s.models || []).map(function (m) { return String(m.id).toLowerCase() }).join(' ') + ' '
        return tokens.every(function (tk) { return hay.indexOf(tk) >= 0 || modIds.indexOf(tk) >= 0 })
      })
    }
    var byName = function (a, b) { return String(a.label).localeCompare(String(b.label), 'zh') }
    if (svcSort === 'name-az') {
      list = list.slice().sort(byName)
    } else if (svcSort === 'name-za') {
      list = list.slice().sort(function (a, b) { return byName(b, a) })
    } else if (svcSort === 'cnt-desc') {
      list = list.slice().sort(function (a, b) { return (b.modelsCount || 0) - (a.modelsCount || 0) || byName(a, b) })
    } else if (svcSort === 'cnt-asc') {
      list = list.slice().sort(function (a, b) { return (a.modelsCount || 0) - (b.modelsCount || 0) || byName(a, b) })
    } else if (svcSort === 'health-worst') {
      // 健康结论坏在前（探针秩 auth-dead>unreachable>quota>degraded>healthy>unverified>stale；无结论=-1 沉底）
      list = list.slice().sort(function (a, b) { return svcVerdictRank(b.id) - svcVerdictRank(a.id) || byName(a, b) })
    } else if (svcSort === 'usage-desc') {
      // 今日用量（input+output tokens，与卡上用量徽标同口径）多在前；无流量/无数据 -1 沉底
      var up = (liveUsage && liveUsage.usageToday && liveUsage.usageToday.by_provider) || {}
      var tok = function (id) { var r = up[id]; return r ? (r.tokens.input + r.tokens.output) : -1 }
      list = list.slice().sort(function (a, b) { return tok(b.id) - tok(a.id) || byName(a, b) })
    } else if (svcSort === 'latency-asc') {
      // 最近一次请求耗时（pollLive 定向数据）快在前；无数据 Infinity 沉底
      var ms = (liveUsage && liveUsage.ms) || {}
      list = list.slice().sort(function (a, b) {
        var va = ms[a.id] != null ? ms[a.id] : Infinity
        var vb = ms[b.id] != null ? ms[b.id] : Infinity
        return va - vb || byName(a, b)
      })
    } else {
      list = list.slice().sort(function (a, b) {
        if (a.inUse !== b.inUse) return a.inUse ? -1 : 1
        return byName(a, b)
      })
    }
    return list
  }

  var svcLastHtml = null
  function renderServices() {
    refreshSvcFilterDyn()
    var el = $('#services')
    var tokens = svcSearchTokens()
    var toolbarActive = tokens.length > 0 || svcFilter !== 'all'
    var html
    if (!view.services.length) {
      html = '<div class="empty">' + t('还没有服务。先在上方 ① 选一个服务商，粘贴 Key。', 'No services yet. Pick a provider in step ① above and paste your key.') +
        '<br><button class="btn small" id="svcImportBtn" style="margin-top:10px">' + t('从其他电脑导入…', 'Import from another computer…') + '</button></div>'
    } else {
      var list = visibleServices()
      if (!list.length) {
        html = '<div class="empty">' + t('没有匹配的服务。', 'No matching services.') +
          '<br><button class="btn small" id="svcClearBtn" style="margin-top:10px">' + t('清空搜索与过滤条件', 'Clear search and filters') + '</button></div>'
      } else {
        var arOn = !!(view.gateway && view.gateway.autoRoute && view.gateway.autoRoute.on)
        // 计数行：搜索/过滤激活时展示 N/M 与一键清除
        var countHtml = toolbarActive
          ? '<div class="svccount"><span>' + list.length + ' / ' + view.services.length + t(' 个服务', ' services') + '</span><button class="btn small" id="svcClearBtn">' + t('清除条件', 'Clear filters') + '</button></div>'
          : ''
        // 折叠切片：默认只渲染前 N 个；使用中的服务即便排序靠后也强制保留（收起视图必须能切换当前服务）；
        // 搜索/过滤激活时绕过折叠——命中结果必须全量可见，藏在「显示全部」后面等于没搜到
        var slice = list, moreHtml = ''
        if (!toolbarActive && list.length > SVC_COLLAPSE_N) {
          if (svcExpanded) {
            moreHtml = '<div class="listmore"><button class="btn small" id="svcMore">' + t('收起', 'Collapse') + '</button></div>'
          } else {
            slice = list.slice(0, SVC_COLLAPSE_N)
            var curSvc = null
            list.forEach(function (s) { if (s.inUse) curSvc = s })
            if (curSvc && slice.indexOf(curSvc) < 0) slice = slice.concat([curSvc])
            moreHtml = '<div class="listmore"><button class="btn small" id="svcMore">' + t('显示全部 ', 'Show all ') + list.length + t(' 个服务', ' services') + '</button></div>'
          }
        }
        html = countHtml + slice.map(function (s) {
      var useBtn = s.inUse
        ? '<span class="pill ok">' + t('正在使用', 'In use') + '</span>'
        : '<button class="btn small primary" data-use="' + esc(s.id) + '">' + t('应用', 'Apply') + '</button>'
      return '<div class="service' + (s.inUse ? ' cur' : '') + '">' +
        '<div class="info"><span class="name" title="' + esc(s.base_url) + '">' + svcHighlightName(s.label, tokens) + '</span><br>' +
        '<span class="meta">' + t('默认 ', 'Default ') + esc(s.defaultModel || t('未设置', 'not set')) +
        // 延迟文本由 pollLive 定向填充（lastMs 每请求易变，不进 overview 主载荷），render 后补一次当前值；
        // 悬浮说明补口径（流式≈首包，非流式≈生成时长，diag-modal-probe-ui）
        '<span data-svcms="' + esc(s.id) + '" title="' + esc(t('该服务最近一次成功请求的响应耗时（流式≈首包延迟；非流式≈生成时长）。', 'Latency of the last successful request (streaming ≈ time to first chunk; non-streaming ≈ full generation).')) + '"></span> · ' + s.modelsCount + t(' 个模型', ' models') +
        (s.hasKey ? '' : ' · <b class="hint-warn">' + t('Key 未设置', 'key not set') + '</b>') + (s.usedBy && s.usedBy.length ? t(' · 被 <b>', ' · used by <b>') + esc(s.usedBy.join(t('、', ', '))) + t('</b> 使用', '</b>') : '') +
        (s.down && arOn ? ' <span class="pill err" title="' + t('故障熔断中，自动路由会避开该服务，探活恢复后自动回归', 'Down (circuit open); auto route avoids it and brings it back once probes recover') + '">' + t('熔断中', 'down') + '</span>' : '') +
        (s.enabled === false ? ' <span class="pill dim" title="' + t('手动下线，不参与自动路由', 'Manually disabled; excluded from auto route') + '">' + t('已下线', 'offline') + '</span>' : '') +
        verdictBadgeHtml(s.id) +
        // 用量徽标槽位（usage.ts usageBadgeSlotHtml）：pollLive 定向填充今日 tokens+花费，
        // 点击开该服务按模型的用量弹层——同 data-svcms 槽位配方，易变数据不进 overview 主载荷
        usageBadgeSlotHtml(s.id) +
        '</span></div>' +
        '<button class="btn small" data-diag="' + esc(s.id) + '" data-i18n-title="服务健康与诊断：延迟快照、当前结论、连通性测试与探针||Service health and diagnostics: latency snapshot, current verdicts, connectivity tests and probes" title="服务健康与诊断：延迟快照、当前结论、连通性测试与探针">' + t('诊断', 'Diagnose') + '</button>' +
        '<button class="btn small" data-edit="' + esc(s.id) + '">' + t('编辑', 'Edit') + '</button>' +
        '<button class="btn small ghost-danger" data-del="' + esc(s.id) + '">' + t('删除', 'Delete') + '</button>' +
        '<span class="rt">' + useBtn + '</span></div>'
    }).join('') + moreHtml
      }
    }
    // 内容没变就跳过重建：5s/15s 轮询与防抖后的重复渲染不再整列表 innerHTML 重写 + 全量按钮重绑
    // （延迟/用量槽位也不必回填——span 未被重建，pollLive 仍会按签名刷新）
    if (html === svcLastHtml) return
    svcLastHtml = html
    el.innerHTML = html

    if (liveUsage) updateSvcLatency() // 重绘重建了延迟 span，用当前实时值立即回填（不等下一轮 pollLive）
    if (liveUsage) updateSvcUsage() // 重绘重建了用量槽位 span，同上立即回填今日 tokens+花费

    var ib = document.getElementById('svcImportBtn')
    if (ib) ib.onclick = openImportOverlay
    var clearBtn = document.getElementById('svcClearBtn')
    if (clearBtn) clearBtn.onclick = resetSvcToolbar
    var moreBtn = document.getElementById('svcMore')
    if (moreBtn) moreBtn.onclick = function () { svcExpanded = !svcExpanded; saveSvcToolbar(); renderServices() }
    document.querySelectorAll('[data-use]').forEach(function (b) {
      b.onclick = function () {
        var id = b.getAttribute('data-use')
        // 点击即切换，不再弹确认：跟随全局的客户端随之改用新服务（服务卡上「被 N 个客户端使用」本就可见），
        // 受影响客户端数并入成功 toast
        var affectedN = view.clients.filter(function (c) { return c.attached && c.followsActive }).length
        b.disabled = true
        api('/switch', { method: 'POST', body: JSON.stringify({ service: id }) })
          .then(function (r) {
            var extra = (r && r.refreshed && r.refreshed.length)
              ? t('（dsh 等客户端的模型列表已同步重写，重启对应客户端生效）', ' (model lists of dsh-like clients rewritten; restart them to take effect)')
              : ''
            if (affectedN) extra += (extra ? '；' : '') + affectedN + t(' 个跟随全局的客户端已随之切换', ' client(s) following the global route switched along')
            toast('✓ ' + t('已切换，新请求立即生效', 'Switched; new requests take effect immediately') + extra, true)
            return load()
          })
          .catch(function (e) { toast(t('切换失败：', 'Switch failed: ') + e.message, false); b.disabled = false })
      }
    })
    // 服务健康·诊断统一弹层（diag-modal-probe-ui）：卡片「诊断」按钮与健康徽标（data-probehist）
    // 双入口，openDiag 按 section 落对应区块；与 data-use 同款 render 后重绑（5s/15s 轮询会整卡重建）
    document.querySelectorAll('[data-diag]').forEach(function (b) {
      b.onclick = function () { openDiag(b.getAttribute('data-diag'), 'actions') }
    })
    document.querySelectorAll('[data-probehist]').forEach(function (b) {
      b.onclick = function () { openDiag(b.getAttribute('data-probehist'), 'health') }
    })
    document.querySelectorAll('[data-edit]').forEach(function (b) {
      b.onclick = function () { openEdit(b.getAttribute('data-edit')) }
    })
    document.querySelectorAll('[data-del]').forEach(function (b) {
      b.onclick = function () {
        var id = b.getAttribute('data-del')
        var row = b.closest('.service')
        var name = row ? row.querySelector('.name').textContent : id
        confirmModal(t('删除服务', 'Delete service'), [t('将删除「', 'This deletes "') + name + t('」及其引用的路由、已保存的 Key，不可撤销。', '" plus its routes and saved key. Cannot be undone.')], t('删除', 'Delete'), function () {
          api('/service/delete', { method: 'POST', body: JSON.stringify({ provider: id }) })
            .then(function () { toast('✓ ' + t('已删除服务', 'Service deleted'), true); return load() })
            .catch(function (e) { toast(t('删除失败：', 'Delete failed: ') + e.message, false) })
        })
      }
    })
  }

  // 搜索输入：150ms 防抖批量渲染（每键全量重建既浪费也在轮询窗口内抖动）；Enter/Esc 立即生效
  var svcQTimer = null
  $('#svcQ').addEventListener('input', function () {
    var v = this.value
    clearTimeout(svcQTimer)
    svcQTimer = setTimeout(function () { svcQ = v; saveSvcToolbar(); renderServices() }, 150)
  })
  $('#svcQ').addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== 'Escape') return
    clearTimeout(svcQTimer)
    if (e.key === 'Escape') { svcQ = ''; this.value = '' } else { svcQ = this.value }
    saveSvcToolbar()
    renderServices()
  })
  // 状态行开关（pillSwitch；视觉=原 pill，布局/顺序不变）
  // 自动路由：主体点击切换；失败回弹并提示（busy 期组件防连点）
  var autoRouteApi = pillSwitch('autoRoutePill', {
    label: function () { return t('自动路由', 'Auto route') },
    onToggle: function (next, pill) {
      pill.set({ busy: true })
      api('/auto-route', { method: 'POST', body: JSON.stringify({ enabled: next }) })
        .then(function () { pill.set({ busy: false, on: next }); return load() })
        .catch(function (e) { pill.set({ busy: false, on: !next }); toast(t('切换自动路由失败：', 'Failed to toggle auto route: ') + e.message, false) })
    },
  })
  // 临时故障切备用（原「限流(429)/网关错误(503) 切备用」勾选收编；429 限流 / 503 服务不可用同属瞬时故障）
  var errApi = pillSwitch('errPill', {
    label: function () { return t('临时故障切备用', 'Failover on transient errors') },
    onToggle: function (next, pill) {
      pill.set({ busy: true })
      api('/auto-route', { method: 'POST', body: JSON.stringify({ failoverOn429: next }) })
        .then(function () { pill.set({ busy: false, on: next }); return load() })
        .catch(function (e) { pill.set({ busy: false, on: !next }); toast(t('切换失败：', 'Switch failed: ') + e.message, false) })
    },
  })
  // 自动备用链：手动链优先，没配/不够时自动把已启用服务补进切换候选（模型名透传，网关不改模型）
  var fbApi = pillSwitch('fbPill', {
    label: function () { return t('自动备用链', 'Auto fallback chain') },
    onToggle: function (next, pill) {
      pill.set({ busy: true })
      api('/auto-route', { method: 'POST', body: JSON.stringify({ autoFallback: next }) })
        .then(function () { pill.set({ busy: false, on: next }); return load() })
        .catch(function (e) { pill.set({ busy: false, on: !next }); toast(t('切换失败：', 'Switch failed: ') + e.message, false) })
    },
  })
  // 开机自启：轮询重绘与回调共用同一 setter（只等 load() 会让开关在 toast 之后回灌旧值）
  function applyAsPill(on) { if (asApi) asApi.set({ on: !!on }) }
  var asApi = pillSwitch('asPill', {
    label: function () { return t('开机自启', 'Autostart') },
    onToggle: function (next, pill) {
      var asOn = !!(view.gateway && view.gateway.autostart && view.gateway.autostart.installed)
      pill.set({ busy: true })
      api('/autostart', { method: 'POST', body: JSON.stringify({ enabled: next }) })
        .then(function (r) {
          // 用 POST 响应即时更新（与手机远程同款）；overview 有 2s TTL 缓存
          pill.set({ busy: false, on: !!r.installed })
          toast(r.installed ? t('已开启开机自启：下次登录自动启动网关', 'Autostart enabled: the gateway starts at next login') : t('已关闭开机自启', 'Autostart disabled'), true)
          return load()
        })
        .catch(function (e) {
          pill.set({ busy: false, on: asOn })
          toast(t('设置开机自启失败：', 'Failed to set autostart: ') + e.message, false)
        })
    },
  })

  // 手机远程（LAN 简版控制台）：主体=开关，caret=收起/展开二维码面板（不停服务）
  var lanPanel = document.getElementById('lanPanel')
  var lanOn = false // 当前 LAN 开关态（render 轮询重绘与 loadLanStatus、开关回调共用一份）
  function applyLanPill(on) { lanOn = !!on; if (lanApi) lanApi.set({ on: lanOn }) }
  var lanApi = pillSwitch('lanPill', {
    label: function () { return t('手机远程', 'Mobile console') },
    panel: function () { return lanPanel },
    onToggle: function (next, pill) {
      pill.set({ busy: true })
      api('/lan', { method: 'POST', body: JSON.stringify({ enabled: next }) })
        .then(function (r) {
          if (r && r.ok === false) throw new Error(r.error || '')
          lanPanel.hidden = !r.enabled // 先定面板再刷开关，caret 朝向才与面板一致
          lanOn = !!r.enabled
          pill.set({ busy: false, on: !!r.enabled, open: !!r.enabled })
          if (r.enabled) loadLanStatus()
          toast(r.enabled ? t('已开启：手机连同一 Wi-Fi 后扫码进入', 'Enabled: phone on the same Wi-Fi, scan the QR to enter') : t('已关闭：手机端页面立即失效', 'Disabled: the mobile page stops immediately'), true)
          return load()
        })
        .catch(function (e) {
          pill.set({ busy: false, on: lanOn })
          toast(t('设置手机远程失败：', 'Failed to set mobile console: ') + e.message, false)
          loadLanStatus()
        })
    },
  })
  function loadLanStatus() {
    api('/lan').then(function (r) {
      var qr = document.getElementById('lanQr')
      var url = document.getElementById('lanUrl')
      var alt = document.getElementById('lanAlt')
      var altUrls = document.getElementById('lanAltUrls')
      var winHint = document.getElementById('lanWinHint')
      var fwHint = document.getElementById('lanFwHint')
      var fwBtn = document.getElementById('lanFwBtn')
      applyLanPill(r.enabled)
      if (winHint) winHint.hidden = r.platform !== 'win32'
      // Windows 防火墙未放行（r.firewall='missing' 且平台为 win）：警示 + 一键放行；ok/unknown/非 win 一律隐藏
      if (fwHint) fwHint.hidden = r.platform !== 'win32' || r.firewall !== 'missing'
      if (fwBtn && !fwBtn.onclick) fwBtn.onclick = function () { fixFirewall(fwBtn) }
      if (r.enabled && r.qrcode) {
        qr.innerHTML = r.qrcode
        url.textContent = (r.urls && r.urls[0]) || ''
        url.onclick = function () { if (url.textContent) copyText(url.textContent, function () { toast(t('已复制', 'Copied'), true) }) }
        // 其余候选地址（服务器已按「手机最可能连上」排序）：主地址不通就换一条，省得用户去猜哪块网卡是物理网卡
        var rest = (r.urls || []).slice(1)
        altUrls.innerHTML = rest.map(function (u) { return '<p class="sharealt">' + esc(u) + '</p>' }).join('')
        Array.prototype.forEach.call(altUrls.querySelectorAll('.sharealt'), function (el) {
          el.onclick = function () { copyText(el.textContent, function () { toast(t('已复制', 'Copied'), true) }) }
        })
        alt.hidden = !rest.length
      } else {
        alt.hidden = true
        altUrls.innerHTML = ''
        qr.innerHTML = '<p class="empty">' + t('未开启', 'Off') + '</p>'
        url.textContent = ''
        url.onclick = null
      }
    }).catch(function (e) { toast(t('获取手机远程状态失败：', 'Failed to load mobile console status: ') + e.message, false) })
  }
  // Windows 防火墙一键放行：UAC 提权写规则（用户点一次系统确认），完成后重查翻转警示显隐。
  // 等待期最长可达 UAC 停留时长，timeoutMs 放宽到 120s（默认 8s 必超时——P14 同款坑）
  function fixFirewall(btn) {
    if (btn.disabled) return
    btn.disabled = true
    var old = btn.textContent
    btn.textContent = t('放行中…', 'Allowing…')
    api('/lan/firewall-fix', { method: 'POST', timeoutMs: 120000 })
      .then(function () { toast(t('已放行：附近电脑与手机现在可以连上本机', 'Allowed: nearby computers and phones can now reach this machine'), true) })
      .catch(function (e) { toast(t('未放行：', 'Not allowed: ') + e.message, false) })
      .then(function () {
        btn.disabled = false
        btn.textContent = old
        loadLanStatus()
      })
  }
  loadLanStatus() // 初始开关状态（开/关一眼可见）

  // 定时：主体=启用定时切换（原面板内勾选提到 pill），caret=展开/收起时段面板
`
