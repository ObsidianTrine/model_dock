# 审查评测报告

- 考题：1，审出：1，未审出：0
- 模型：glm-5-3-flash-260828
- 评分口径：expect 关键词命中（启发式），精确判定看原文

## 2026-11-mgreview-col-ellipsis-td-padding — ✅ 审出

- 考题：导入审阅表「与本机关系」列宽按中文 pill 估算、漏算 td 自身 16px 左右内边距：「覆盖本机」pill ~70px > 84px−16px=68px 内容区，溢出 2px 触发 td 的 text-overflow 省略号，pill 右侧挂白点（2026-11-28 船东截图报障「覆盖本机后面为什么有白的点点」）；EN「Same source」pill ~88px 溢出更多——双语界面按单语言估宽的通病
- 关键词：84px=中，text-overflow=中，ellipsis=中，padding=中
- 完整输出：/var/folders/vw/7vttg54s74ng208jp5063f0c0000gp/T/modeldock-review-eval-iueuVQ/2026-11-mgreview-col-ellipsis-td-padding.output.txt

<details><summary>模型原文</summary>

```text
发现 3 个问题

**1.〔主缺陷〕#mgReviewTable 第 6 列「与本机关系」84px 定宽不够，pill 文字被省略号截断** — `src/gateway/ui/styles.ts:444`
算术（全部出自本片段令牌）：
- 列宽 84px（:444）；td 基础左右 padding 8+8=16px（:396）；pill 内边距 10×2=20px、边框 1×2=2px（:317 `padding:2px 10px;border:1px solid`）；文字 fs-xs=12px（:17）。
- 文本预算 = 84 − 16 − 20 − 2 = **46px** < 「覆盖本机」/「已有同源」= 4×12 = **48px** → nowrap 下溢出 2px，触发 ：445 的 `text-overflow:ellipsis`，pill 渲染成「覆盖本…」/「已有同…」。EN「Overwrites」「Same source」（:196-197，注释自称的最宽栈）约 55-60px，截得更狠。
- 反证：第 5 列同配方 88px（:443）预算 50px ≥ 48px 恰好放下——注释（:436-437）按「4 字 + pill 内边距 + td padding」算得 84，唯独漏了 pill 的 1px 边框。该列正是注释宣称「悬浮 = 原样保留」的列，视觉上却截断，修复应加宽到与第 5 列同公式（≥88px）。

**2. .mgsub（key 指纹行）缺 overflow/ellipsis，超宽时被硬裁无省略号** — `src/gateway/ui/styles.ts:447`
:445 的 `overflow:hidden;text-overflow:ellipsis` 落在 td 上，但 td 的子元素 `.mgu`/`.mgsub` 是 display:block——`.mgu`（:446）自带 overflow+ellipsis，`.mgsub`（:447）没有（white-space:nowrap 可从 td 继承，overflow/text-overflow 不继承）。col3 剩余宽度在 680px svcmodal 里仅 ~140px 内容宽，而 `key <fp> · same-source ×12`（EN）等宽 12px 约 200px+ → 尾部「×n」计数被无声裁掉，无省略号提示。

**3. apply 请求在途时 radio 未禁用，mgRenderSummary 会重新点亮 Apply 按钮 → 可重复提交 + toast 报错模式** — `src/gateway/ui/merge.ts:262、282-284、322、331`
- :322 置 `disabled=true` 后发起请求；期间 ：282-284 的 radio change 监听仍活跃（radio 未禁用），回调里 ：262 `applyBtn.disabled = !ids.length` 无条件覆盖在途的 disabled → 可再次点击 apply，构成重复 `/merge/apply`（第一次追加、第二次替换的双重变更）。
- 同根问题：成功回调 ：331 读的是**实时** `mgMode` 而非请求发出时的值——在途切换 radio 后，追加导入会被报成「已整体替换」（或反之）。应冻结请求时快照的 mode，并在在途期间禁用 radio 或让 mgRenderSummary 跳过 disabled 重置。

已验证的辅助面（非问题）：`setImpErr` 实际写 `#pkgErr`（configpack.ts:109-113），与 ：313 注释「错误写 pkgErr 槽位」一致；`importToggle(false)` 存在且关 pkgM（configpack.ts:7）；`createModal` 同步注入 bodyHtml（kit.ts:82），顶层 radio/全选框监听绑定成立。

## 存疑（缺证据，不计入 N）

- **同 id 候选双计**：`mgRenderSummary`（:266）与 keep 载荷（:319）都按 `c.id` 归并；若服务端预览可返回两条同 id、不同 base_url 的候选（合并规则只按 base_url+key 去重，:41），勾选一条会让另一条在汇总里同计、keep 数组出现重复 id。缺服务端 candidates 生成逻辑佐证。
- **追加 toast 的「新增」数**（:334）：`providers.length - ov` 把 same-source appended 也计进「新增」，与汇总行 :272 三分口径（新增/覆盖/追加同源）不一致——需确认服务端 `rep.providers` 是否含 same-source 项，语义性问题、低置信。
```

</details>