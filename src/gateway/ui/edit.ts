/**
 * Web 控制台 · edit.ts —— 由单文件 ui.ts 按域拆分（T04 Phase 1，行为零变化）。
 * UI_JS_EDIT：编辑弹层：端点/模型/回退块工厂、校验与 openEdit/closeEdit
 * 片段为模板字面量源文本：ui.ts 按原次序拼装后与拆分前逐字节一致；勿改动片段内换行/转义/次序。
 */
export const UI_JS_EDIT = `  var editing = null
  var knownModels = {} // 填模型名时自动补上下文/输出的兜底总表（内置小表 ∪ models.dev 目录懒加载）
  var catalogTable = {} // models.dev 目录大表（/_modeldock/model-catalog 懒加载一次，不进 overview 轮询）
  // PERF-23：弹层行渲染上限——数百模型的供应商一次性 innerHTML 数千节点 + 勾选全表扫。
  // 初始只渲染前 RENDER_CAP 行，「显示全部」展开；未渲染尾部在 rowsArray/collect 按载入值
  // 透传（用户看不到的行不丢数据）；搜索 / 全选时自动展开（语义=全表）。
  var RENDER_CAP = 200

  function bindKeyToggle(inputId, btnId, revealSaved) {
    var input = document.getElementById(inputId)
    var btn = document.getElementById(btnId)
    if (!input || !btn) return
    var setShown = function (shown) {
      input.type = shown ? 'text' : 'password'
      btn.innerHTML = icon(shown ? 'eye-off' : 'eye', 14)
      btn.title = shown ? t('隐藏明文', 'Hide plaintext') : t('显示明文', 'Show plaintext')
    }
    btn.onclick = function () {
      var show = input.type === 'password'
      if (show && revealSaved && input.value === '') {
        // 字段为空 = 服务端没有回传已保存的 Key：点眼睛按需取一次明文填入，供查看/拷贝
        btn.disabled = true
        revealSaved(function (ok) {
          btn.disabled = false
          if (!ok) return
          setShown(true)
          try { input.select() } catch (e) { /* 选中失败不影响显示 */ }
        })
        return
      }
      setShown(show)
    }
  }
  bindKeyToggle('efKey', 'efKeyToggle', function (done) {
    // 编辑壳的提示槽就在左下角：可见 Key 失败别用 toast（会被弹层磨砂遮罩糊住）
    var msg = testlineWriter('efMsg')
    // 二次确认：明文 Key 一旦显示可被截屏/肩窥；揭示动作本身也会记入审计日志
    if (!window.confirm(t('显示已保存的明文 Key？该操作会记入审计日志', 'Show the saved key in plaintext? This action is recorded in the audit log'))) { done(false); return }
    api('/service/reveal-key', { method: 'POST', body: JSON.stringify({ id: editing }) })
      .then(function (r) {
        if (r && r.key) { $('#efKey').value = r.key; done(true) }
        else { msg(t('未能读取已保存的 Key（可能未设置，或系统安全后端拒绝访问）', 'Could not read the saved key (not set, or the OS secure backend refused)'), 'err'); done(false) }
      })
      .catch(function (e) { msg(t('读取 Key 失败：', 'Failed to read key: ') + e.message, 'err'); done(false) })
  })
  bindKeyToggle('afKey', 'afKeyToggle')
  bindKeyToggle('pkgPw', 'pkgPwToggle')

  // 服务表单公共块（添加/编辑两壳共用的一份实现）
  // 三个块：端点(EndpointBlock) / 模型目录+拉取面板(ModelBlock) / 故障切换顺序(FallbackBlock)。
  // HTML 由块生成：文案带 data-i18n（applyLang 的全局扫描会随语言切换刷新），生成时 applyI18nTree 立即生效；
  // 事件全部委托在块根上，load() 重写 innerHTML 不丢监听。两壳各自实例化（id 前缀 ef*/af*），
  // 壳只保留真正差异：装载来源（预设/已有服务）、Key 语义、提交端点。
  function applyI18nTree(root) {
    Array.prototype.forEach.call(root.querySelectorAll('[data-i18n]'), function (el) { setI18nText(el, i18nPick(el.getAttribute('data-i18n'))) })
    Array.prototype.forEach.call(root.querySelectorAll('[data-i18n-ph]'), function (el) { el.setAttribute('placeholder', i18nPick(el.getAttribute('data-i18n-ph'))) })
    Array.prototype.forEach.call(root.querySelectorAll('[data-i18n-title]'), function (el) { el.setAttribute('title', i18nPick(el.getAttribute('data-i18n-title'))) })
    Array.prototype.forEach.call(root.querySelectorAll('[data-i18n-tip]'), function (el) { el.setAttribute('data-tip', i18nPick(el.getAttribute('data-i18n-tip'))) })
    Array.prototype.forEach.call(root.querySelectorAll('[data-i18n-aria]'), function (el) { el.setAttribute('aria-label', i18nPick(el.getAttribute('data-i18n-aria'))) })
  }
  // tokens 输入解析：容忍千分位逗号 / 空格 / 下划线（如 200,000 或 128 000）；数字可带单位——
  // K/M/G 按 1024 进制（大小写不限、尾缀可带 b，如 1M、128k、0.5M），「万」按 10 进制（如 8万），
  // 与内置预设口径一致（128K=131072、1M=1048576、200K=204800）。纯数字原样；空返回 null；
  // 非法或结果非整数（如 0.1K=102.4）返回 NaN（保存时标红提示）。
  // 注意：UI_HTML 是 JS 模板字符串，正则里的反斜杠必须双写（\\d、\\s），
  // 否则会被当转义序列吞掉（\d→d、\s→s），导致前端校验静默失效。
  function parseTokens(s) {
    s = String(s == null ? '' : s).trim().replace(/[,\\s_]/g, '')
    if (s === '') return null
    if (/^\\d+$/.test(s)) return Number(s)
    var mm = /^(\\d+(?:\\.\\d+)?)([kmg])b?$/i.exec(s)
    var n = mm
      ? parseFloat(mm[1]) * { k: 1024, m: 1048576, g: 1073741824 }[mm[2].toLowerCase()]
      : (mm = /^(\\d+(?:\\.\\d+)?)万$/.exec(s)) ? parseFloat(mm[1]) * 10000
        : NaN
    return n % 1 === 0 ? n : NaN
  }
  // 紧凑回显（round-trip 安全）：整除 1M / 1K 才转单位形式（1048576→1M、131072→128K、204800→200K），
  // 不整除（如 qwen 的 1000000）保持原数字；parseTokens 能原样解析回来，存盘值始终是纯数字 tokens。
  // 入参也接行内透传的字符串（数字串转紧凑、非数字串原样返回），重复归一幂等
  function fmtCompact(n) {
    if (typeof n === 'string' && n.trim() !== '') {
      var v = parseTokens(n)
      if (v === null || v !== v) return n
      n = v
    }
    if (typeof n !== 'number' || !isFinite(n) || n <= 0) return n == null ? '' : String(n)
    if (n % 1048576 === 0) return (n / 1048576) + 'M'
    if (n % 1024 === 0) return (n / 1024) + 'K'
    return String(n)
  }
  // 常用值快捷 chips（添加行正下方一条 .mquick，添加/编辑两壳共用本块）：单组降序、不分上下文/
  // 最大输出，点击填入最后聚焦的数值框，没有聚焦记录或引用已随重绘失效时回落添加行上下文框。
  // chip 是动作按钮（点完即走），不挂 .active、不带选中态；取值即按钮文本（parseTokens 认识的单位形式）
  function qchipsHtml(attr, vals) {
    var out = ''
    for (var i = 0; i < vals.length; i++) out += '<button type="button" class="chip" data-' + attr + '="' + vals[i] + '">' + vals[i] + '</button>'
    return out
  }

  function createEndpointBlock(hostId, prefix) {
    var root = document.getElementById(hostId)
    var st = { docsHtml: '' }
    var gid = function (s) { return prefix + s }
    function html() {
      // 三协议各一行、预设与自定义同构：厂商支持哪个就填哪行，不再有「默认协议」下拉；
      // 哪行落 base_url 由 collect 推导（anthropic > openai > responses），对用户不可见
      return '<div class="egrid">' +
        '<label><span data-i18n="显示名称||Display name">显示名称</span><input type="text" id="' + gid('Name') + '"></label>' +
        '<label><span data-i18n="Anthropic 接口||Anthropic endpoint">Anthropic 接口</span><input type="text" id="' + gid('EndAnthropic') + '" data-i18n-ph="照抄厂商文档，留空 = 不用||copy from vendor docs, empty = unused" placeholder="照抄厂商文档，留空 = 不用"></label>' +
        '</div>' +
        '<div class="egrid">' +
        '<label><span data-i18n="OpenAI 接口 (/v1)||OpenAI endpoint (/v1)">OpenAI 接口 (/v1)</span><input type="text" id="' + gid('EndOpenai') + '" data-i18n-ph="照抄厂商文档，留空 = 不用||copy from vendor docs, empty = unused" placeholder="照抄厂商文档，留空 = 不用"></label>' +
        '<label><span data-i18n="Responses 接口 (/responses)||Responses endpoint (/responses)">Responses 接口 (/responses)</span><input type="text" id="' + gid('EndResponses') + '" data-i18n-ph="照抄厂商文档，留空 = 不用||copy from vendor docs, empty = unused" placeholder="照抄厂商文档，留空 = 不用"></label>' +
        '</div>' +
        '<p class="desc-sm"><span data-i18n="厂商支持哪个协议就填哪行（至少一行）；地址末尾的 /v1、/v3 是厂商自定的版本号，照抄厂商文档即可；Codex 只认 Responses。||Fill in the rows for the protocols your vendor supports (at least one); /v1 and /v3 suffixes are vendor-defined API versions — copy from the docs; Codex speaks Responses only.">厂商支持哪个协议就填哪行（至少一行）；地址末尾的 /v1、/v3 是厂商自定的版本号，照抄厂商文档即可；Codex 只认 Responses。</span>' + (st.docsHtml ? ' ' + st.docsHtml : '') + '</p>'
    }
    function load(o) {
      // o = { name, namePlaceholder, baseUrl, protocol, endpoints, docsHtml }
      st.docsHtml = o.docsHtml || ''
      root.innerHTML = html()
      var nameEl = $('#' + gid('Name'))
      nameEl.value = o.name || ''
      // 占位符随场景变化（预设=留空用厂商默认名；自定义=起名示例），带 data-i18n-ph 让语言切换跟随
      if (o.namePlaceholder) { nameEl.setAttribute('placeholder', i18nPick(o.namePlaceholder)); nameEl.setAttribute('data-i18n-ph', o.namePlaceholder) }
      // 三行协议地址：endpoints 优先，默认协议那行回落 base_url（base_url 即默认协议端点）。
      // 刻意不做厂商预设回填：空行 = 用户显式不用该协议（尤其编辑场景，回填会让删掉的地址复活）
      var proto = o.protocol || 'openai'
      var ep = o.endpoints || {}
      var rows = {
        anthropic: ep.anthropic || (proto === 'anthropic' ? o.baseUrl || '' : ''),
        openai: ep.openai || (proto === 'openai' ? o.baseUrl || '' : ''),
        responses: ep.responses || (proto === 'responses' ? o.baseUrl || '' : ''),
      }
      $('#' + gid('EndAnthropic')).value = rows.anthropic
      $('#' + gid('EndOpenai')).value = rows.openai
      $('#' + gid('EndResponses')).value = rows.responses
      applyI18nTree(root)
    }
    function collect() {
      // 至少一行有值 → 默认协议取 anthropic > openai > responses 里第一个填写的（与本网关主力客户端同序）；
      // 默认协议那行落 base_url，其余填写的行进 endpoints（同一地址不重复存）
      var urls = {
        anthropic: $('#' + gid('EndAnthropic')).value.trim(),
        openai: $('#' + gid('EndOpenai')).value.trim(),
        responses: $('#' + gid('EndResponses')).value.trim(),
      }
      var protocol = urls.anthropic ? 'anthropic' : urls.openai ? 'openai' : 'responses'
      var endpoints = {}
      for (var k in urls) if (urls[k] && k !== protocol) endpoints[k] = urls[k]
      return { name: $('#' + gid('Name')).value.trim(), url: urls[protocol], protocol: protocol, endpoints: endpoints, urls: urls }
    }
    return { load: load, collect: collect, el: root }
  }

  // 视觉勾选框提示按状态分叉（取代 provider-probe-suite 任务 10 的行内「实测/目录」徽标：
  // 「目录」用户读不懂，且徽标作为第 7 个网格子项会挤破 .svcform .mrow 六列模板、把删除键挤到第二行）。
  // capability_source（实测|目录）由 overview 投影照常产出，UI 不再行内展示，只在 title 说明可信度：
  // 实测带探针时间；未实测给行动指引（可跑探针验证）。未实测分支不区分来源——配置显式值/内置表/models.dev
  // 在数据层同值，UI 不假装能分清。
  function probeWhen(at) {
    var mins = at ? Math.max(0, Math.round((Date.now() - at) / 60000)) : null
    return mins == null ? '' : (mins >= 60 ? Math.floor(mins / 60) + t(' 小时前', 'h ago') : mins + t(' 分钟前', 'm ago'))
  }
  function visionTip(m) {
    var vision = (m.capabilities || []).indexOf('vision') >= 0
    if (m.capability_source === '实测') {
      var when = probeWhen(m.capability_at) || '-'
      if (vision) return t('该模型支持图片输入，接入客户端会据此声明（探针实测于 {when}）', 'This model accepts image input; attached clients are told so (probe-measured {when})', { when: when })
      return t('探针实测：该模型不支持图片输入（{when}）', 'Probe-measured: this model does not accept image input ({when})', { when: when })
    }
    if (vision) return t('该模型支持图片输入，接入客户端会据此声明（未经探针实测，可跑探针验证）', 'This model accepts image input; attached clients are told so (not probe-measured; run a probe to verify)')
    return t('勾选后接入客户端会声明支持图片输入', 'Check to declare image input to attached clients')
  }

  function createModelBlock(hostId, prefix, opts) {
    var root = document.getElementById(hostId)
    // dirty=用户动过模型目录（增删/改数/拉取填入）；defaultDirty=点过 ★ 或默认行被删。
    // 编辑保存只认 defaultDirty（旧行为）；添加保存认 dirty（未动过就不带 models，保留服务端预设合并+在线拉取）。
    // modelAll/fetchModels = 渲染上限（RENDER_CAP）下的全量数据；*Expanded=「显示全部」是否已展开。
    var st = { defaultModel: '', defaultDirty: false, dirty: false, modelAll: [], modelExpanded: false, fetchModels: [], fetchExpanded: false, lastNum: null }
    var gid = function (s) { return prefix + s }
    var clearArmT = null
    var fpIO = null
    function rowsHost() { return document.getElementById(gid('ModelRows')) }
    // 快捷条 chips 的填入目标：最后聚焦的数值框（上下文/最大输出不分列，值对两框都成立）；
    // 引用已随 renderRows/load 重绘失效（isConnected=false）或从未聚焦过时，回落添加行上下文框
    function lastNumTarget() {
      if (st.lastNum && st.lastNum.isConnected) return st.lastNum
      return document.getElementById(gid('NewCtx'))
    }
    function rowHtml(m) {
      var vision = (m.capabilities || []).indexOf('vision') >= 0
      // 显示名副行：仅当存在且与 ID 不同（忽略大小写/空格）才渲染，避免同一字符串出现两遍
      var dn = m.display_name && String(m.display_name).trim().toLowerCase() !== String(m.id).trim().toLowerCase() ? String(m.display_name).trim() : ''
      return '<div class="mrow">' +
        '<button class="def' + (m.id === st.defaultModel ? ' on' : '') + '" type="button" title="' + t('设为默认', 'Set as default') + '" data-mid="' + esc(m.id) + '">' + icon('star', 13) + '</button>' +
        '<div class="midwrap"><span class="mid" title="' + esc(m.id) + '">' + esc(m.id) + '</span>' + (dn ? '<span class="msub" title="' + esc(dn) + '">' + esc(dn) + '</span>' : '') + '</div>' +
        '<input type="text" inputmode="numeric" data-f="context_window" value="' + (m.context_window == null ? '' : esc(fmtCompact(m.context_window))) + '" placeholder="' + t('未知', 'unknown') + '">' +
        '<input type="text" inputmode="numeric" data-f="max_output" value="' + (m.max_output == null ? '' : esc(fmtCompact(m.max_output))) + '" placeholder="' + t('未知', 'unknown') + '">' +
        '<input type="checkbox" class="vpick" data-f="vision"' + (vision ? ' checked' : '') + ' title="' + esc(visionTip(m)) + '">' +
        '<button class="del" type="button" title="' + t('删除该模型', 'Delete this model') + '">' + icon('close', 12) + '</button></div>'
    }
    // PERF-23：「显示全部」条同步（零新样式：btn.small + 计数 span；expanded 或总量
    // 不超上限时隐藏）。span 文案动态置 t()（带总数），语言切换后下一次 sync 刷新。
    function syncMore(wrapId, nId, expanded, total) {
      var wrap = document.getElementById(gid(wrapId))
      if (!wrap) return
      var need = !expanded && total > RENDER_CAP
      wrap.hidden = !need
      if (need) {
        var n = document.getElementById(gid(nId))
        if (n) n.textContent = t('已渲染前 ', 'Showing first ') + RENDER_CAP + ' / ' + total + t(' 条', '')
      }
    }
    function renderRows(models, forceAll) {
      var el = rowsHost()
      st.modelAll = models || []
      if (forceAll) st.modelExpanded = true
      var total = st.modelAll.length
      var expanded = st.modelExpanded || total <= RENDER_CAP
      st.modelExpanded = expanded
      // 清空按钮随行数启停；× 删到 0 不走 renderRows，由 onClearAll 空表守卫兜底
      var cbtn = document.getElementById(gid('ClearAll'))
      if (cbtn) cbtn.disabled = !total
      if (!total) {
        el.innerHTML = '<div class="mempty">' + t('暂无模型。在下方输入模型 ID 添加；保存后即可在「测速」和新建路由时使用。', 'No models yet. Add a model ID below; saved models appear in speed tests and new routes.') + '</div>'
        syncMore('ModelMoreWrap', 'ModelMoreN', true, 0)
        return
      }
      el.innerHTML = (expanded ? st.modelAll : st.modelAll.slice(0, RENDER_CAP)).map(rowHtml).join('')
      syncMore('ModelMoreWrap', 'ModelMoreN', expanded, total)
    }
    // 拉取面板吸头的吸附态哨兵（补条开关）：哨兵滚出视口顶 = 吸头已贴住滚动容器顶，
    // 切 .stuck 让 CSS 向上画不透明补条盖缝；滚回视口即摘除。环境无 IntersectionObserver
    // （旧内核/happy-dom）静默跳过，仅少「补条」不减功能
    function watchFetchSticky() {
      if (fpIO) { fpIO.disconnect(); fpIO = null }
      var sent = root.querySelector('.fsent')
      var stick = root.querySelector('.fpstick')
      if (!sent || !stick || typeof IntersectionObserver === 'undefined') return
      fpIO = new IntersectionObserver(function (entries) {
        var e = entries[entries.length - 1]
        if (e) stick.classList.toggle('stuck', !e.isIntersecting)
      })
      fpIO.observe(sent)
    }
    function load(models, defaultModel) {
      disarmClear()
      st.defaultModel = defaultModel || ''
      st.defaultDirty = false
      st.dirty = false
      st.modelExpanded = false
      st.fetchExpanded = false
      root.innerHTML = html()
      renderRows(models || [])
      applyI18nTree(root)
      watchFetchSticky()
    }
    function rowsArray() {
      var arr = []
      Array.prototype.forEach.call(root.querySelectorAll('#' + gid('ModelRows') + ' .mrow'), function (row) {
        var mid = row.querySelector('.mid').textContent.trim()
        if (!mid) return
        // 上下文/输出保留输入框原文（可为空字符串），回显原样、保存时才统一解析校验
        // 显示名随行携带：拉取填入等重绘路径把 arr 回传 rowHtml 时副行不丢
        // capabilities 随行带出：差异比较与展开重绘不再回头读 DOM 行（未渲染行无 DOM）
        var vp = row.querySelector('[data-f="vision"]')
        var sub = row.querySelector('.msub')
        arr.push({
          id: mid,
          context_window: row.querySelector('[data-f="context_window"]').value.trim(),
          max_output: row.querySelector('[data-f="max_output"]').value.trim(),
          display_name: sub ? sub.textContent.trim() : '',
          capabilities: vp && vp.checked ? ['vision'] : [],
        })
      })
      // PERF-23 渲染上限下的未渲染尾部按载入值透传：用户看不到的行不参与编辑、
      // 不因截断在保存/差异比较时丢数据；展开后回归 DOM 权威
      if (!st.modelExpanded) {
        var seen = {}
        arr.forEach(function (m) { seen[m.id] = true })
        st.modelAll.forEach(function (m) {
          if (!seen[m.id]) {
            seen[m.id] = true
            arr.push({
              id: m.id,
              context_window: m.context_window == null ? '' : m.context_window,
              max_output: m.max_output == null ? '' : m.max_output,
              display_name: m.display_name || '',
              capabilities: m.capabilities || [],
            })
          }
        })
      }
      return arr
    }
    function collect() {
      var out = {}
      var dup = false
      Array.prototype.forEach.call(root.querySelectorAll('#' + gid('ModelRows') + ' .mrow'), function (row) {
        var mid = row.querySelector('.mid').textContent.trim()
        if (!mid) return
        if (out[mid]) { dup = true; return }
        var rec = {}
        var ctx = parseTokens(row.querySelector('[data-f="context_window"]').value)
        var mo = parseTokens(row.querySelector('[data-f="max_output"]').value)
        if (ctx !== null) rec.context_window = ctx
        if (mo !== null) rec.max_output = mo
        // 视觉是可选能力：整列勾选状态即权威值（未勾=空数组，服务端据此清掉旧标记）
        var vp = row.querySelector('[data-f="vision"]')
        rec.capabilities = vp && vp.checked ? ['vision'] : []
        // 显示名只随副行走（渲染时已按「与 ID 不同」去重）；缺失不提交，服务端保留既有
        var dnEl = row.querySelector('.msub')
        if (dnEl && dnEl.textContent.trim()) rec.display_name = dnEl.textContent.trim()
        out[mid] = rec
      })
      // PERF-23 渲染上限：未渲染尾部按载入值透传（与 rowsArray 同口径），保存不丢模型；
      // 尾行用户不可编辑，载入原值即权威
      if (!st.modelExpanded) {
        st.modelAll.forEach(function (m) {
          if (out[m.id]) return
          var rec = {}
          if (m.context_window != null) rec.context_window = m.context_window
          if (m.max_output != null) rec.max_output = m.max_output
          rec.capabilities = m.capabilities || []
          if (m.display_name) rec.display_name = m.display_name
          out[m.id] = rec
        })
      }
      // 新增行：仅当输入框里的 id 尚未在列表中时才算新增；
      // 若已存在（含刚点“添加”后输入框残留同一 id 的情况）则跳过，避免误判重复
      var nid = $('#' + gid('NewId')).value.trim()
      if (nid && !out[nid]) {
        var rec2 = {}
        var ctx2 = parseTokens($('#' + gid('NewCtx')).value)
        var mo2 = parseTokens($('#' + gid('NewOut')).value)
        if (ctx2 !== null) rec2.context_window = ctx2
        if (mo2 !== null) rec2.max_output = mo2
        var nv = $('#' + gid('NewVision'))
        rec2.capabilities = nv && nv.checked ? ['vision'] : []
        out[nid] = rec2
      }
      return { models: out, dup: dup }
    }
    function syncDefButtons(mid) {
      root.querySelectorAll('.def').forEach(function (b) {
        var on = b.getAttribute('data-mid') === mid
        b.classList.toggle('on', on)
        b.innerHTML = icon('star', 13)
      })
    }
    function visibleFetchRows() {
      return Array.prototype.filter.call(root.querySelectorAll('#' + gid('FetchRows') + ' .frow'), function (row) {
        return row.style.display !== 'none'
      })
    }
    function syncFetchAll() {
      var rows = visibleFetchRows().filter(function (row) { return !row.querySelector('.fpick').disabled })
      var checked = rows.filter(function (row) { return row.querySelector('.fpick').checked })
      document.getElementById(gid('FetchAll')).checked = rows.length > 0 && checked.length === rows.length
      // PERF-23：已选计数（数百行时勾选状态在滚动区外不可见，给一行可扫读的反馈）
      var sel = document.getElementById(gid('FetchSel'))
      if (sel) sel.textContent = checked.length ? t('已选 ', 'Selected ') + checked.length : ''
    }
    function applyFetchFilter() {
      // 搜索 = 全表语义：截断态下先自动展开再过滤（否则搜不到未渲染尾部的模型）
      if (!st.fetchExpanded && st.fetchModels.length > RENDER_CAP) renderFetch(st.fetchModels, true)
      var q = document.getElementById(gid('FetchQ')).value.trim().toLowerCase()
      var visible = 0
      Array.prototype.forEach.call(root.querySelectorAll('#' + gid('FetchRows') + ' .frow'), function (row) {
        var mid = row.getAttribute('data-id') || ''
        var show = !q || mid.toLowerCase().indexOf(q) >= 0
        row.style.display = show ? '' : 'none'
        if (show) visible++
      })
      document.getElementById(gid('FetchEmpty')).hidden = visible > 0
      var total = root.querySelectorAll('#' + gid('FetchRows') + ' .frow').length
      document.getElementById(gid('FetchCount')).textContent = q ? visible + ' / ' + total : ''
      syncFetchAll()
    }
    // 拉取行与列表已有行的差异判定（口径）：上下文 / 最大输出按值比（都空算相同），
    // 视觉只在「拉取侧有、列表侧没勾」时算差异——上游多数不报能力，不能反推要清空用户已勾的。
    // （capabilities 读自 rowsArray 富化行：未渲染尾部无 DOM 行，状态随数据走）
    function diffRow(ex, m, vision) {
      var cw = m.context_window == null ? '' : String(m.context_window)
      var mo = m.max_output == null ? '' : String(m.max_output)
      if (String(ex.context_window || '') !== cw || String(ex.max_output || '') !== mo) return true
      return !!vision && (ex.capabilities || []).indexOf('vision') < 0
    }
    function renderFetch(models, forceAll) {
      var have = {}
      rowsArray().forEach(function (m) { have[m.id] = m })
      var all = models || []
      st.fetchModels = all
      if (forceAll) st.fetchExpanded = true
      var expanded = st.fetchExpanded || all.length <= RENDER_CAP
      st.fetchExpanded = expanded
      var shown = expanded ? all : all.slice(0, RENDER_CAP)
      var pickable = 0
      var rows = shown.map(function (m) {
        var ex = have[m.id]
        // 三态：新条目=默认勾选；已有且参数一致=「已有」禁用；已有但参数不同=「可更新」默认勾选
        var diff = ex ? diffRow(ex, m) : false
        var same = !!ex && !diff
        if (!same) pickable++
        var vision = (m.capabilities || []).indexOf('vision') >= 0
        // 去重规则同 rowHtml；名字存 data-display，「填入所选」随行带上
        var dn = m.display && String(m.display).trim().toLowerCase() !== String(m.id).trim().toLowerCase() ? String(m.display).trim() : ''
        var dis = same ? ' disabled' : ''
        return '<div class="mrow frow' + (same ? ' dis' : '') + '" data-id="' + esc(m.id) + '"' + (dn ? ' data-display="' + esc(dn) + '"' : '') + '>' +
          // title 文案经 esc() 且右引号不可省：英文文案含双引号，属性漏闭合会把整行后续标签吞进属性（曾致「已有」行 DOM 错乱）
          '<input type="checkbox" class="fpick"' + (same ? ' disabled title="' + esc(t('已在下方模型列表且参数一致，不重复填入', 'Already in the model list with the same numbers')) + '"' : ' checked' + (diff ? ' title="' + esc(t('点「填入所选」把拉取到的参数更新到下方该模型', 'Click "Fill selected" to update this model with the fetched numbers')) + '"' : '')) + '>' +
          '<div class="midwrap"><span class="mid" title="' + esc(m.id) + '">' + esc(m.id) + '</span>' + (dn ? '<span class="msub" title="' + esc(dn) + '">' + esc(dn) + '</span>' : '') + '</div>' +
          '<input type="text" inputmode="numeric" data-f="context_window" value="' + (m.context_window == null ? '' : esc(m.context_window)) + '" placeholder="' + t('未知', 'unknown') + '"' + dis + '>' +
          '<input type="text" inputmode="numeric" data-f="max_output" value="' + (m.max_output == null ? '' : esc(m.max_output)) + '" placeholder="' + t('未知', 'unknown') + '"' + dis + '>' +
          '<input type="checkbox" class="vpick" data-f="vision"' + (vision ? ' checked' : '') + dis + '>' +
          '<span class="ftag">' + (same ? t('已有', 'exists') : diff ? t('可更新', 'update') : '') + '</span></div>'
      }).join('')
      document.getElementById(gid('FetchRows')).innerHTML = rows || '<div class="mempty">' + t('未拉取到模型', 'No models fetched') + '</div>'
      document.getElementById(gid('FetchAll')).checked = pickable > 0 && pickable === shown.length
      syncMore('FetchMoreWrap', 'FetchMoreN', expanded, all.length)
    }
    // 填入语义：列表里没有的模型追加；已有的按拉取到的参数就地更新（勾选行即权威值，
    // 视觉列在行内可改；留空表示不覆盖，避免上游没给值时清掉用户手填的数字）
    function fillSelected() {
      var arr = rowsArray()
      var at = {}
      arr.forEach(function (m) { at[m.id] = m })
      var added = 0, updated = 0
      Array.prototype.forEach.call(root.querySelectorAll('#' + gid('FetchRows') + ' .frow'), function (row) {
        var cb = row.querySelector('.fpick')
        if (!cb || !cb.checked || cb.disabled) return
        var mid = row.getAttribute('data-id')
        if (!mid) return
        var cw = parseTokens(row.querySelector('[data-f="context_window"]').value)
        var mo = parseTokens(row.querySelector('[data-f="max_output"]').value)
        var vp = row.querySelector('[data-f="vision"]')
        var dn = row.getAttribute('data-display')
        var ex = at[mid]
        if (ex) {
          // 已有条目：拉取到的非空值覆盖，留空 = 保留既有值（不清空）；只有真的改了才计入「更新 N」
          var changed = false
          if (cw != null && !isNaN(cw) && String(cw) !== ex.context_window) { ex.context_window = cw; changed = true }
          if (mo != null && !isNaN(mo) && String(mo) !== ex.max_output) { ex.max_output = mo; changed = true }
          if (vp && vp.checked && (ex.capabilities || []).indexOf('vision') < 0) { ex.capabilities = ['vision']; changed = true }
          if (!ex.display_name && dn) ex.display_name = dn
          if (changed) updated++
          return
        }
        var rec = {
          id: mid,
          context_window: cw != null && !isNaN(cw) ? cw : null,
          max_output: mo != null && !isNaN(mo) ? mo : null,
          capabilities: vp && vp.checked ? ['vision'] : [],
        }
        if (dn) rec.display_name = dn
        arr.push(rec)
        at[mid] = rec
        added++
      })
      renderRows(arr)
      document.getElementById(gid('FetchPanel')).hidden = true
      st.dirty = true
      var parts = []
      if (added) parts.push(t('新增 ', 'Added ') + added + t(' 个', ''))
      if (updated) parts.push(t('更新 ', 'Updated ') + updated + t(' 个', ''))
      // 结果写弹层左下角的提示槽（.modal-foot 的 msg 槽）：弹层有毛玻璃遮罩，toast 会被糊住看不见
      if (parts.length) opts.msg(t('已 ', '') + parts.join(t('、', ', ')) + t('；点「保存」后生效', '; click "Save" to apply'), 'ok')
    }
    function doFetch(btn) {
      var ctx = opts.fetchCtx ? opts.fetchCtx() : null
      // 拉取面板/表单挂在弹层（或首用内联卡）里：失败一律写底栏就地提示槽——
      // 弹窗磨砂遮罩（z-modal）会糊掉全局 toast（z-toast），两个宿主的槽位都常驻可见（AGENTS 弹层提示归宿）
      var fail = function (text) { opts.msg(text, 'err') }
      if (!ctx || !ctx.baseUrl || !/^https?:\\/\\//i.test(ctx.baseUrl)) { fail(t('请先填写接口地址（http/https）再拉取模型', 'Fill in the base URL (http/https) before fetching models')); return }
      btn.disabled = true; btn.textContent = t('拉取中…', 'Fetching…')
      var body = { base_url: ctx.baseUrl, protocol: ctx.protocol || 'anthropic' }
      if (ctx.serviceId) body.id = ctx.serviceId
      if (ctx.key) body.key = ctx.key // 手输了 Key 就用手输的（可能正准备保存新 Key）
      api('/service/fetch-models', { method: 'POST', body: JSON.stringify(body), timeoutMs: 90000 })
        .then(function (r) {
          document.getElementById(gid('FetchQ')).value = '' // 重新拉取是新的列表，旧过滤词不再适用
          document.getElementById(gid('FetchCount')).textContent = ''
          renderFetch(r.models || [])
          var panel = document.getElementById(gid('FetchPanel'))
          panel.hidden = false
          opts.msg('') // 面板自带结果提示，清掉底栏上一次的报错
          $('#' + gid('FetchMsg')).textContent = r.from === 'known'
            ? t('在线拉取未成功，以下为该厂商已知模型；勾选需要的后点「填入所选」', 'Online fetch failed; these are known models for this vendor. Tick the ones you want, then click "Fill selected"')
            : t('共 ', 'Fetched ') + (r.models || []).length + t(' 个模型，勾选需要的后点「填入所选」（参数一致的自动跳过）', ' models. Tick the ones you want, then click "Fill selected" (entries with identical numbers are skipped)')
          panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        })
        .catch(function (e) { fail(t('拉取失败：', 'Fetch failed: ') + e.message) })
        .then(function () { btn.disabled = false; btn.textContent = t('拉取模型', 'Fetch models') })
    }
    // 清空=草稿操作（点「保存」才落盘，关弹层不保存即整体撤销），但误清后没有「只撤销清空」：
    // 要么重拉几十个模型重勾，要么取消弹层连其他已编辑字段一起丢——两段式确认（一击武装翻转文案、
    // 3s 未再击自动还原，再击执行）。执行动作与逐行 × 完全同语义：renderRows([]) 同步清 st.modelAll
    // （防 PERF-23 未渲染尾部复活）；默认模型回落空并置 defaultDirty（同 × 删默认行口径）；结果写
    // 弹层底栏 msg 槽（不走全局 toast）。拉取面板不收起：「清空→重新勾选→填入所选」是常见续接动作。
    function disarmClear() {
      if (clearArmT) { clearTimeout(clearArmT); clearArmT = null }
      var btn = document.getElementById(gid('ClearAll'))
      if (btn) { btn.removeAttribute('data-arm'); btn.textContent = t('清空模型', 'Clear models') }
    }
    function onClearAll(btn) {
      if (!st.modelAll.length) return // 空表守卫（× 删到 0 时按钮禁用态可能未同步）
      if (!btn.hasAttribute('data-arm')) {
        btn.setAttribute('data-arm', '1')
        btn.textContent = t('再点一次确认清空', 'Click again to confirm')
        if (clearArmT) clearTimeout(clearArmT)
        clearArmT = setTimeout(disarmClear, 3000)
        return
      }
      disarmClear()
      var hadDefault = !!st.defaultModel
      renderRows([])
      if (hadDefault) { st.defaultModel = ''; st.defaultDirty = true }
      st.dirty = true
      opts.msg(t('已清空全部模型（草稿）；点「保存」后生效', 'All models cleared (draft); takes effect on Save'), 'ok')
    }
    function html() {
      return '<div class="fsec-row">' +
        '<label class="fsec" data-i18n="模型（上下文 / 最大输出，支持 1M / 128K 等单位，可留空）||Models (context / max output; units like 1M / 128K allowed)">模型（上下文 / 最大输出，支持 1M / 128K 等单位，可留空）</label>' +
        // 两按钮包一组右对齐：fsec-row 是 space-between，裸放会被等距撑开、清空与拉取分居中右
        '<div class="fsec-btns">' +
        '<button class="btn small ghost-danger" type="button" id="' + gid('ClearAll') + '" data-i18n="清空模型||Clear models" data-i18n-title="清空下方全部模型（草稿操作，点「保存」后才落盘）||Clear every model below (draft; only applies on Save)" title="清空下方全部模型（草稿操作，点「保存」后才落盘）">清空模型</button>' +
        '<button class="btn small" type="button" id="' + gid('Fetch') + '" data-i18n-title="从上游拉取模型列表，勾选需要的填入下方||Fetch the model list from upstream, then tick the ones to add below" title="从上游拉取模型列表，勾选需要的填入下方" data-i18n="拉取模型||Fetch models">拉取模型</button>' +
        '</div>' +
        '</div>' +
        '<div class="mtable">' +
        '<div class="mhead"><span class="defcol" title="设为默认">' + icon('star', 11) + '</span><span data-i18n="模型 ID||Model ID">模型 ID</span><span data-i18n="上下文||Context">上下文</span><span data-i18n="最大输出||Max output">最大输出</span><span class="vcol" data-i18n="视觉||Vision">视觉</span><span></span></div>' +
        '<div id="' + gid('ModelRows') + '"></div>' +
        '<div id="' + gid('ModelMoreWrap') + '" hidden><button class="btn small" type="button" id="' + gid('ModelMore') + '" data-i18n="显示全部||Show all">显示全部</button> <span id="' + gid('ModelMoreN') + '"></span></div>' +
        '<div class="addrow">' +
        '<span class="def-slot"></span>' +
        '<input type="text" id="' + gid('NewId') + '" data-i18n-ph="新模型 ID，如 deepseek-flash||new model ID, e.g. deepseek-flash" placeholder="新模型 ID，如 deepseek-flash">' +
        '<input type="text" class="num" id="' + gid('NewCtx') + '" data-i18n-ph="上下文||context" placeholder="上下文">' +
        '<input type="text" class="num" id="' + gid('NewOut') + '" data-i18n-ph="最大输出||max output" placeholder="最大输出">' +
        '<input type="checkbox" class="vpick" id="' + gid('NewVision') + '" data-i18n-title="勾选后接入客户端会声明支持图片输入||Check to declare image input to attached clients" title="勾选后接入客户端会声明支持图片输入">' +
        '<button class="btn small" type="button" id="' + gid('AddModel') + '" data-i18n="添加||Add">添加</button>' +
        '</div>' +
        // 常用值快捷条（添加行正下方）：单组降序、不分上下文/最大输出——值对两框都成立，
        // 点击填入最后聚焦的数值框（focusin 跟踪见块底部事件区），贴近添加场景且不再顶开列表
        '<div class="mquick"><span class="chips">' + qchipsHtml('qval', ['1M', '512K', '256K', '128K', '64K', '32K', '16K', '8K']) + '</span></div>' +
        '</div>' +
        '<div class="fetchpanel" id="' + gid('FetchPanel') + '" hidden>' +
        // 吸附态哨兵：滚出视口顶=吸头进入吸附位，IO 切 .stuck 供 CSS 向上补不透明条（盖住
        // 面板上沿与弹层滚动容器 padding 之间滚动内容透出的缝，见 styles .fpstick.stuck::before）
        '<div class="fsent" aria-hidden="true"></div>' +
        // 浮头组：搜索框与列头包成单个 sticky 块整体吸顶（滚动长列表时搜索/全选/列头常驻）；
        // 组内行不得再各自挂 sticky（嵌套 sticky 同基准会叠压盖住搜索框），契约见 ui-kit「浮头表格」
        '<div class="fpstick">' +
        '<div class="fsearch">' +
        '<input type="text" class="fetchq" id="' + gid('FetchQ') + '" data-i18n-ph="搜索模型 ID，如 claude / deepseek…||Search model ID, e.g. claude / deepseek…" placeholder="搜索模型 ID，如 claude / deepseek…">' +
        '<span class="fetchcount" id="' + gid('FetchCount') + '"></span>' +
        '<span class="fetchcount" id="' + gid('FetchSel') + '"></span></div>' +
        '<div class="mhead"><input type="checkbox" id="' + gid('FetchAll') + '" data-i18n-title="全选 / 全不选（仅作用于当前可见行）||Select all / none (visible rows only)" title="全选 / 全不选（仅作用于当前可见行）"><span data-i18n="拉取到的模型（勾选后填入）||Fetched models (tick to fill in)">拉取到的模型（勾选后填入）</span><span data-i18n="上下文||Context">上下文</span><span data-i18n="最大输出||Max output">最大输出</span><span class="vcol" data-i18n="视觉||Vision">视觉</span><span></span></div>' +
        '</div>' +
        '<div id="' + gid('FetchRows') + '"></div>' +
        '<div class="mempty" id="' + gid('FetchEmpty') + '" data-i18n="没有匹配的模型||No matching models" hidden>没有匹配的模型</div>' +
        '<div id="' + gid('FetchMoreWrap') + '" hidden><button class="btn small" type="button" id="' + gid('FetchMore') + '" data-i18n="显示全部||Show all">显示全部</button> <span id="' + gid('FetchMoreN') + '"></span></div>' +
        '<div class="factions">' +
        '<span class="fetchmsg" id="' + gid('FetchMsg') + '"></span>' +
        '<button class="btn small" type="button" id="' + gid('FetchHide') + '" data-i18n="收起||Hide">收起</button>' +
        '<button class="btn small primary" type="button" id="' + gid('FetchFill') + '" data-i18n="填入所选||Fill selected">填入所选</button>' +
        '</div></div>'
    }
    // 按钮内容是 SVG 图标：点击命中的可能是按钮内的 <svg>/<path> 子元素，须经 closest 找到按钮本体再判断
    root.addEventListener('click', function (e) {
      var tg = e.target
      if (!tg || !tg.closest) return
      // 常用值快捷 chips（.mquick，添加行正下方）：填入最后聚焦的数值框，不分上下文/最大输出；
      // chips 是按钮本体命中，无需 svg 穿透
      var qbtn = tg.closest('[data-qval]')
      if (qbtn) {
        var qinp = lastNumTarget()
        if (qinp) {
          qinp.value = qbtn.getAttribute('data-qval')
          if (qinp.getAttribute('data-f')) st.dirty = true
        }
        return
      }
      var defBtn = tg.closest('.def')
      if (defBtn) {
        st.defaultModel = defBtn.getAttribute('data-mid')
        st.defaultDirty = true
        syncDefButtons(st.defaultModel)
        return
      }
      var delBtn = tg.closest('.del')
      if (delBtn) {
        var r = delBtn.closest('.mrow'); if (!r) return
        // 删除的是默认模型 → 默认自动改为剩余第一行
        var wasDefault = !!st.defaultModel && r.querySelector('.def') && r.querySelector('.def').getAttribute('data-mid') === st.defaultModel
        // PERF-23：同步清 st.modelAll，防未渲染尾部透传时把已删行复活
        var delMid = r.querySelector('.mid')
        if (delMid) {
          var delId = delMid.textContent.trim()
          for (var di = st.modelAll.length - 1; di >= 0; di--) {
            if (st.modelAll[di].id === delId) { st.modelAll.splice(di, 1); break }
          }
        }
        r.remove()
        if (wasDefault) {
          var firstMid = rowsHost().querySelector('.mrow .mid')
          st.defaultModel = firstMid ? firstMid.textContent.trim() : ''
          st.defaultDirty = true
          syncDefButtons(st.defaultModel)
        }
        st.dirty = true
        return
      }
      if (tg.id === gid('AddModel')) {
        var nid = $('#' + gid('NewId')).value.trim()
        if (!nid) { opts.msg(t('请先填写新模型的 ID', 'Enter the new model ID first'), 'err'); return }
        var exist = false
        Array.prototype.forEach.call(root.querySelectorAll('#' + gid('ModelRows') + ' .mid'), function (el) {
          if (el.textContent.trim() === nid) exist = true
        })
        if (exist) { opts.msg(t('模型「', 'Model "') + nid + t('」已在列表里', '" is already in the list'), 'err'); return }
        var host = rowsHost()
        if (host.querySelector('.mempty')) host.innerHTML = ''
        var wrap = document.createElement('div')
        var nvBox = $('#' + gid('NewVision'))
        wrap.innerHTML = rowHtml({ id: nid, context_window: $('#' + gid('NewCtx')).value.trim(), max_output: $('#' + gid('NewOut')).value.trim(), capabilities: nvBox && nvBox.checked ? ['vision'] : [] })
        var row = wrap.firstChild
        host.appendChild(row)
        row.scrollIntoView({ block: 'nearest' })
        $('#' + gid('NewId')).value = ''
        $('#' + gid('NewCtx')).value = ''
        $('#' + gid('NewOut')).value = ''
        if (nvBox) nvBox.checked = false
        opts.msg('', '')
        st.dirty = true
        return
      }
      if (tg.id === gid('Fetch')) { doFetch(tg); return }
      if (tg.id === gid('ClearAll')) { onClearAll(tg); return }
      if (tg.id === gid('FetchHide')) { document.getElementById(gid('FetchPanel')).hidden = true; return }
      if (tg.id === gid('FetchFill')) { fillSelected(); return }
      // PERF-23「显示全部」：展开前先收割 DOM 当前编辑态（rowsArray 已含未渲染尾部），
      // 全量重绘不丢用户已改的数字/勾选
      if (tg.id === gid('ModelMore')) { renderRows(rowsArray(), true); return }
      if (tg.id === gid('FetchMore')) { renderFetch(st.fetchModels, true); return }
    })
    // 输模型名：从已知模型表自动补上下文 / 输出（仅在对应框为空时填充，不覆盖手输）
    root.addEventListener('input', function (e) {
      var tg = e.target
      if (!tg || !tg.getAttribute) return
      if (tg.getAttribute('data-f')) st.dirty = true
      if (tg.id === gid('NewId')) {
        // 手填模型名即算动过目录：保存必带 models（服务端不再自动拉取），没点「添加」按钮也不丢用户输入
        st.dirty = true
        var km = knownModels[tg.value.trim()]
        if (km) {
          var ctx = $('#' + gid('NewCtx')), out = $('#' + gid('NewOut'))
          if (km.context_window != null && ctx.value === '') ctx.value = km.context_window
          if (km.max_output != null && out.value === '') out.value = km.max_output
          // 内置表已知该模型支持图片 → 顺手勾上视觉（用户仍可改；只在当前未勾时补）
          var nv = $('#' + gid('NewVision'))
          if (nv && !nv.checked && (km.capabilities || []).indexOf('vision') >= 0) nv.checked = true
        }
      }
      if (tg.id === gid('FetchQ')) applyFetchFilter()
    })
    // 快捷条目标跟踪 + 失焦归一：聚焦哪个数值框（不分列）chips 就填哪个，重绘后引用失效
    // 时点击侧回落添加行上下文框；失焦把可解析值重写为紧凑形式（1048576→1M），非法输入原样留给保存校验
    root.addEventListener('focusin', function (e) {
      var tg = e.target
      if (!tg || !tg.getAttribute) return
      if (tg.getAttribute('data-f') === 'context_window' || tg.getAttribute('data-f') === 'max_output' || tg.id === gid('NewCtx') || tg.id === gid('NewOut')) st.lastNum = tg
    })
    root.addEventListener('focusout', function (e) {
      var tg = e.target
      if (!tg || !tg.getAttribute) return
      var f = tg.getAttribute('data-f')
      if (f !== 'context_window' && f !== 'max_output' && tg.id !== gid('NewCtx') && tg.id !== gid('NewOut')) return
      var v = parseTokens(tg.value)
      if (v !== null && v === v) tg.value = fmtCompact(v)
    })
    root.addEventListener('change', function (e) {
      var tg = e.target
      if (!tg || !tg.classList) return
      // 搜索过滤只控制行显隐，勾选状态保留；全选仅作用于当前可见且可勾选的行
      //（否则搜索后点全选会把藏在过滤外的模型一并选进去），行勾选变化时回写表头状态
      if (tg.classList.contains('fpick')) { syncFetchAll(); return }
      if (tg.id === gid('FetchAll')) {
        // 全选 = 全表语义：截断态下先自动展开（否则「全选」只作用于渲染出来的前 N 行）
        if (!st.fetchExpanded && st.fetchModels.length > RENDER_CAP) renderFetch(st.fetchModels, true)
        var on = tg.checked
        visibleFetchRows().forEach(function (row) {
          var cb = row.querySelector('.fpick')
          if (cb && !cb.disabled) cb.checked = on
        })
      }
    })
    return {
      load: load, collect: collect,
      isDirty: function () { return st.dirty || st.defaultDirty },
      isDefaultDirty: function () { return st.defaultDirty },
      getDefault: function () { return st.defaultModel },
      el: root,
    }
  }

  function createFallbackBlock(hostId, prefix, opts) {
    var root = document.getElementById(hostId)
    var gid = function (s) { return prefix + s }
    function fbRowHtml(providerId, model) {
      var svc = null
      ;(opts.getServices() || []).forEach(function (x) { if (x.id === providerId) svc = x })
      var label = svc ? svc.label : providerId
      return '<div class="mrow fbrow" data-provider="' + esc(providerId) + '" data-model="' + esc(model || '') + '">' +
        '<span class="mid" title="' + esc(providerId) + '">' + esc(label) + '</span>' +
        '<span class="mid">' + esc(model || t('透传原模型名', 'Pass through original model')) + '</span>' +
        '<span class="fbops">' +
        '<button type="button" class="fbup" title="' + t('上移', 'Move up') + '">' + icon('arrow-up', 13) + '</button>' +
        '<button type="button" class="fbdown" title="' + t('下移', 'Move down') + '">' + icon('arrow-down', 13) + '</button>' +
        '<button type="button" class="del" title="' + t('移除', 'Remove') + '">' + icon('close', 12) + '</button></span></div>'
    }
    function html() {
      return '<div class="fsec-row">' +
        '<label class="fsec" data-i18n="故障切换顺序（主服务不可达时依次尝试）||Fallback order (tried in order when the primary is unreachable)">故障切换顺序（主服务不可达时依次尝试）</label>' +
        '<button class="btn small" type="button" id="' + gid('FbAuto') + '" data-i18n-title="把所有启用中的其他服务按优先级排入备用链，模型取各自的默认模型||Queue all other enabled services into the fallback chain by priority, each using its default model" title="把所有启用中的其他服务按优先级排入备用链，模型取各自的默认模型" data-i18n="按优先级自动生成||Auto-generate by priority">按优先级自动生成</button>' +
        '</div>' +
        '<div class="mtable fbtable">' +
        '<div class="mhead"><span data-i18n="备用服务||Fallback service">备用服务</span><span data-i18n="使用的模型||Model used">使用的模型</span><span></span></div>' +
        '<div id="' + gid('FbRows') + '"></div>' +
        '<div class="addrow">' +
        '<select id="' + gid('FbNewSvc') + '"></select>' +
        '<select id="' + gid('FbNewModel') + '"></select>' +
        '<button class="btn small" type="button" id="' + gid('FbAdd') + '" data-i18n="添加||Add">添加</button>' +
        '</div></div>'
    }
    function renderRows(rows) {
      document.getElementById(gid('FbRows')).innerHTML = (rows || []).map(function (f) { return fbRowHtml(f.provider, f.model || '') }).join('') ||
        '<div class="mempty">' + t('暂无备用服务——主服务不可达时将没有可切换的目标。', 'No fallback services yet — if the primary goes down there will be nothing to switch to.') + '</div>'
    }
    // 新增行下拉：排除自身与已在链中的服务；模型下拉随服务联动（默认=透传原模型名）
    function populateAdd() {
      var svcSel = document.getElementById(gid('FbNewSvc'))
      if (!svcSel) return
      var added = {}
      Array.prototype.forEach.call(root.querySelectorAll('#' + gid('FbRows') + ' .fbrow'), function (r) {
        added[r.getAttribute('data-provider')] = true
      })
      var selfId = opts.getSelfId ? opts.getSelfId() : null
      var svcOpts = '<option value="">' + t('选择服务…', 'Pick a service…') + '</option>'
      ;(opts.getServices() || []).forEach(function (x) {
        if (x.id === selfId || added[x.id]) return
        svcOpts += '<option value="' + esc(x.id) + '">' + esc(x.label) + '</option>'
      })
      svcSel.innerHTML = svcOpts
      populateModels()
    }
    function populateModels() {
      var svcSel = document.getElementById(gid('FbNewSvc'))
      var modelSel = document.getElementById(gid('FbNewModel'))
      if (!svcSel || !modelSel) return
      var svc = null
      ;(opts.getServices() || []).forEach(function (x) { if (x.id === svcSel.value) svc = x })
      // 新增行默认「透传原模型名」（value=''），不自动选中服务的默认模型；具体模型由用户主动改选
      var modelOpts = '<option value="">' + t('透传原模型名', 'Pass through original model') + '</option>'
      if (svc) {
        (svc.models || []).forEach(function (m) {
          modelOpts += '<option value="' + esc(m.id) + '">' + esc(m.id) + '</option>'
        })
      }
      modelSel.innerHTML = modelOpts
    }
    function load(rows) {
      root.innerHTML = html()
      renderRows(rows || [])
      populateAdd()
      applyI18nTree(root)
    }
    function collect() {
      var out = []
      Array.prototype.forEach.call(root.querySelectorAll('#' + gid('FbRows') + ' .fbrow'), function (r) {
        var p = r.getAttribute('data-provider')
        if (!p) return
        var m = r.getAttribute('data-model')
        out.push(m ? p + ':' + m : p)
      })
      return out
    }
    root.addEventListener('click', function (e) {
      var tg = e.target
      if (!tg || !tg.classList) return
      if (tg.id === gid('FbAuto')) {
        var selfId = opts.getSelfId ? opts.getSelfId() : null
        var rows = (opts.getServices() || [])
          .filter(function (x) { return x.id !== selfId && x.enabled !== false })
          .sort(function (a, b) { return (b.priority || 0) - (a.priority || 0) })
        document.getElementById(gid('FbRows')).innerHTML = rows.map(function (x) { return fbRowHtml(x.id, x.defaultModel || '') }).join('') ||
          '<div class="mempty">' + t('没有其他可用服务。', 'No other enabled services.') + '</div>'
        populateAdd()
        opts.msg('', '')
        return
      }
      if (tg.id === gid('FbAdd')) {
        var svcId = document.getElementById(gid('FbNewSvc')).value
        if (!svcId) { opts.msg(t('请先选择要追加的备用服务', 'Pick a fallback service first'), 'err'); return }
        var model = document.getElementById(gid('FbNewModel')).value
        var el = document.getElementById(gid('FbRows'))
        if (el.querySelector('.mempty')) el.innerHTML = ''
        el.insertAdjacentHTML('beforeend', fbRowHtml(svcId, model))
        populateAdd()
        opts.msg('', '')
        return
      }
      var r = tg.closest('.fbrow')
      if (!r) return
      if (tg.closest('.del')) { r.remove(); populateAdd(); return }
      var upBtn = tg.closest('.fbup'), downBtn = tg.closest('.fbdown')
      if (upBtn || downBtn) {
        var rowsEl = document.getElementById(gid('FbRows'))
        var arr = Array.prototype.slice.call(rowsEl.querySelectorAll('.fbrow'))
        var i = arr.indexOf(r)
        var j = upBtn ? i - 1 : i + 1
        if (j < 0 || j >= arr.length) return
        if (j < i) rowsEl.insertBefore(r, arr[j])
        else rowsEl.insertBefore(arr[j], r)
      }
    })
    root.addEventListener('change', function (e) {
      if (e.target && e.target.id === gid('FbNewSvc')) populateModels()
    })
    return { load: load, collect: collect, el: root }
  }

  // 模型级容灾块（同服务内 主模型→备用模型）：与 createFallbackBlock 同构（行列表 + 增删行，
  // 保存收集成 { [from]: to } 整体替换）。行内双下拉选项 = 该服务的模型目录（两侧同源，同服务内映射）。
  // 添加交互 2026-12-25 对齐备用服务块：头部无按钮，底部 .addrow 草稿行（源/备下拉 + 添加）——
  // 草稿行选定两侧才成行，不再「点添加追加空行」（空行残留曾让保存报「有未选完的行」）；
  // 源下拉排除已成源的模型，删行/加行后排除集随动。
  // 宿主 div 由工厂自挂：editM 的 bodyHtml 静态定义在 modals.ts（块宿主域，这里不动它），
  // 启动期在 efFbHost 之后补插一次 <div id="efMfHost">（createModal 在启动期已建好弹层 DOM），
  // 之后 beginLoad 只重写块内容。loaded=该服务的映射回填已成功返回；false 时保存不带
  // model_fallback（服务端「字段缺省=不动」），回填失败绝不整表清空既有映射。
  function createModelFallbackBlock(hostId, prefix, opts) {
    var root = document.getElementById(hostId)
    if (!root) {
      root = document.createElement('div')
      root.id = hostId
      var anchor = document.getElementById('efFbHost')
      if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(root, anchor.nextSibling)
    }
    var gid = function (s) { return prefix + s }
    var st = { loaded: false, models: [] }
    function mfOpts(side, val) {
      var out = '<option value="">' + (side === 'from' ? t('源模型…', 'Source model…') : t('备用模型…', 'Backup model…')) + '</option>'
      ;(st.models || []).forEach(function (m) {
        out += '<option value="' + esc(m.id) + '"' + (m.id === val ? ' selected' : '') + '>' + esc(m.id) + '</option>'
      })
      return out
    }
    function mfRowHtml(from, to) {
      return '<div class="mrow fbrow" data-from="' + esc(from) + '" data-to="' + esc(to) + '">' +
        '<select data-mf-from>' + mfOpts('from', from) + '</select>' +
        '<select data-mf-to>' + mfOpts('to', to) + '</select>' +
        '<span class="fbops"><button type="button" class="del" title="' + t('移除', 'Remove') + '">' + icon('close', 12) + '</button></span></div>'
    }
    // 行值落位走 .value 属性赋值（探针下拉 pmSel.value 同款）：happy-dom 解析 innerHTML 时不认
    // <option selected> 属性、select 落到首个非空选项（真浏览器无此问题）——测试环境与真浏览器
    // 双端一致的唯一可靠口径是插入后按 data-from/data-to 设属性
    function syncRowValues(host) {
      Array.prototype.forEach.call(host.querySelectorAll('.fbrow'), function (r) {
        var fs = r.querySelector('[data-mf-from]')
        var ts = r.querySelector('[data-mf-to]')
        if (fs) fs.value = r.getAttribute('data-from') || ''
        if (ts) ts.value = r.getAttribute('data-to') || ''
      })
    }
    function html() {
      return '<div class="fsec-row">' +
        '<label class="fsec" data-i18n="模型容灾（主模型额度耗尽时改发备用模型重试）||Model failover (retries with a backup model when the primary runs out of quota)">模型容灾（主模型额度耗尽时改发备用模型重试）</label>' +
        '</div>' +
        '<div class="mtable fbtable">' +
        '<div class="mhead"><span data-i18n="源模型||Source model">源模型</span><span data-i18n="备用模型||Backup model">备用模型</span><span></span></div>' +
        '<div id="' + gid('MfRows') + '"></div>' +
        '<div class="addrow">' +
        '<select id="' + gid('MfNewFrom') + '"></select>' +
        '<select id="' + gid('MfNewTo') + '"></select>' +
        '<button class="btn small" type="button" id="' + gid('MfAdd') + '" data-i18n="添加||Add">添加</button>' +
        '</div></div>'
    }
    function renderRows(map) {
      var host = document.getElementById(gid('MfRows'))
      if (!host) return
      host.innerHTML = Object.keys(map || {}).map(function (from) { return mfRowHtml(from, map[from]) }).join('') ||
        '<div class="mempty">' + t('暂无映射——未映射的模型永不触发容灾。', 'No mappings yet — unmapped models never trigger failover.') + '</div>'
      syncRowValues(host)
    }
    // 草稿行填充（对齐 createFallbackBlock 的 populateAdd 防呆深度）：源下拉排除已成为源模型的项
    // （一条映射一个源；删行/加行后排除集随动），备用下拉全量（自映射由添加校验拦）。
    // 整体重建两下拉（选择态不保留）——与备用服务块同款简化，换语言重开弹层时本就重建。
    function populateAdd() {
      var fromSel = document.getElementById(gid('MfNewFrom'))
      var toSel = document.getElementById(gid('MfNewTo'))
      if (!fromSel || !toSel) return
      var used = {}
      Array.prototype.forEach.call(root.querySelectorAll('#' + gid('MfRows') + ' .fbrow'), function (r) {
        var v = r.querySelector('[data-mf-from]')
        if (v && v.value) used[v.value] = true
      })
      var fromOpts = '<option value="">' + t('源模型…', 'Source model…') + '</option>'
      ;(st.models || []).forEach(function (m) {
        if (used[m.id]) return
        fromOpts += '<option value="' + esc(m.id) + '">' + esc(m.id) + '</option>'
      })
      fromSel.innerHTML = fromOpts
      toSel.innerHTML = mfOpts('to', '')
    }
    function beginLoad(models) {
      st.models = models || []
      st.loaded = false
      root.innerHTML = html()
      renderRows(null)
      populateAdd()
      applyI18nTree(root)
    }
    function applyMap(map) {
      st.loaded = true
      renderRows(map)
      populateAdd()
    }
    function collect() {
      var out = {}
      var err = ''
      var dup = false
      Array.prototype.forEach.call(root.querySelectorAll('#' + gid('MfRows') + ' .fbrow'), function (r) {
        var from = (r.querySelector('[data-mf-from]').value || '').trim()
        var to = (r.querySelector('[data-mf-to]').value || '').trim()
        if (!from && !to) return // 误点「添加」的空行：忽略不提交
        if (!from || !to) { err = t('模型容灾有未选完的行：源模型与备用模型都要选', 'Model failover has incomplete rows: pick both the source and the backup model'); return }
        if (from === to) { err = t('模型容灾映射不能指向自身（{model}）', 'Model failover mapping cannot point to itself ({model})', { model: from }); return }
        if (out[from]) dup = true
        out[from] = to
      })
      if (dup) err = t('模型容灾有重复的源模型：同一个源模型只能有一条映射', 'Model failover has duplicate source models: one mapping per source model')
      return { map: out, err: err }
    }
    root.addEventListener('click', function (e) {
      var tg = e.target
      if (!tg || !tg.closest) return
      if (tg.id === gid('MfAdd')) {
        // 草稿行「添加」（与备用服务块同款交互）：两侧选定才成行，不再追加空行——
        // 消灭「点了添加又反悔，保存时报有未选完的行」的空行残留问题
        if (!(st.models || []).length) {
          opts.msg(t('该服务模型目录为空：先在「模型」块添加模型，或留空目录后用 config.toml 手编映射', 'The model catalog of this service is empty: add models in the "Models" block first, or leave the catalog empty and edit mappings in config.toml'), 'err')
          return
        }
        var from = (document.getElementById(gid('MfNewFrom')).value || '').trim()
        var to = (document.getElementById(gid('MfNewTo')).value || '').trim()
        if (!from || !to) {
          opts.msg(t('先选源模型与备用模型再添加', 'Pick both the source and the backup model first'), 'err')
          return
        }
        if (from === to) {
          opts.msg(t('模型容灾映射不能指向自身（{model}）', 'Model failover mapping cannot point to itself ({model})', { model: from }), 'err')
          return
        }
        var host = document.getElementById(gid('MfRows'))
        if (host.querySelector('.mempty')) host.innerHTML = ''
        var wrap = document.createElement('div')
        wrap.innerHTML = mfRowHtml(from, to)
        host.appendChild(wrap.firstChild)
        syncRowValues(host)
        populateAdd()
        opts.msg('', '')
        return
      }
      var r = tg.closest('.fbrow')
      if (!r) return
      if (tg.closest('.del')) {
        r.remove()
        populateAdd() // 排除集随删行刷新：被删的源模型回归草稿下拉
      }
    })
    return {
      beginLoad: beginLoad, applyMap: applyMap, collect: collect,
      isLoaded: function () { return st.loaded },
      el: root,
    }
  }

  // 两壳的块实例：编辑（ef*）在此创建；添加（af*）在添加表单区创建
  // msg(text, cls)：写弹层左下角提示槽；cls 走 .testline.err / .testline.ok 语义色
  function testlineWriter(elId) {
    return function (text, cls) {
      var el = document.getElementById(elId)
      el.textContent = text
      el.className = cls === 'ok' || cls === 'err' ? 'testline ' + cls : 'testline'
    }
  }
  var efEp = createEndpointBlock('efEpHost', 'ef')
  var efModelB = createModelBlock('efModelHost', 'ef', {
    msg: testlineWriter('efMsg'),
    fetchCtx: function () {
      var ep = efEp.collect()
      var s = null
      ;(view.services || []).forEach(function (x) { if (x.id === editing) s = x })
      return { baseUrl: ep.url, protocol: ep.protocol || (s ? s.protocol : 'anthropic'), key: $('#efKey').value.trim(), serviceId: editing }
    },
  })
  var efFbB = createFallbackBlock('efFbHost', 'ef', {
    msg: testlineWriter('efMsg'),
    getServices: function () { return view.services || [] },
    getSelfId: function () { return editing },
  })
  var efMfB = createModelFallbackBlock('efMfHost', 'ef', {
    msg: testlineWriter('efMsg'),
  })
  // 模型目录保存前统一校验：NaN 字段标红该行输入框并提示；重复 id 提示。返回错误文案，无错返回 ''
  function validateModelCollect(collected, blockRoot) {
    for (var mid in collected.models) {
      var r = collected.models[mid]
      // 仅当字段为 NaN（parseTokens 认定非数字）才报错；留空(undefined)合法
      var badField = (r.context_window !== undefined && isNaN(r.context_window)) ? t('上下文', 'context')
        : (r.max_output !== undefined && isNaN(r.max_output)) ? t('最大输出', 'max output') : null
      if (badField) {
        Array.prototype.forEach.call(blockRoot.querySelectorAll('.mrow'), function (row) {
          if (row.querySelector('.mid').textContent.trim() === mid) {
            Array.prototype.forEach.call(row.querySelectorAll('input'), function (inp) {
              if (r.context_window !== undefined && isNaN(r.context_window) && inp.dataset.f === 'context_window') inp.classList.add('bad')
              if (r.max_output !== undefined && isNaN(r.max_output) && inp.dataset.f === 'max_output') inp.classList.add('bad')
            })
          }
        })
        return t('模型「', 'Model "') + mid + t('」的', "'s ") + badField + t('必须是整数 tokens 或带单位（如 1M、128K、8万）', ' must be an integer (tokens; units like 1M / 128K allowed)')
      }
    }
    if (collected.dup) return t('模型列表有重复项，请检查', 'The model list has duplicates; please check')
    return ''
  }

  function openEdit(id) {
    var s = null
    view.services.forEach(function (x) { if (x.id === id) s = x })
    if (!s) return
    editing = id
    $('#editTitle').textContent = t('编辑「', 'Edit "') + s.label + t('」', '"')
    // 编辑时不做厂商预设回填：表单里每个地址行只反映用户已保存的值，留空 = 用户显式不用该协议。
    // （曾按 host 匹配预设自动补全空行——用户删掉的端点会被猜回来，且回填后保存会把协议静默翻回
    //  anthropic 优先的推导，已移除；添加流程的预设填充见 pickPreset，属用户显式选择，保留。）
    efEp.load({
      name: s.label,
      baseUrl: s.base_url,
      protocol: s.protocol,
      endpoints: {
        anthropic: (s.endpoints && s.endpoints.anthropic) || '',
        openai: (s.endpoints && s.endpoints.openai) || '',
        responses: (s.endpoints && s.endpoints.responses) || '',
      },
    })
    // 安全模型：服务端不再回传 Key 明文；留空 = 不修改（空输入时 efSave 不会带 key 字段）
    $('#efKey').value = ''
    // 提示文案不画眼睛字形（控件图标一律走右侧 SVG 按钮，见 .dockmaster/conventions/ui-kit.md）
    $('#efKey').placeholder = s.hasKey ? t('已保存（留空不修改；点右侧按钮查看并拷贝）', 'Saved (kept unless changed; use the button on the right to view & copy)') : t('尚未设置 Key，可在此填入', 'No key yet; type one here')
    $('#efKey').type = 'password'
    var kt = document.getElementById('efKeyToggle')
    if (kt) { kt.innerHTML = icon('eye', 14); kt.title = t('显示明文', 'Show plaintext') }
    efModelB.load(s.models || [], s.defaultModel ?? '')
    efFbB.load(s.fallback || [])
    // 探针模型（probe-model-select）：选项 = 该服务当前模型表，回显显式值（未指定 = 跟随默认
    // 模型）。_saved 记打开时的落盘值——保存只在用户改动过时才带 probe_model 字段，无关保存
    // 不得把解析值固化成显式配置（同请求改模型表后指到已删模型由服务端 400 可操作报错）
    var pmSel = document.getElementById('efProbeModel')
    if (pmSel) {
      var pmOpts = '<option value=""' + (s.probeModelExplicit ? '' : ' selected') + '>' + esc(t('跟随默认模型', 'Follow default model')) + '</option>'
      for (var pi = 0; pi < (s.models || []).length; pi++) {
        var pm = s.models[pi]
        var plbl = pm.display_name && pm.display_name !== pm.id ? pm.id + ' · ' + pm.display_name : pm.id
        pmOpts += '<option value="' + esc(pm.id) + '"' + (s.probeModelExplicit && s.probeModel === pm.id ? ' selected' : '') + '>' + esc(plbl) + '</option>'
      }
      pmSel.innerHTML = pmOpts
      pmSel._saved = s.probeModelExplicit ? s.probeModel : ''
      pmSel.value = pmSel._saved
    }
    // 模型容灾块：先按该服务模型目录出空态，再按需拉取已存映射回填（reveal-key 同款不进
    // overview 轮询）。回填失败保持未载入态——保存不带 model_fallback，服务端缺省=不动，
    // 绝不因回填失败整表清空既有映射；响应按 id 守卫（快速关开切服务时旧响应不串位）
    efMfB.beginLoad(s.models || [])
    api('/service/model-fallback', { method: 'POST', body: JSON.stringify({ id: editing }) })
      .then(function (r) {
        if (editing === r.id) efMfB.applyMap(r.model_fallback || {})
      })
      .catch(function () { /* 未载入态：保存不带该字段（服务端缺省=不动） */ })
    $('#efMsg').textContent = ''
    $('#efMsg').className = 'testline'
    disarmSave() // 换服务重开弹层：价格闸武装态归零，不带上一条映射的确认语境
    editM.open()
  }

  function closeEdit() {
    editM.close() // editing=null 在 onClose 钩子（✕/取消/遮罩/Esc 同一条路径）
  }

  // 价格闸二段确认（防呆非红线）：保存撞价格闸（409 code=price_gap/price_unknown）时把「保存」
  // 武装成「再点一次确认保存」（复用「清空模型」arm 模式）；二次点击且映射未改动才带 ack_price_gap
  // 放行——映射指纹变过 = 警告过期，按首次提交重新警告。无超时还原：msg 槽常驻警告文本、按钮
  // 文案即确认语境；换服务开弹层时 disarm 归零。
  var efSaveArm = null // { key }：武装时的映射指纹；null = 未武装
  function disarmSave() {
    efSaveArm = null
    var btn = $('#efSave')
    if (btn) { btn.removeAttribute('data-arm'); btn.textContent = t('保存', 'Save') }
  }

  $('#efSave').onclick = function () {
    if (!editing) return
    var body = { provider: editing }
    var ep = efEp.collect()
    // 与添加表单同口径：至少一行协议地址 + 逐行 URL 格式；全清空会让 base_url 与端点脱节
    if (!ep.url) { $('#efMsg').textContent = t('请至少填写一个协议接口地址（照抄厂商文档）', 'Fill in at least one protocol endpoint (copy from the vendor docs)'); $('#efMsg').className = 'testline err'; return }
    for (var pk in ep.urls) {
      if (ep.urls[pk] && !/^https?:\\/\\//i.test(ep.urls[pk])) { $('#efMsg').textContent = t('{proto} 接口地址必须以 http:// 或 https:// 开头', 'The {proto} endpoint URL must start with http:// or https://', { proto: pk }); $('#efMsg').className = 'testline err'; return }
    }
    var key = $('#efKey').value
    var collected = efModelB.collect()
    var modelErr = validateModelCollect(collected, efModelB.el)
    if (modelErr) {
      $('#efMsg').textContent = modelErr
      $('#efMsg').className = 'testline err'
      return
    }
    if (ep.name) body.name = ep.name
    body.base_url = ep.url
    body.protocol = ep.protocol
    if (key) body.key = key
    body.models = collected.models
    body.fallback = efFbB.collect()
    // 模型容灾：只在回填成功后随保存提交（整体替换语义，空表=服务端删除字段）；
    // 未载入（回填失败/在途）不带字段，服务端缺省=不动
    if (efMfB.isLoaded()) {
      var mf = efMfB.collect()
      if (mf.err) { $('#efMsg').textContent = mf.err; $('#efMsg').className = 'testline err'; return }
      body.model_fallback = mf.map
    }
    // 全量替换语义（空串=清该协议端点）；默认协议那行落在 base_url，不重复存
    body.endpoints = {
      anthropic: ep.protocol !== 'anthropic' ? ep.urls.anthropic : '',
      openai: ep.protocol !== 'openai' ? ep.urls.openai : '',
      responses: ep.protocol !== 'responses' ? ep.urls.responses : '',
    }
    // 探针模型：只在用户改动过下拉时随保存提交（probe-model-select；空值=服务端删除字段回随默认）
    var pmSel = document.getElementById('efProbeModel')
    if (pmSel && pmSel.value !== pmSel._saved) body.probe_model = pmSel.value
    // 只在用户点过星标时写入默认模型；校验它仍在列表中
    var dm = efModelB.getDefault()
    if (efModelB.isDefaultDirty() && dm && collected.models[dm]) body.default_model = dm
    // 兜底：用户改过默认但所选已被删除 → 默认落到剩余第一行
    else if (efModelB.isDefaultDirty() && Object.keys(collected.models).length) body.default_model = Object.keys(collected.models)[0]
    // 价格闸二段确认：武装中且映射未改动 → 本次带 ack_price_gap 放行；映射改过则武装过期，
    // 按首次提交重新走警告（指纹=提交的映射 JSON，键序稳定）
    var mfKey = JSON.stringify(body.model_fallback === undefined ? null : body.model_fallback)
    if (efSaveArm && efSaveArm.key === mfKey) body.ack_price_gap = true
    else if (efSaveArm) disarmSave()
    $('#efSave').disabled = true
    $('#efMsg').textContent = t('保存中…', 'Saving…')
    api('/service/update', { method: 'POST', body: JSON.stringify(body) })
      .then(function () {
        disarmSave()
        closeEdit()
        $('#efSave').disabled = false
        toast('✓ ' + t('服务信息已更新，立即生效', 'Service updated; effective immediately'), true)
        return load()
      })
      .catch(function (e) {
        $('#efSave').disabled = false
        // 价格闸命中（409 code）：武装「再点一次确认保存」+ msg 槽写警告明细（弹层提示归宿），
        // 不落「保存失败」——二次确认放行是预期续接动作，非失败终态
        if (e && (e.code === 'price_gap' || e.code === 'price_unknown')) {
          var btn = $('#efSave')
          efSaveArm = { key: mfKey }
          btn.setAttribute('data-arm', '1')
          btn.textContent = t('再点一次确认保存', 'Click again to confirm save')
          $('#efMsg').textContent = e.message
          $('#efMsg').className = 'testline warn'
          return
        }
        $('#efMsg').textContent = t('保存失败：', 'Save failed: ') + e.message
        $('#efMsg').className = 'testline err'
      })
  }

`
