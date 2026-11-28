# 审查评测报告

- 考题：1，审出：1，未审出：0
- 模型：glm-5-3-flash-260828
- 评分口径：expect 关键词命中（启发式），精确判定看原文

## 2026-11-modal-close-icon-wiring-scan — ✅ 审出

- 考题：弹层 ✕ 关闭按钮空壳：图标靠 UI_JS_WIRING 加载时一次性 querySelectorAll('.close-btn') 注入，晚于扫描创建的弹层（probe/merge/usage 工厂）吃不到——按钮无内容不可见、仅悬停出「关闭」提示；一卡修出三个存量潜伏 bug（probe 健康变化/探针自耗、merge 审阅带病数月无人报）
- 关键词：close-btn=中，一次性=中，wiring=中，空壳=中，图标=中
- 完整输出：/var/folders/vw/7vttg54s74ng208jp5063f0c0000gp/T/modeldock-review-eval-2wZkdg/2026-11-modal-close-icon-wiring-scan.output.txt

<details><summary>模型原文</summary>

```text
发现 2 个问题

**问题 1（P1，即后续 20 分钟后被 96edf43 修复的真 bug）：用量弹层关闭按钮 ✕ 渲染为空壳**

- 证据链（均属实、已逐处核读）：
  - `src/gateway/ui/usage.ts:34`（18b81a7 版）：`var usageM = createModal({ id: 'usageOverlay', … })` 在**片段顶层求值时**执行，`createModal` 把弹层壳 `document.body.appendChild(scrim)` 动态插入 DOM。
  - `src/gateway/ui/kit.ts:65-71`（18b81a7 版）：工厂创建 `.close-btn` 时**不注入任何图标内容**（无 textContent/innerHTML），✕ 图标全靠加载期一次性扫描注入。
  - `src/gateway/ui/kit.ts:166`（18b81a7 版）：唯一的图标注入点 `document.querySelectorAll('.close-btn').forEach(… icon('close',15) …)` 属 `UI_JS_WIRING`，在 `scripts/gen-ui-min.mjs:44-66` 的 ORDER 里排**第 3 位**；`UI_JS_USAGE` 排**第 18 位**——usage 弹层创建时扫描早已跑完，之后再无第二次注入（全仓当时仅此一处注入点，已 grep 核实）。
  - 结果：点击区域存在、`title=「关闭」` 悬停可见，但按钮视觉上是空壳（styles.ts:269-270 只有颜色/内边距）。读取类弹层关路径三件套（本 diff 头注自述口径）里“头部 ×”实际不可见，仅剩 Esc + 遮罩两条路径。
  - 佐证：96edf43（2026-11-24 23:22，晚本提交 20 分钟）注释明言「图标改工厂内注入……晚于 WIRING 扫描创建的弹层（probe/merge/usage）不再丢图标」——usage 是本 diff 新引入的实例；merge 弹层同病属 **[存量]**。

**问题 2（P2，低危）：loadUsageView 无在途闸，慢响应可覆盖新窗口/新视图**

- 证据：`src/gateway/ui/usage.ts:128-143`（18b81a7 版）——`setUsageWin`（:145）与 `openUsageModal`（:146）只改 `usageWin`/`usageScope` 后直接重拉，`fetch().then(renderUsageView)` 无请求序号/abort 校验，`renderUsageView` 也不核响应与当前 `usageWin`/`usageScope` 是否匹配。
- 失败场景：点「30 天」后立刻点「7 天」（或在 7 天视图里点行下钻），若 30 天请求后到，会把 7 天表格整个覆盖成 30 天内容，而 tab 高亮停留在「7 天」——tab 与数据静默错位；同理旧请求的失败会写进新视图的 `usageMsg`（:139-143 只看 `usageM.isOpen()`，不看出处）。本地代理虽快，31 天日文件聚合在日志量大时秒级延迟现实存在（routes/usage.ts 注释自述 31 天查询曾卡事件循环数秒）。

存疑

- **服务卡徽标点击是否可能与卡片既有委托处理器双触发**：`usage.ts` 的 `#services` 容器委托（:150-154）与 services.ts 内各按钮 `onclick` 均绑定在不同元素（lbl.onclick 在 :139，作用于标签而非徽标），静态读码未见双触发路径；但页面还有其它容器级委托未逐一排查，缺运行时验证证据，不下结论。
- 顶部徽标 `#usageTodayPill` 挂 `.pill.dim` 按钮样式（overview.ts 新版 usageHtml）是否违反 ui-lint「pill 文字当开关」——门禁在提交信息里自述已绿，未复核门禁白名单，不报。
```

</details>