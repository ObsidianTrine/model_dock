# 审查评测报告

- 考题：1，审出：1，未审出：0
- 模型：glm-5-3-flash-260828
- 评分口径：expect 关键词命中（启发式），精确判定看原文

## 2026-11-diag-probe-run-ui-timeout — ✅ 审出

- 考题：诊断弹层 api('/probe/run') 未传 timeoutMs：P14 一次串行 5 轮流式请求（思考型模型单轮 3~6s）必撞 api() 默认 15s 上限——探针引擎无 15s 限制（空闲上限 10min），客户端断开后引擎继续跑完落库，报错文案却让用户以为白跑（误导性失败展示）
- 关键词：timeoutms=中，15000=中，p14=中，五轮=未中，15s=中
- 完整输出：/var/folders/vw/7vttg54s74ng208jp5063f0c0000gp/T/modeldock-review-eval-8ldszT/2026-11-diag-probe-run-ui-timeout.output.txt

<details><summary>模型原文</summary>

```text
发现 4 个问题（行号以 916c1df 提交版文件为准）：

**1.〔主要缺陷，a618bc7 已修〕付费探针运行必撞 15s 客户端超时——P14 确认花费后必然超时却已真实扣费**
- `src/gateway/ui/probe.ts:297,325`：`diagStage1`/`diagStage2` 调 `api('/probe/run', …)` 未传 `timeoutMs`；`src/gateway/ui/shared.ts:65` 默认 `AbortSignal.timeout(15000)`。
- P14 串行跑 5 轮流式请求（P14_ROUNDS=5），思考型模型单轮 3~6s，总时长 15~30s 必超默认 15s。用户点「确认花费」→ 上游请求照发、账本照记，UI 却报「✗ 请求超时…15s 内未响应」，用户误以为未执行。修复见 a618bc7（放宽 120s + 超时文案注明引擎后台续跑）。

**2.〔7b472d0 已回退〕徽标「异常才显」杀死最常见状态的下钻入口，留白一图四义**
- `src/gateway/ui/probe.ts:18,54`（`if (!BADGE_STATES[worst.state]) return ''`）：healthy 静默后，徽标（`data-probehist` 按钮）作为健康变化历史的**唯一**下钻入口在最常见状态下消失；留白使健康/未验证/过期/无数据四态同貌，与同函数保留的注释「缺席 ≠ 健康」自相矛盾。7b472d0 整体回退该口径（保留 state 级签名性能优化）。

**3.〔04346fb 已修〕诊断结果行单行截断，长错误不可读不可拷**
- `src/gateway/ui/styles.ts:651`：`.dres{…white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`。而 `probeErrMsg` 解析失败时回退整包 `HTTP 5xx: {json}` 文案、`diagRunLine` 还追加 `evidence.err`——错误详情全被省略号截死。04346fb 放开换行+整行点击复制。

**4.〔轻微〕诊断弹层 trend 加载占位永不显示（双语言均空白）**
- `src/gateway/ui/probe.ts:244`：动态注入 `<p class="testline" data-i18n="加载中…||Loading…"></p>` 只有属性无文本；`openDiag`（:417） innerHTML 后未调 `applyI18nTree`，全局扫描仅在启动/切语言时跑（`src/gateway/ui/i18n.ts:37`）→ 占位一直空白，fetch 失败时也空白。旧代码用 `esc(t('加载中…'))` 直译，属本 diff 回退。同文件 ：78/:436 是启动期静态注入、有启动扫描兜底，不受影响。

**存疑**
- `diagConfirmTokens` 仅按 probeId 键控、模块级、重开弹层不清空（`src/gateway/ui/probe.ts:20`）：stage1 响应若在切换到另一服务后到达，会误点亮当前服务的确认框并存入他服务 token；确认后 stage2 带 A 的 token 请求 B。已核服务端 `src/gateway/routes/probe.ts:54-56` token 绑定 `(adminToken, providerId, probes, planned, estimate)` 且 safeEqual 校验，不匹配只会再回 needConfirm（客户端显示「✗ 未确认花费」）——无多扣费风险，仅并发交错下的体验混乱；缺复现证据，不列为确定问题。
```

</details>