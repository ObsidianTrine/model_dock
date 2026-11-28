/**
 * Web 控制台 · evolve.ts —— 元数据进化区块（model-meta-evolution 任务 6，仿 clients.ts 按域分文件先例）。
 * UI_JS_EVOLVE：实测/目录对账差异提案的审阅面：列表 + 字段 diff + 批准/拒绝 + 空态 + 未开启引导。
 * 片段为模板字面量源文本：gen-ui-min.mjs 按 ORDER 拼装；勿改动片段内换行/转义/次序。
 * 数据不走 overview 主载荷：提案由每日对账 tick 低频产出，独立轻端点按需拉取（load + visibilitychange）。
 */
export const UI_JS_EVOLVE = `  var evolveData = null // 最近一次 /evolve/proposals 响应（{ok, enabled, proposals}）

  function loadEvolve() {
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
    if (count) {
      count.textContent = ps.length + ' ' + t('待审', 'pending')
      count.hidden = ps.length === 0
    }
    // 总闸未开：不渲染空态（空态语义 = 开着但暂无提案），给可操作的开户引导
    if (d && d.enabled === false) {
      box.innerHTML = '<p class="empty">' + esc(t('元数据进化未开启。在 config.toml 里加 [evolve] 段并设 enabled = true 后，探针实测与模型目录对出的差异才会生成提案；当前不产生任何提案。', 'Metadata evolution is off. Add an [evolve] section with enabled = true in config.toml; only then do probe/catalog differences become proposals. Nothing runs right now.')) + '</p>'
      return
    }
    if (!ps.length) {
      box.innerHTML = '<p class="empty">' + esc(t('无待审提案', 'No pending proposals')) + '</p>'
      return
    }
    box.innerHTML = ps.map(function (p) {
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
    Array.prototype.forEach.call(box.querySelectorAll('[data-evapprove]'), function (b) {
      b.onclick = function () { evolveDecide('approve', b.getAttribute('data-evapprove')) }
    })
    Array.prototype.forEach.call(box.querySelectorAll('[data-evreject]'), function (b) {
      b.onclick = function () { evolveDecide('reject', b.getAttribute('data-evreject')) }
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
