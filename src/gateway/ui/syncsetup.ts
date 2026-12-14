/** 多机同步 · 服务工具行 pillSwitch + 展开面板（sync-panel-relocate，2026-11-28 船东拍板）：
 *  顶栏独立徽标移除，入口迁入「我的服务」工具行（手机远程右侧），与「定时」「手机远程」面板同构。
 *  状态机（主体点击 vs caret 职责分离）：未配置→主体点击进向导；开启→主体点击暂停；暂停→点击恢复；
 *  冲突/错误→主体点击只开面板看详情（不盲目恢复）；caret 常显（配置入口在未配置态也必须可达）。
 *  面板三视图：状态详情（谱系成员/冲突行/解除入口）· 设置向导（预检四态+孤岛闸）· 解除两步确认。
 *  后端：/sync/precheck · /sync/setup（CLI 同源 setupSyncTarget）· /sync/pause|resume ·
 *  /sync/detach（仅本机退出+自动备份+审计）· /sync/members（manifest.devices 成员名）。
 *  修订 design-cloud-sync §6.3「控制台不做同步配置」旧口径（船东拍板变更）。 */
export const UI_JS_SYNCSETUP = `  // ===== 多机同步：工具行 pillSwitch + 展开面板 =====
  var syncApi = null
  var syncPreState = null // 最近一次预检结果 {state, rev, ts, byDevid, dir, kind, url, webdavDir, username}
  var syncKind = 'localdir' // 向导目标类型（跨渲染记忆：localdir | webdav）
  var syncPreTimer = null
  var syncPreSeq = 0 // 防抖竞态守卫：只认最后一次预检响应
  var syncPanelEl = document.getElementById('syncPanel')

  // 状态机：view.sync → unconfig | on | paused | conflict | unreachable | stalled（七态，sync-link-health）
  // unreachable=连续失败≥3（服务端 health 派生，原型 Q3 只升文案不加新色）；stalled=localdir 谱系
  // 停滞（成员空闲心跳上线后语义=对端长时间未活跃）；单次失败未达阈值 pill 保持绿「开」（原型 Q2
  // 拍板）只进面板健康行；stalled 同款降级（2026-12-14 船东拍板 B 案）：pill 保绿不挂琥珀常驻，
  // 详情只进面板健康行——对端关机/假期这类正常安静不该把开关染成告警色
  function syncState() {
    var s = view && view.sync
    if (!s || s.mode === 'off') return 'unconfig'
    if (s.paused) return 'paused'
    if (s.lastConflictTs) return 'conflict'
    if (s.health === 'unreachable') return 'unreachable'
    if (s.health === 'stalled') return 'stalled'
    return 'on'
  }
  var SYNC_PILL_META = {
    unconfig: ['多机同步 · 关', ''],
    on: ['多机同步 · 开', 'ok'],
    paused: ['多机同步 · 暂停', ''],
    conflict: ['多机同步 · 冲突', 'warn'],
    unreachable: ['多机同步 · 不可达', 'err'],
    stalled: ['多机同步 · 开', 'ok'],
    error: ['多机同步 · 错误', 'err'],
  }
  var lastPillState = ''
  // update.ts render() 链每轮调用：状态机驱动 pill 文案与色调（轮询带回权威状态）。
  // 状态翻转且面板开着（status 视图）时重渲面板——面板只在展开瞬间渲染一次，overview 轮询
  // 带回新 health 后 pill 变了面板还停在旧态（2026-12-03 船东实测「pill 停滞、面板正常」）
  function syncPillRefresh() {
    if (!syncApi) return
    var st = syncState()
    syncApi.set({ on: st !== 'unconfig' && st !== 'paused' })
    if (st !== lastPillState) {
      var reopened = lastPillState !== '' && syncPanelEl && !syncPanelEl.hidden && document.getElementById('syncNowBtn')
      lastPillState = st
      if (reopened) syncRenderStatus()
    } else {
      lastPillState = st
    }
  }

  function syncMsg(text, kind) {
    var el = document.getElementById('syncMsg')
    if (el) { el.className = kind === 'ok' ? 'testline ok' : 'mferr'; el.textContent = text || '' }
  }

  // pillSwitch 接线（services.ts 同款）。多机同步特例：caretAlways（未配置态 caret 也显示——
  // 面板即向导入口）；tone 按状态机定色（冲突琥珀/错误红）；冲突/错误/未配置态主体点击不开关，
  // 只展开面板（面板即详情/向导），避免带病状态下盲目恢复
  syncApi = pillSwitch('syncPill', {
    label: function () { return t('多机同步', 'Sync') },
    caretAlways: true,
    panel: function () { return syncPanelEl },
    // caret 展开时按当前状态渲染面板内容（未配置=向导；其余=状态详情）；收起不清内容
    onExpand: function (open) {
      if (open) {
        if (syncState() === 'unconfig') syncRenderWizard()
        else syncRenderStatus()
      }
    },
    text: function () { return SYNC_PILL_META[syncState()][0] },
    tone: function () { return SYNC_PILL_META[syncState()][1] },
    onToggle: function (next, pill) {
      var st = syncState()
      // stalled 不在此列（pill 已降级保绿「开」，主体点击=正常暂停/恢复开关；详情在面板健康行）——
      // 绿 pill 点了却不开关反而像 BUG
      if (st === 'conflict' || st === 'error' || st === 'unreachable') {
        pill.set({ on: true })
        syncPanelShow('status')
        return
      }
      if (st === 'unconfig') {
        pill.set({ on: false })
        syncPanelShow('wizard')
        return
      }
      pill.set({ busy: true })
      api(next ? '/sync/resume' : '/sync/pause', { method: 'POST' })
        .then(function () {
          // 标签瞬时翻转（2026-11-29 船东反馈：此前等整包 overview 重建才变，秒级延迟像 BUG）：
          // 本地补丁 view.sync.paused 后 syncPillRefresh 立即按新态渲染；overview 有 6s TTL 且
          // sync.json 写不触发其失效，等 load() 最慢 6s+ 才翻。权威态由 5s 轮询/后台 load 收敛
          if (view.sync) view.sync.paused = !next
          pill.set({ busy: false, on: next })
          syncPillRefresh()
          toast(next ? t('已恢复：推拉重新开始', 'Resumed: push/pull restarted') : t('已暂停：推拉全停，数秒内生效', 'Paused: push/pull stopped; takes effect within seconds'), true)
          load().catch(function () {}) // 背景刷新面板/详情，不挡点击反馈
        })
        .catch(function (e) {
          pill.set({ busy: false, on: !next })
          toast(t('切换失败：', 'Switch failed: ') + e.message, false)
        })
    },
  })

  function syncPanelShow(name) {
    syncPanelEl.hidden = false
    if (syncApi) syncApi.set({ open: true })
    if (name === 'wizard') syncRenderWizard()
    else syncRenderStatus()
  }

  // ===== 状态面板：详情 + 成员 + 冲突/错误卡 + 管理动作 =====
  function syncRenderStatus() {
    var s = view && view.sync
    var conflict = s && s.lastConflictTs
      ? '<div class="syncpre warn"><div class="t">⚠ ' + esc(t('最近冲突', 'Last conflict')) + '</div><div class="kv">' +
        esc(t('两台机器改了同一批配置：以最后写入为准，本机当时改动已快照到 backups/ 目录（差异需手工重做）。', 'Two machines edited the same config: last writer wins; local changes were snapshotted to backups/ (redo differences manually).')) + '</div></div>'
      : (s && s.lastError
        ? '<div class="syncpre errp"><div class="t">✗ ' + esc(t('最近错误', 'Last error')) + '</div><div class="kv">' + esc(s.lastError) + '</div></div>'
        : '')
    // 链路健康行（sync-link-health）：hdot 色点 + 人话 + 上次成功同步时刻。warn=单次失败
    // 未达阈值（pill 保绿只在此提示）；stalled 指认网盘客户端（localdir 读写本地成功 ≠ 云端可达）
    var health = s && s.health
    var healthRow = ''
    if (health === 'unreachable') {
      healthRow = '<div>链路健康：<span class="health"><span class="hdot err"></span><b>' + esc(t('不可达', 'Unreachable')) + '</b><span class="hint"> · ' +
        esc(t('已连续 {n} 次同步失败，将在下个周期自动重试', 'Sync has failed {n} times in a row; will retry automatically next cycle', { n: s && s.consecutiveFailures || 3 })) +
        (s && s.lastError ? '：' + esc(s.lastError) : '') + '</span></span></div>'
    } else if (health === 'stalled') {
      // 静默时长人性化：分钟 <60 / 小时 <24h / 天（6271 分钟这类大数不可读）。
      // 空闲心跳上线后「动静」=成员存活心跳（≥5min 一跳），停滞语义=对端长时间未活跃：
      // 可能离线/暂停，也可能是网盘客户端没在同步——按可能性并列措辞
      var mins = s && s.lastRemoteSeenAt ? Math.max(1, Math.round((Date.now() - Date.parse(s.lastRemoteSeenAt)) / 60000)) : 0
      var quiet = mins < 60 ? mins + t(' 分钟', ' min') : mins < 1440 ? Math.round(mins / 60) + t(' 小时', ' h') : Math.round(mins / 1440) + t(' 天', ' d')
      healthRow = '<div>链路健康：<span class="health"><span class="hdot warn"></span><b>' + esc(t('停滞', 'Stalled')) + '</b><span class="hint"> · ' +
        esc(t('本机读写正常，但 {m} 未见到其他成员的动静——对方可能不在线，或网盘客户端没有在同步', 'Local reads/writes work, but no activity from other members for {m} — the other machine may be offline, or the drive client may not be syncing', { m: quiet })) +
        '</span></span></div>'
    } else if (health === 'warn') {
      healthRow = '<div>链路健康：<span class="health"><span class="hdot warn"></span><b>' + esc(t('上次尝试失败', 'Last attempt failed')) + '</b><span class="hint"> · ' + esc(s.lastError || '') + esc(t('（将自动重试）', ' (will retry automatically)')) + '</span></span></div>'
    } else if (health === 'ok') {
      healthRow = '<div>链路健康：<span class="health"><span class="hdot"></span><b>' + esc(t('正常', 'Healthy')) + '</b>' +
        (s && s.lastTickOkAt ? '<span class="hint"> · ' + esc(t('上次成功同步 ', 'last synced ok ')) + fmtLocal(s.lastTickOkAt) + '</span>' : '') + '</span></div>'
    }
    document.getElementById('syncPanelBody').innerHTML =
      '<div class="kvrows">' +
        (s && s.targetLabel ? '<div>' + esc(t('目标：', 'Target: ')) + '<b>' + esc(s.targetLabel) + '</b></div>' : '') +
        (s && s.devid ? '<div>' + esc(t('本机设备：', 'This device: ')) + '<span class="mono">' + esc(s.devid) + '</span></div>' : '') +
        (s && typeof s.lastAppliedRev === 'number' && s.lastAppliedRev > 0
          ? '<div>' + esc(t('已同步到：', 'Synced to: ')) + '<b>' + esc(String(s.lastAppliedRev)) + '</b>' +
            (s.lastPushTs ? ' · ' + esc(t('推送 ', 'push ')) + fmtLocal(s.lastPushTs) : '') +
            (s.lastPullTs ? ' · ' + esc(t('拉取 ', 'pull ')) + fmtLocal(s.lastPullTs) : '') + '</div>'
          : '') +
        healthRow +
        '<div>' + esc(t('谱系成员：', 'Lineage members: ')) + '<span id="syncMembersVal">' + esc(t('读取中…', 'loading…')) + '</span></div>' +
      '</div>' + conflict +
      '<div class="actions right">' +
        '<button type="button" class="btn small" id="syncNowBtn">' + esc(t('立即同步', 'Sync now')) + '</button>' +
        '<button type="button" class="btn small" id="syncReconfigBtn">' + esc(t('重新配置…', 'Reconfigure…')) + '</button>' +
        '<button type="button" class="btn small danger" id="syncDetachBtn">' + esc(t('解除同步…', 'Detach…')) + '</button>' +
      '</div>' +
      '<p class="testline" id="syncNowMsg"></p>'
    document.getElementById('syncReconfigBtn').onclick = function () { syncRenderWizard() }
    document.getElementById('syncDetachBtn').onclick = function () { syncRenderDetach() }
    // 立即同步（sync-link-health）：手动触发一次 tick 并就地回显结果——区分「网盘断了」与
    // 「没东西可同步」的最直接出口。在飞禁点（Q6：不做更复杂限流）；结果写行内 testline 不走
    // 全局 toast（面板展开态 kit §9 同款归宿）；成功后背景 load() 刷新健康行
    document.getElementById('syncNowBtn').onclick = function () {
      var btn = this
      var msg = document.getElementById('syncNowMsg')
      if (btn.disabled) return
      btn.disabled = true
      if (msg) { msg.className = 'testline'; msg.textContent = t('正在同步…', 'Syncing…') }
      api('/sync/now', { method: 'POST', timeoutMs: 30000 })
        .then(function (r) {
          if (msg) {
            var labels = {
              pushed: t('✓ 本机改动已推送', '✓ Local changes pushed'),
              pulled: t('✓ 已应用其他机器的最新配置', '✓ Applied the latest config from other machines'),
              idle: t('✓ 链路正常，暂无需要同步的改动', '✓ Link healthy, nothing to sync'),
              conflict: t('✓ 检测到两端改动，已按冲突流程处理（本机改动有快照）', '✓ Changes on both ends; conflict flow handled (local changes snapshotted)'),
              skipped: t('当前不在同步运行态', 'Sync is not running'),
            }
            var okKind = r.outcome === 'skipped' ? '' : 'ok'
            msg.className = 'testline ' + okKind
            msg.textContent = labels[r.outcome] || ('✓ ' + r.outcome)
          }
          load().catch(function () {})
        })
        .catch(function (e) {
          if (msg) { msg.className = 'testline err'; msg.textContent = t('✗ 同步失败：', '✗ Sync failed: ') + e.message }
        })
        .finally(function () { btn.disabled = false })
    }
    api('/sync/members').then(function (r) {
      var el = document.getElementById('syncMembersVal')
      if (!el) return
      var devs = (r && r.devices) || {}
      var own = (r && r.devid) || ''
      // 重名设备合并（同机重装会产生多个设备号指向同一主机名）：按名去重，本机标记优先保留。
      // 条目形态兼容（sync-link-health）：新形态 {name,...} 对象 / 旧形态纯名字字符串
      var byName = {}
      var ownName = own && (typeof devs[own] === 'object' && devs[own] ? devs[own].name : devs[own])
      for (var k in devs) {
        var name = (typeof devs[k] === 'object' && devs[k] ? devs[k].name : devs[k]) || k.slice(0, 12)
        if (byName[name] === undefined) byName[name] = { own: k === own }
        else if (k === own) byName[name].own = true
      }
      var names = Object.keys(byName).map(function (n) {
        return byName[n].own ? n + t('（本机）', ' (this machine)') : n
      })
      if (!names.length && own) names.push((ownName || own.slice(0, 12) + '…') + t('（本机）', ' (this machine)'))
      el.textContent = names.length ? names.join(' · ') : t('暂无其他成员', 'no other members yet')
    }).catch(function () {
      var el = document.getElementById('syncMembersVal')
      if (el) el.textContent = '—'
    })
  }

  // ===== 设置向导（未配置态 / 重新配置） =====
  function syncRenderWizard() {
    var s = view && view.sync
    var prefill = s && s.targetLabel ? s.targetLabel : ''
    document.getElementById('syncPanelBody').innerHTML =
      '<span class="flabel">' + esc(t('同步目标类型', 'Sync target type')) + '</span>' +
      '<div class="seg" id="syncKindSeg" style="margin-top:4px"><button type="button" data-kind="localdir">' + esc(t('本地同步盘目录（iCloud / OneDrive / Google Drive…）', 'Local sync folder (iCloud / OneDrive / Google Drive…)')) + '</button><button type="button" data-kind="webdav">WebDAV</button></div>' +
      '<div id="syncKindFields"></div>' +
      '<div id="syncPreSlot"></div>'
    Array.prototype.forEach.call(document.getElementById('syncKindSeg').querySelectorAll('button'), function (btn) {
      btn.onclick = function () { syncSetKind(btn.getAttribute('data-kind')) }
    })
    syncSetKind(syncKind, prefill)
    syncMsg('')
  }

  // 目标类型切换：localdir=本地目录（防抖自动预检）；webdav=地址/子目录/用户名/密码（凭据齐后防抖预检）。
  // 首行失效在途预检（review 2026-11-30 P2）：WebDAV 预检是网络 PROPFIND（最长 15s），在飞时切回
  // 本地目录，旧响应过 seq 检查后被按当前 syncKind 盖章渲染出交叉污染预检卡——确认即落到错误目标
  function syncSetKind(kind, prefillDir) {
    syncKind = kind === 'webdav' ? 'webdav' : 'localdir'
    syncPreSeq++
    if (syncPreTimer) { clearTimeout(syncPreTimer); syncPreTimer = null }
    syncPreState = null
    document.getElementById('syncPreSlot').innerHTML = ''
    Array.prototype.forEach.call(document.getElementById('syncKindSeg').querySelectorAll('button'), function (btn) {
      btn.className = btn.getAttribute('data-kind') === syncKind ? 'on' : ''
    })
    var fields = document.getElementById('syncKindFields')
    if (syncKind === 'localdir') {
      var s = view && view.sync
      var prefill = prefillDir || (s && s.targetLabel ? s.targetLabel : '')
      fields.innerHTML =
        '<span class="flabel">' + esc(t('网盘在本机的同步目录', 'Drive folder as synced on this machine')) + '</span>' +
        '<input type="text" id="syncDirInput" style="display:block;width:100%;margin-top:4px" value="' + esc(prefill) + '" placeholder="' + esc(t('粘贴网盘客户端同步下来的文件夹路径', 'Paste the folder path synced by your drive client')) + '">' +
        '<span class="shint" style="display:block;margin-top:4px">' + esc(t('停止输入 0.8 秒后自动预检（只读不写）：看目录下有没有 modeldock-sync/manifest.json。', 'Auto pre-check 0.8s after typing stops (read-only): looks for modeldock-sync/manifest.json inside.')) + '</span>'
      var input = document.getElementById('syncDirInput')
      input.addEventListener('input', function () {
        clearTimeout(syncPreTimer)
        var v = input.value
        syncPreTimer = setTimeout(function () { syncDoPrecheck({ dir: v }) }, 800)
      })
      document.getElementById('syncPreSlot').innerHTML = ''
      if (prefill) syncDoPrecheck({ dir: prefill })
      return
    }
    fields.innerHTML =
      '<span class="flabel">' + esc(t('WebDAV 地址（如 https://dav.jianguoyun.com/dav/）', 'WebDAV URL (e.g. https://dav.jianguoyun.com/dav/)')) + '</span>' +
      '<input type="text" id="syncWdUrl" style="display:block;width:100%;margin-top:4px" placeholder="https://dav.jianguoyun.com/dav/">' +
      '<span class="flabel">' + esc(t('网盘内子目录名（缺省 modeldock）', 'Subfolder name inside the drive (default modeldock)')) + '</span>' +
      '<input type="text" id="syncWdDir" value="modeldock" style="display:block;width:100%;margin-top:4px">' +
      '<span class="flabel">' + esc(t('WebDAV 用户名（坚果云用登录邮箱）', 'WebDAV username (for Jianguoyun, your login email)')) + '</span>' +
      '<input type="text" id="syncWdUser" autocomplete="off" style="display:block;width:100%;margin-top:4px">' +
      '<span class="flabel">' + esc(t('WebDAV 密码 / 应用密码', 'WebDAV password / app password')) + '</span>' +
      '<input type="password" id="syncWdPass" autocomplete="new-password" style="display:block;width:100%;margin-top:4px">' +
      '<span class="shint" style="display:block;margin-top:4px">' + esc(t('四项填写完整后 0.8 秒自动预检（只读探测，不改目标内容）。', 'Auto pre-check 0.8s after all four fields are filled (read-only probe; the target is not modified).')) + '</span>'
    ;['syncWdUrl', 'syncWdDir', 'syncWdUser', 'syncWdPass'].forEach(function (id) {
      document.getElementById(id).addEventListener('input', function () {
        clearTimeout(syncPreTimer)
        syncPreTimer = setTimeout(function () {
          var url = (document.getElementById('syncWdUrl') || {}).value || ''
          var user = (document.getElementById('syncWdUser') || {}).value || ''
          var pass = (document.getElementById('syncWdPass') || {}).value || ''
          if (!url.trim() || !user.trim() || !pass) { document.getElementById('syncPreSlot').innerHTML = ''; return }
          syncDoPrecheck({ url: url, dir: (document.getElementById('syncWdDir') || {}).value || '', username: user, password: pass })
        }, 800)
      })
    })
    document.getElementById('syncPreSlot').innerHTML = ''
  }

  function syncDoPrecheck(payload) {
    var body = payload || {}
    var hasTarget = syncKind === 'webdav' ? !!(body.url && body.username && body.password) : !!(body.dir && body.dir.trim())
    syncPreState = null
    if (!hasTarget) {
      document.getElementById('syncPreSlot').innerHTML = ''
      return
    }
    var seq = ++syncPreSeq
    api('/sync/precheck', { method: 'POST', body: JSON.stringify({ kind: syncKind, dir: body.dir, url: body.url, username: body.username, password: body.password }) })
      .then(function (j) {
        if (seq !== syncPreSeq) return
        syncPreState = j
        syncPreState.kind = syncKind
        syncPreState.dir = body.dir
        syncPreState.url = body.url
        syncPreState.webdavDir = body.dir
        syncPreState.username = body.username
        syncRenderPre()
      })
      .catch(function (e) {
        if (seq !== syncPreSeq) return
        document.getElementById('syncPreSlot').innerHTML = '<div class="syncpre errp"><div class="t">✗ ' + esc(e.message) + '</div></div>'
        var area = document.getElementById('syncPassArea')
        if (area) area.innerHTML = ''
      })
  }

  // 预检结果 → 卡片 + 口令区分支（加入=单口令；新建/孤岛确认后=双口令+弱口令提醒）
  function syncRenderPre() {
    var j = syncPreState
    var card = ''
    // WebDAV 明文警示（review 2026-11-30 P3）：http 的 Basic 应用密码走公网是明文——不拒收
    //（内网自建 NAS 合法），但预检卡顶部要让人看到风险再决定
    var plainWarn = j.kind === 'webdav' && /^http:\/\//i.test(String(j.url || '')) && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(String(j.url || ''))
      ? '<div class="syncpre warn"><div class="t">⚠ ' + esc(t('WebDAV 地址是 http 明文——应用密码将不加密传输', 'WebDAV URL is plain http — the app password travels unencrypted')) + '</div><div class="kv">' + esc(t('公网环境请改用 https；仅限可信内网（如自建 NAS）时可继续。', 'Use https over the public internet; continue only on a trusted LAN (e.g. a self-hosted NAS).')) + '</div></div>'
      : ''
    if (j.state === 'join') {
      card = '<div class="syncpre join"><div class="t">✓ ' + esc(t('发现已有同步谱系——将加入', 'Existing sync lineage found — you will join it')) + '</div><div class="kv">' +
        esc(t('谱系版本：', 'Lineage rev: ')) + '<b>' + esc(String(j.rev)) + '</b>' +
        (j.byDevid ? ' · ' + esc(t('最近设备：', 'last device: ')) + '<span class="mono">' + esc(String(j.byDevid).slice(0, 16)) + '…</span>' : '') +
        (j.ts ? ' · ' + esc(fmtLocal(j.ts)) : '') +
        '<br>' + esc(t('加入后立即应用其最新配置；口令需与该谱系一致。', 'Joining applies its latest config immediately; the passphrase must match this lineage.')) + '</div></div>'
    } else if (j.state === 'new') {
      card = '<div class="syncpre new"><div class="t">ℹ ' + esc(t('空目标——将新建谱系（本机为第 1 版）', 'Empty target — a new lineage will be created (this machine is rev 1)')) + '</div><div class="kv">' +
        esc(t('新建后以本机当前配置为首版加密推送；其他机器用同一目录 + 同一口令即可加入。', 'Your current config is pushed as rev 1; other machines join with the same folder + passphrase.')) + '</div></div>'
    } else if (j.state === 'warn') {
      card = '<div class="syncpre warn"><div class="t">⚠ ' + esc(t('目录存在，但还不是同步目标（孤岛风险）', 'Folder exists but is not a sync target yet (island risk)')) + '</div><div class="kv">' +
        esc(t('常见原因：网盘客户端还没把这个文件夹同步到本机，或路径选在了别的位置。若其他机器已在用这套同步，请先等网盘下载完成再检查；仍要继续将新建独立谱系，与其他机器互不同步（不丢数据，但等于白配）。', 'Common cause: the drive client has not synced this folder down yet, or the path points elsewhere. If other machines already sync here, wait for the drive to finish first; continuing creates a separate lineage that will NOT sync with them (no data loss, but effectively useless).')) + '</div></div>'
    } else {
      card = '<div class="syncpre errp"><div class="t">✗ ' + esc(t('目录不存在或无法读取', 'Folder does not exist or is unreadable')) + '</div><div class="kv">' +
        esc(t('请确认路径拼写与网盘客户端的同步状态后再试。', 'Check the path spelling and your drive client sync status, then retry.')) + '</div></div>'
    }
    document.getElementById('syncPreSlot').innerHTML = plainWarn + card + '<div id="syncPassArea"></div>'
    var area = document.getElementById('syncPassArea')
    if (j.state === 'join') area.innerHTML = syncPassOne()
    else if (j.state === 'new') area.innerHTML = syncPassTwo('')
    else if (j.state === 'warn') {
      area.innerHTML = '<div style="margin-bottom:10px"><label class="flabel" style="display:flex;gap:6px;align-items:flex-start"><input type="checkbox" id="syncAck" style="margin-top:3px"><span>' + esc(t('我确认该目录就是要在本机新建的同步目标（不是已有同步的盘）', 'I confirm this folder is a fresh sync target on this machine (not an existing synced drive)')) + '</span></label></div><div id="syncPassTwoWrap" class="hidden">' + syncPassTwo('hidden') + '</div>'
      var ack = document.getElementById('syncAck')
      ack.addEventListener('change', function () { document.getElementById('syncPassTwoWrap').classList.toggle('hidden', !ack.checked) })
    } else return
    var p1 = document.getElementById('syncPass1')
    if (p1) {
      var go = document.getElementById('syncGoBtn')
      var gate = function () { if (go) go.disabled = !p1.value }
      p1.addEventListener('input', gate)
      gate()
    }
    var p2 = document.getElementById('syncPass2')
    if (p2) {
      var hint = document.getElementById('syncPassHint')
      p2.addEventListener('input', function () {
        var weak = p2.value.length > 0 && (p2.value.length < 8 || /^\d+$/.test(p2.value))
        hint.hidden = !weak
      })
    }
    var goBtn = document.getElementById('syncGoBtn')
    if (goBtn) goBtn.onclick = function () { syncDoSetup() }
    syncMsg('')
  }

  function syncPassOne() {
    return '<div style="margin-bottom:10px"><span class="flabel">' + esc(t('同步口令（加入既有谱系，与源机相同）', 'Sync passphrase (join an existing lineage; same as the source machine)')) + '</span><input type="password" id="syncPass1" autocomplete="off" style="display:block;width:100%;margin-top:4px"></div>' +
      '<div class="actions right"><button type="button" class="btn small primary" id="syncGoBtn" disabled>' + esc(t('加入同步', 'Join sync')) + '</button></div>'
  }

  function syncPassTwo() {
    return '<div style="margin-bottom:10px"><span class="flabel">' + esc(t('设置同步口令（输入不回显；遗忘则已同步密文无法恢复）', 'Set the sync passphrase (not echoed; a forgotten passphrase means the synced ciphertext is unrecoverable)')) + '</span><input type="password" id="syncPass1" autocomplete="new-password" style="display:block;width:100%;margin-top:4px"></div>' +
      '<div style="margin-bottom:10px"><span class="flabel">' + esc(t('再输一遍确认', 'Repeat to confirm')) + '</span><input type="password" id="syncPass2" autocomplete="new-password" style="display:block;width:100%;margin-top:4px"></div>' +
      '<p class="shint hidden" id="syncPassHint" style="color:var(--warn);margin:0 0 10px">' + esc(t('口令偏弱（短于 8 位或纯数字）：建议混合字母、数字与符号（非阻断提醒）。', 'Weak passphrase (under 8 chars or digits only): mixing letters, digits and symbols is recommended (non-blocking).')) + '</p>' +
      '<div class="actions right"><button type="button" class="btn small primary" id="syncGoBtn" disabled>' + esc(t('新建并推送第 1 版', 'Create and push rev 1')) + '</button></div>'
  }

  function syncDoSetup() {
    if (!syncPreState) return
    var p1 = (document.getElementById('syncPass1') || {}).value || ''
    var p2 = (document.getElementById('syncPass2') || {}).value || ''
    if (!p1) return syncMsg(t('请输入同步口令', 'Enter the sync passphrase'))
    if (syncPreState.state !== 'join' && p1 !== p2) return syncMsg(t('两次输入的口令不一致', 'The two passphrases do not match'))
    if (syncPreState.kind === 'webdav' && !syncPreState.password) syncPreState.password = (document.getElementById('syncWdPass') || {}).value || ''
    var btn = document.getElementById('syncGoBtn')
    if (btn) btn.disabled = true
    syncMsg(t('正在连接同步目标并收敛…', 'Connecting to the sync target and converging…'))
    api('/sync/setup', { method: 'POST', timeoutMs: 60000, body: JSON.stringify({ kind: syncPreState.kind, dir: syncPreState.dir, url: syncPreState.url, username: syncPreState.username, password: syncPreState.username ? (document.getElementById('syncWdPass') || {}).value || '' : undefined, passphrase: p1 }) })
      .then(function (r) {
        // 本地 view 最小补丁：2s overview 轮询带回权威值
        var label = syncPreState.kind === 'webdav' ? syncPreState.url + (syncPreState.webdavDir ? '/' + syncPreState.webdavDir : '') : syncPreState.dir
        view.sync = { mode: 'target', paused: false, lastAppliedRev: r.rev, targetLabel: label, devid: (view.sync && view.sync.devid) || null, lastPushTs: null, lastPullTs: null, lastConflictTs: null, lastError: null }
        syncPillRefresh()
        syncRenderDone(r)
        if (typeof load === 'function') load()
      })
      .catch(function (e) {
        if (btn) btn.disabled = false
        syncMsg(e.message)
      })
  }

  // 完成页：加入/新建两种验收态（视觉与文案明确区分，消灭 CLI 时代的歧义）
  function syncRenderDone(r) {
    document.getElementById('syncPanelBody').innerHTML =
      (r.joined
        ? '<div class="syncpre join" style="text-align:center;padding:16px"><div class="t" style="justify-content:center">✓ ' + esc(t('已加入多机同步（第 {rev} 版）', 'Joined multi-machine sync (rev {rev})', { rev: r.rev })) + '</div><div class="kv">' +
          esc(t('已应用其他机器的最新配置：{p} 个服务 · {r} 条路由 · key 已按本机存储重存。此后改动自动双向同步（本机改动即时推 · 其他机器约 2 分钟内拉到）。', 'Applied the other machines latest config: {p} providers · {r} routes · keys re-stored for this machine. Changes now sync both ways (local edits push instantly; other machines catch up within ~2 minutes).', { p: r.providers, r: r.profiles })) + '</div></div>'
        : '<div class="syncpre new" style="text-align:center;padding:16px"><div class="t" style="justify-content:center">✓ ' + esc(t('多机同步已开启（本机为第 1 版）', 'Multi-machine sync is on (this machine is rev 1)')) + '</div><div class="kv">' +
          esc(t('已把本机当前配置加密推送为第 1 版。其他机器：装好网盘客户端后在本机打开此面板，填同一目录与同一口令即可加入。', 'Your current config was pushed encrypted as rev 1. Other machines: after the drive client syncs, open this panel there and enter the same folder + passphrase to join.')) + '</div></div>') +
      (r.envKeyRefs && r.envKeyRefs.length ? '<p class="shint" style="color:var(--warn)">' + esc(t('以下服务的 key 走环境变量引用，不随同步迁移：', 'These services reference keys via env vars, which do not travel with sync: ')) + esc(r.envKeyRefs.join(', ')) + '</p>' : '') +
      (r.missingKeys && r.missingKeys.length ? '<p class="shint" style="color:var(--warn)">' + esc(t('以下服务的 key 未能随包迁移（导出机上已读取不到），导入后需补填：', 'These service keys could not travel (unreadable at the source); re-enter them after joining: ')) + esc(r.missingKeys.join(', ')) + '</p>' : '') +
      '<p class="shint">' + esc(t('同步口令请妥善保管——遗忘后已同步密文无法恢复（无后门）。', 'Keep the sync passphrase safe — a forgotten passphrase means the synced ciphertext is unrecoverable (no backdoor).')) + '</p>' +
      '<div class="actions right"><button type="button" class="btn small" id="syncDoneBtn">' + esc(t('查看同步状态', 'View sync status')) + '</button></div>'
    document.getElementById('syncDoneBtn').onclick = function () {
      var s = view && view.sync
      if (s && s.mode !== 'off') syncRenderStatus()
    }
    syncMsg('')
  }

  // ===== 解除同步（工业级两步确认）：仅本机退出 + 自动备份 + 审计 =====
  function syncRenderDetach() {
    var s = view && view.sync
    document.getElementById('syncPanelBody').innerHTML =
      '<div class="syncpre errp">' +
        '<div class="t">' + esc(t('确认解除本机的多机同步？', 'Detach multi-machine sync on this machine?')) + '</div>' +
        '<div class="kv">' +
          esc(t('解除后：本机停止推拉并清空本机同步状态（解除前自动备份到 sync.json.bak-时间戳）；网盘上的谱系与其他机器完全不受影响；本机现有配置原样保留。之后随时可「重新配置…」用同一目录与口令再次加入。', 'After detaching: this machine stops push/pull and its sync state is cleared (auto-backed up to sync.json.bak-<timestamp>); the lineage on the drive and other machines are untouched; local config stays as is. You can re-join anytime via Reconfigure with the same folder + passphrase.')) +
        '</div>' +
      '</div>' +
      '<div class="kvrows">' +
        (s && s.targetLabel ? '<div>' + esc(t('将解除的目标：', 'Target to detach: ')) + '<b>' + esc(s.targetLabel) + '</b></div>' : '') +
        (s && s.devid ? '<div>' + esc(t('本机设备：', 'This device: ')) + '<span class="mono">' + esc(s.devid) + '</span></div>' : '') +
      '</div>' +
      '<div class="actions right">' +
        '<button type="button" class="btn small" id="syncDetachCancel">' + esc(t('取消', 'Cancel')) + '</button>' +
        '<button type="button" class="btn small danger" id="syncDetachGo">' + esc(t('确认解除', 'Detach')) + '</button>' +
      '</div>'
    document.getElementById('syncDetachCancel').onclick = function () { syncRenderStatus() }
    document.getElementById('syncDetachGo').onclick = function () {
      var btn = document.getElementById('syncDetachGo')
      btn.disabled = true
      api('/sync/detach', { method: 'POST', timeoutMs: 30000 })
        .then(function (r) {
          view.sync = null
          syncPillRefresh()
          document.getElementById('syncPanelBody').innerHTML =
            '<div class="syncpre errp" style="text-align:center;padding:16px">' +
              '<div class="t">✓ ' + esc(t('已解除本机的多机同步', 'Multi-machine sync detached on this machine')) + '</div>' +
              '<div class="kv">' + esc(t('推拉已停止，本机配置保持不变；网盘谱系与其他机器不受影响。', 'Push/pull stopped; local config untouched; the drive lineage and other machines are unaffected.')) +
              (r.backup ? '<br>' + esc(t('解除前的状态已备份：', 'Pre-detach state backed up: ')) + '<span class="mono">' + esc(r.backup) + '</span>' : '') + '</div>' +
            '</div>' +
            '<div class="actions right"><button type="button" class="btn small" id="syncRejoinBtn">' + esc(t('重新配置…', 'Reconfigure…')) + '</button></div>'
          var re = document.getElementById('syncRejoinBtn')
          if (re) re.onclick = function () { syncRenderWizard() }
          if (typeof load === 'function') load()
        })
        .catch(function (e) {
          btn.disabled = false
          syncMsg(e.message)
        })
    }
  }
`
