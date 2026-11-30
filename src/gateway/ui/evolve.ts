/**
 * Web 控制台 · evolve.ts —— 元数据进化区块（model-meta-evolution 任务 6，仿 clients.ts 按域分文件先例）。
 * UI_JS_EVOLVE：实测/目录对账差异提案的审阅面：列表 + 字段 diff + 批准/拒绝 + 空态 + 未开启引导。
 * 片段为模板字面量源文本：gen-ui-min.mjs 按 ORDER 拼装；勿改动片段内换行/转义/次序。
 * 数据不走 overview 主载荷：提案由每日对账 tick 低频产出，独立轻端点按需拉取（load + visibilitychange）。
 */
export const UI_JS_EVOLVE = `  var evolveData = null // 最近一次 /evolve/proposals 响应（{ok, enabled, proposals}）

  function loadEvolve() {
    // 暂隐守卫（2026-11-30 船东决策）：面板卡 hidden 时零请求零渲染——恢复入口=page.ts 删 hidden，
    // 接线元素全保留，删后此处自然恢复拉取（visibilitychange/首屏两条路径都过本守卫）
    var card = document.getElementById('evolveCard')
    if (card && card.hidden) return Promise.resolve()
    return api('/evolve/proposals').then(function (r) {
      evolveData = r
      renderEvolve()
    }).catch(function () { /* 拉取失败静默：区块保持原状（打开页面的可见性恢复时重试） */ })
  }

  function evolveFieldLabel(f) {
    return f === 'context_window' ? t('上下文窗口', 'Context window')
      : f === 'max_output' ? t('最大输出', 'Max output')
      : t('能力', 'Capabilities')
  }

  // diff 值文本：能力数组顿号连接；旧值缺失（补全类提案）显示「未声明」
  function evolveValText(field, v) {
    if (field === 'capabilities') return Array.isArray(v) && v.length ? v.join('、') : t('（无标签）', '(no tags)')
    if (v === null || v === undefined) return t('（未声明）', '(unset)')
    return String(v)
  }

  function setEvolveMsg(text, cls) {
    var el = document.getElementById('evolveMsg')
    if (el) { el.textContent = text || ''; el.className = cls === 'err' ? 'testline err' : 'testline' }
  }

  function renderEvolve() {
    var box = document.getElementById('evolveBox')
    var count = document.getElementById('evolveCount')
    if (!box) return
    var d = evolveData
    var ps = (d && d.proposals) || []
    // 待确认花费单（confirm 模式）：无人在场的自动/周期 ctx 触发在此等人工放行——手动路径
    // 已在弹层/CLI 当场确认（probe/run 二段打放行标记），不再产生此类票（evolve-confirm-inline）
    var pends = (d && d.pendings) || []
    if (count) {
      count.textContent = (ps.length + pends.length) + ' ' + t('待审', 'pending')
      count.hidden = ps.length + pends.length === 0
    }
    // 总闸未开：不渲染空态（空态语义 = 开着但暂无提案），给可操作的开户引导
    if (d && d.enabled === false) {
      box.innerHTML = '<p class="empty">' + esc(t('元数据进化未开启。在 config.toml 里加 [evolve] 段并设 enabled = true 后，探针实测与模型目录对出的差异才会生成提案；当前不产生任何提案。', 'Metadata evolution is off. Add an [evolve] section with enabled = true in config.toml; only then do probe/catalog differences become proposals. Nothing runs right now.')) + '</p>'
      return
    }
    if (!ps.length && !pends.length) {
      box.innerHTML = '<p class="empty">' + esc(t('无待审提案', 'No pending proposals')) + '</p>'
      return
    }
    // 待确认花费卡排在提案前（更紧急：放行窗口 30 分钟 TTL）；提案行结构保持不变
    var html = pends.map(function (p) {
      return '<div class="service"><div class="info"><span class="name">' + esc(p.provider) + ' / ' + esc(p.model) + '</span> ' +
        '<span class="pill warn">' + esc(t('待确认花费', 'Pending spend')) + '</span>' +
        '<br><span class="meta">' + esc(t('垫包预估 ', 'Pad estimate ')) + (p.estimate != null ? p.estimate : '?') + esc(t(' tokens · 批准后 30 分钟内放行', ' tokens · approval releases it for 30 minutes')) + '</span></div>' +
        '<span><button class="btn small primary" data-evconfirm="' + esc(p.id) + '" title="' +
        t('放行该模型的垫包探测：30 分钟内有效，过期未用需重新触发生成', 'Release the padded probe for this model: valid for 30 minutes; re-trigger to create a fresh one after expiry') + '">' + esc(t('批准', 'Approve')) + '</button></span></div>'
    }).join('')
    html += ps.map(function (p) {
      var sev = p.severity === 'warn'
        ? '<span class="pill warn">' + t('冲突', 'Conflict') + '</span> '
        : '<span class="pill dim">' + t('信息', 'Info') + '</span> '
      var diff = '<span>' + esc(evolveValText(p.field, p.old_value)) + ' → <b>' + esc(evolveValText(p.field, p.new_value)) + '</b></span>'
      var meta = t('来源 ', 'Source ') + esc(p.source) + ' · ' + fmtLocal(new Date(p.at).toISOString())
      return '<div class="service"><div class="info"><span class="name">' + esc(p.provider) + ' / ' + esc(p.model) + '</span> ' + sev +
        '<br><span class="meta">' + esc(evolveFieldLabel(p.field)) + '：' + diff + ' · ' + meta + '</span></div>' +
        '<span><button class="btn small primary" data-evapprove="' + esc(p.id) + '" title="' +
        t('把该值固化进本地沉淀层（model-meta.json），之后实测过期也按它兜底', 'Settle this value into the local metadata store (model-meta.json); it stays as the fallback even after probe results expire') + '">' + t('批准', 'Approve') + '</button> ' +
        '<button class="btn small danger" data-evreject="' + esc(p.id) + '" title="' +
        t('拒绝该差异：同样的（字段，旧值 → 新值）以后不再提案', 'Reject this diff: the same (field, old → new) will never be proposed again') + '">' + t('拒绝', 'Reject') + '</button></span></div>'
    }).join('')
    box.innerHTML = html
    Array.prototype.forEach.call(box.querySelectorAll('[data-evconfirm]'), function (b) {
      b.onclick = function () { evolveConfirmSpend(b.getAttribute('data-evconfirm')) }
    })
    Array.prototype.forEach.call(box.querySelectorAll('[data-evapprove]'), function (b) {
      b.onclick = function () { evolveDecide('approve', b.getAttribute('data-evapprove')) }
    })
    Array.prototype.forEach.call(box.querySelectorAll('[data-evreject]'), function (b) {
      b.onclick = function () { evolveDecide('reject', b.getAttribute('data-evreject')) }
    })
  }

  // 待确认花费批准：点击即执行（同 evolveDecide 先例），成功 toast + 重拉；错误写本区块 msg 槽
  function evolveConfirmSpend(id) {
    setEvolveMsg('')
    api('/evolve/confirm', { method: 'POST', body: JSON.stringify({ id: id }) })
      .then(function () {
        toast('✓ ' + t('已放行：30 分钟内该模型的垫包探测直接执行', 'Released: padded probes for this model run directly for 30 minutes'), true)
        return loadEvolve()
      })
      .catch(function (e) {
        setEvolveMsg(t('放行失败：', 'Approval failed: ') + e.message, 'err')
      })
  }

  // 批准/拒绝：点击即执行（同 clients.ts detach 先例），成功 toast + 重拉列表；错误写本区块
  // msg 槽（#evolveMsg）——区块动作的错误就地可见，不出全局 toast（弹层提示归宿同源纪律）
  function evolveDecide(op, id) {
    setEvolveMsg('')
    api('/evolve/' + op, { method: 'POST', body: JSON.stringify({ id: id }) })
      .then(function () {
        toast('✓ ' + (op === 'approve'
          ? t('已批准并固化', 'Approved and settled')
          : t('已拒绝，该差异不再提示', 'Rejected; this diff will not be proposed again')), true)
        return loadEvolve()
      })
      .catch(function (e) {
        setEvolveMsg((op === 'approve' ? t('批准失败：', 'Approve failed: ') : t('拒绝失败：', 'Reject failed: ')) + e.message, 'err')
      })
  }

`
