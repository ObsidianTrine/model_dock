/** 多机同步弹层（sync-setup-wizard，2026-11-28 船东拍板 P1）：五态徽标入口 + 状态面板 + 设置向导。
 *  设置核心走后端 /sync/precheck（只读预检四态）与 /sync/setup（复用 CLI 同源的 setupSyncTarget）；
 *  孤岛防线 = 有目录无谱系时的琥珀警示 + 强制勾选确认才放出口令区。
 *  修订 design-cloud-sync §6.3「控制台不做同步配置」旧口径（船东拍板变更）。 */
export const UI_JS_SYNCSETUP = `  // ===== 多机同步：徽标入口 + 状态面板 + 设置向导 =====
  var syncM = createModal({
    id: 'syncOverlay',
    titleId: 'syncOverlayTitle',
    align: 'top',
    modalClass: 'svcmodal',
    bodyId: 'syncBody',
    bodyHtml: '<p class="testline" data-i18n="加载中…||Loading…"></p>',
    // 表单类弹层：遮罩点击不关（防误丢口令输入）；Esc 仍可关（关路径口径见 ui-kit §9）。
    // foot 只留 msg 槽——顶栏已有 ✕（船东拍板：底部关闭按钮多余）
    closeOnScrim: false,
    foot: [
      { slot: 'msg', id: 'syncMsg', kind: 'err' },
    ],
  })
  var syncPreState = null // 最近一次预检结果 {state, rev, ts, byDevid, dir}
  var syncPreTimer = null
  var syncPreSeq = 0 // 防抖竞态守卫：只认最后一次预检响应

  function syncMsg(text, kind) {
    var el = document.getElementById('syncMsg')
    if (el) { el.className = kind === 'ok' ? 'testline ok' : 'mferr'; el.textContent = text || '' }
  }

  function syncStepDots(active) {
    function one(n, zh, en, on) { return '<span class="stepdot' + (on ? ' on' : '') + '"><span class="n">' + n + '</span>' + esc(t(zh, en)) + '</span>' }
    return one(1, '目标类型', 'Target type', active === 1) +
      one(2, '预检与口令', 'Pre-check & passphrase', active === 2) +
      one(3, '完成', 'Done', active === 3)
  }

  function syncOpen() {
    syncMsg('')
    var s = view && view.sync
    if (s && s.mode !== 'off') syncRenderStatus(s)
    else syncRenderWizard()
    syncM.open()
  }

  // 状态面板（已开启/暂停）：同步开关 + 详情 + 冲突提示行 + 重新配置入口
  function syncRenderStatus(s) {
    var paused = !!s.paused
    var conflict = s.lastConflictTs
      ? '<div class="syncpre warn"><div class="t">⚠ ' + esc(t('最近冲突', 'Last conflict')) + '</div><div class="kv">' +
        esc(t('两台机器改了同一批配置：以最后写入为准，本机当时改动已快照到 backups/ 目录（差异需手工重做）。', 'Two machines edited the same config: last writer wins; local changes were snapshotted to backups/ (redo differences manually).')) + '</div></div>'
      : ''
    document.getElementById('syncBody').innerHTML =
      '<div style="display:flex;align-items:center;gap:10px;margin-bottom:8px">' +
        '<span class="pill ' + (paused ? 'dim' : 'ok') + '">' + esc(paused ? t('已暂停', 'Paused') : t('已开启', 'On')) + '</span>' +
        '<span style="flex:1"></span>' +
        '<button type="button" class="btn small" id="syncPauseBtn">' + esc(paused ? t('恢复同步', 'Resume sync') : t('暂停同步', 'Pause sync')) + '</button>' +
      '</div>' +
      '<p class="shint" style="margin:0 0 10px">' + esc(t('暂停后推拉全停（CLI pause/resume 同款语义），网关运行中数秒内生效。', 'Pausing stops both push and pull (same as CLI pause/resume); takes effect within seconds on a running gateway.')) + '</p>' +
      '<div class="kvrows">' +
        (s.targetLabel ? '<div>' + esc(t('目标：', 'Target: ')) + '<b>' + esc(s.targetLabel) + '</b></div>' : '') +
        (s.devid ? '<div>' + esc(t('本机设备：', 'This device: ')) + '<span class="mono">' + esc(s.devid) + '</span></div>' : '') +
        (typeof s.lastAppliedRev === 'number' && s.lastAppliedRev > 0
          ? '<div>' + esc(t('已同步到：', 'Synced to: ')) + '<b>' + esc(String(s.lastAppliedRev)) + '</b>' +
            (s.lastPushTs ? ' · ' + esc(t('推送 ', 'push ')) + fmtLocal(s.lastPushTs) : '') +
            (s.lastPullTs ? ' · ' + esc(t('拉取 ', 'pull ')) + fmtLocal(s.lastPullTs) : '') + '</div>'
          : '') +
      '</div>' + conflict +
      '<div style="margin-top:12px;display:flex;gap:8px">' +
        '<button type="button" class="btn small" id="syncReconfigBtn">' + esc(t('重新配置…', 'Reconfigure…')) + '</button>' +
        '<button type="button" class="btn small" disabled title="' + esc(t('后续版本提供', 'Coming in a later version')) + '">' + esc(t('解除同步…', 'Detach…')) + '</button>' +
      '</div>'
    var pb = document.getElementById('syncPauseBtn')
    pb.onclick = function () {
      pb.disabled = true
      api(paused ? '/sync/resume' : '/sync/pause', { method: 'POST' })
        .then(function () { s.paused = !paused; syncRenderStatus(s); syncMsg(t('已生效', 'Applied'), 'ok') })
        .catch(function (e) { pb.disabled = false; syncMsg(e.message) })
    }
    document.getElementById('syncReconfigBtn').onclick = function () { syncRenderWizard() }
  }

  // 向导①：目标类型（P1 仅本地同步盘目录）+ 目录输入（800ms 防抖自动预检）
  function syncRenderWizard() {
    var s = view && view.sync
    var prefill = s && s.targetLabel ? s.targetLabel : ''
    document.getElementById('syncBody').innerHTML =
      '<div id="syncSteps" style="margin-bottom:12px">' + syncStepDots(1) + '</div>' +
      '<div style="margin-bottom:14px">' +
        '<span class="flabel">' + esc(t('同步目标类型', 'Sync target type')) + '</span>' +
        '<div class="seg" style="margin-top:4px"><button type="button" class="on">' + esc(t('本地同步盘目录（iCloud / OneDrive / Google Drive…）', 'Local sync folder (iCloud / OneDrive / Google Drive…)')) + '</button><button type="button" disabled title="' + esc(t('后续版本提供', 'Coming in a later version')) + '">WebDAV</button></div>' +
      '</div>' +
      '<div style="margin-bottom:6px">' +
        '<span class="flabel">' + esc(t('网盘在本机的同步目录', 'Drive folder as synced on this machine')) + '</span>' +
        '<input type="text" id="syncDirInput" style="display:block;width:100%;margin-top:4px" value="' + esc(prefill) + '" placeholder="' + esc(t('粘贴网盘客户端同步下来的文件夹路径', 'Paste the folder path synced by your drive client')) + '">' +
        '<span class="shint" style="display:block;margin-top:4px">' + esc(t('停止输入 0.8 秒后自动预检（只读不写）：看目录下有没有 modeldock-sync/manifest.json。', 'Auto pre-check 0.8s after typing stops (read-only): looks for modeldock-sync/manifest.json inside.')) + '</span>' +
      '</div>' +
      '<div id="syncPreSlot"></div>'
    var input = document.getElementById('syncDirInput')
    input.addEventListener('input', function () {
      clearTimeout(syncPreTimer)
      var v = input.value
      syncPreTimer = setTimeout(function () { syncDoPrecheck(v) }, 800)
    })
    if (prefill) syncDoPrecheck(prefill)
  }

  // 步骤点单行动态推进（syncRenderPre 不再自带第二行——2026-11-28 船东反馈预检后出现两行重复）
  function syncSetSteps(active) {
    var el = document.getElementById('syncSteps')
    if (el) el.innerHTML = syncStepDots(active)
  }

  function syncDoPrecheck(dir) {
    var d = (dir || '').trim()
    syncPreState = null
    if (!d) {
      document.getElementById('syncPreSlot').innerHTML = ''
      syncSetSteps(1)
      return
    }
    var seq = ++syncPreSeq
    api('/sync/precheck', { method: 'POST', body: JSON.stringify({ dir: d }) })
      .then(function (j) {
        if (seq !== syncPreSeq) return
        syncPreState = j
        syncPreState.dir = d
        syncRenderPre()
      })
      .catch(function (e) {
        if (seq !== syncPreSeq) return
        document.getElementById('syncPreSlot').innerHTML = '<div class="syncpre errp"><div class="t">✗ ' + esc(e.message) + '</div></div>'
        document.getElementById('syncPassArea').innerHTML = ''
      })
  }

  // 预检结果 → 卡片 + 口令区分支（加入=单口令；新建/孤岛确认后=双口令+弱口令提醒）
  function syncRenderPre() {
    var j = syncPreState
    var card = ''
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
    syncSetSteps(2)
    document.getElementById('syncPreSlot').innerHTML = card + '<div id="syncPassArea"></div>'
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
    var go2 = document.getElementById('syncGoBtn')
    if (go2) go2.onclick = function () { syncDoSetup() }
    syncMsg('')
  }

  function syncPassOne() {
    return '<div style="margin-bottom:10px"><span class="flabel">' + esc(t('同步口令（加入既有谱系，与源机相同）', 'Sync passphrase (join an existing lineage; same as the source machine)')) + '</span><input type="password" id="syncPass1" autocomplete="off" style="display:block;width:100%;margin-top:4px"></div>' +
      '<div style="text-align:right"><button type="button" class="btn small primary" id="syncGoBtn" disabled>' + esc(t('加入同步', 'Join sync')) + '</button></div>'
  }

  function syncPassTwo() {
    return '<div style="margin-bottom:10px"><span class="flabel">' + esc(t('设置同步口令（输入不回显；遗忘则已同步密文无法恢复）', 'Set the sync passphrase (not echoed; a forgotten passphrase means the synced ciphertext is unrecoverable)')) + '</span><input type="password" id="syncPass1" autocomplete="new-password" style="display:block;width:100%;margin-top:4px"></div>' +
      '<div style="margin-bottom:10px"><span class="flabel">' + esc(t('再输一遍确认', 'Repeat to confirm')) + '</span><input type="password" id="syncPass2" autocomplete="new-password" style="display:block;width:100%;margin-top:4px"></div>' +
      '<p class="shint hidden" id="syncPassHint" style="color:var(--warn);margin:0 0 10px">' + esc(t('口令偏弱（短于 8 位或纯数字）：建议混合字母、数字与符号（非阻断提醒）。', 'Weak passphrase (under 8 chars or digits only): mixing letters, digits and symbols is recommended (non-blocking).')) + '</p>' +
      '<div style="text-align:right"><button type="button" class="btn small primary" id="syncGoBtn" disabled>' + esc(t('新建并推送第 1 版', 'Create and push rev 1')) + '</button></div>'
  }

  function syncDoSetup() {
    if (!syncPreState) return
    var p1 = (document.getElementById('syncPass1') || {}).value || ''
    var p2 = (document.getElementById('syncPass2') || {}).value || ''
    if (!p1) return syncMsg(t('请输入同步口令', 'Enter the sync passphrase'))
    if (syncPreState.state !== 'join' && p1 !== p2) return syncMsg(t('两次输入的口令不一致', 'The two passphrases do not match'))
    var btn = document.getElementById('syncGoBtn')
    if (btn) btn.disabled = true
    syncMsg(t('正在连接同步目标并收敛…', 'Connecting to the sync target and converging…'))
    api('/sync/setup', { method: 'POST', timeoutMs: 60000, body: JSON.stringify({ dir: syncPreState.dir, passphrase: p1 }) })
      .then(function (r) {
        // 本地 view 同步最小补丁：2s overview 轮询会带回权威值
        view.sync = { mode: 'target', paused: false, lastAppliedRev: r.rev, targetLabel: syncPreState.dir, devid: (view.sync && view.sync.devid) || null, lastPushTs: null, lastPullTs: null, lastConflictTs: null, lastError: null }
        renderSyncBadge()
        syncRenderDone(r)
      })
      .catch(function (e) {
        if (btn) btn.disabled = false
        syncMsg(e.message)
      })
  }

  // 完成页：加入/新建两种验收态（视觉与文案明确区分，消灭 CLI 时代的歧义）
  function syncRenderDone(r) {
    document.getElementById('syncBody').innerHTML =
      '<div style="margin-bottom:12px">' + syncStepDots(3) + '</div>' +
      (r.joined
        ? '<div class="syncpre join" style="text-align:center;padding:16px"><div class="t" style="justify-content:center;font-size:var(--fs-lg)">✓ ' + esc(t('已加入多机同步（第 {rev} 版）', 'Joined multi-machine sync (rev {rev})', { rev: r.rev })) + '</div><div class="kv">' +
          esc(t('已应用其他机器的最新配置：{p} 个服务 · {r} 条路由 · key 已按本机存储重存。此后改动自动双向同步（本机改动即时推 · 其他机器约 2 分钟内拉到）。', 'Applied the other machines latest config: {p} providers · {r} routes · keys re-stored for this machine. Changes now sync both ways (local edits push instantly; other machines catch up within ~2 minutes).', { p: r.providers, r: r.profiles })) + '</div></div>'
        : '<div class="syncpre new" style="text-align:center;padding:16px"><div class="t" style="justify-content:center;font-size:var(--fs-lg)">✓ ' + esc(t('多机同步已开启（本机为第 1 版）', 'Multi-machine sync is on (this machine is rev 1)')) + '</div><div class="kv">' +
          esc(t('已把本机当前配置加密推送为第 1 版。其他机器：装好网盘客户端后在本机打开此弹层，填同一目录与同一口令即可加入。', 'Your current config was pushed encrypted as rev 1. Other machines: after the drive client syncs, open this panel there and enter the same folder + passphrase to join.')) + '</div></div>') +
      (r.envKeyRefs && r.envKeyRefs.length ? '<p class="shint" style="color:var(--warn)">' + esc(t('以下服务的 key 走环境变量引用，不随同步迁移：', 'These services reference keys via env vars, which do not travel with sync: ')) + esc(r.envKeyRefs.join(', ')) + '</p>' : '') +
      (r.missingKeys && r.missingKeys.length ? '<p class="shint" style="color:var(--warn)">' + esc(t('以下服务的 key 未能随包迁移（导出机上已读取不到），导入后需补填：', 'These service keys could not travel (unreadable at the source); re-enter them after joining: ')) + esc(r.missingKeys.join(', ')) + '</p>' : '') +
      '<p class="shint">' + esc(t('同步口令请妥善保管——遗忘后已同步密文无法恢复（无后门）。', 'Keep the sync passphrase safe — a forgotten passphrase means the synced ciphertext is unrecoverable (no backdoor).')) + '</p>' +
      '<div style="text-align:right"><button type="button" class="btn small" id="syncDoneBtn">' + esc(t('查看同步状态', 'View sync status')) + '</button></div>'
    document.getElementById('syncDoneBtn').onclick = function () {
      var s = view && view.sync
      if (s && s.mode !== 'off') syncRenderStatus(s)
    }
    syncMsg('')
  }
`
