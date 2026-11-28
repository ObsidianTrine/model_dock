# 审查评测报告

- 考题：1，审出：1，未审出：0
- 模型：glm-5-3-flash-260828
- 评分口径：expect 关键词命中（启发式），精确判定看原文

## 2026-11-relay-preventry-into-event-channel — ✅ 审出

- 考题：自动容灾链的静态预剔留痕混进「偏离主选」事件通道：主选直连成功 200 也带 model_mismatch reason → logRequest 判 warn 进错误环形缓冲、进不了成功页（okRing 只收无 reason 条目），健康流量系统性污染错误视图（2026-11-26 用户生产日志实证：「改发: model_mismatch:agent-plan,bigmodel」+ 状态 200，追问「主选成功了为何还打印备用链」）
- 关键词：model_mismatch=中，filtermodelcompatible=中，okring=未中，warn=中
- 完整输出：/var/folders/vw/7vttg54s74ng208jp5063f0c0000gp/T/modeldock-review-eval-AXv2x1/2026-11-relay-preventry-into-event-channel.output.txt

<details><summary>模型原文</summary>

```text
发现 2 个问题（1 个核心缺陷 + 1 个同根因的测试缺口）。

## 问题 1：主选直连成功被拼进静态预剔 `model_mismatch` 留痕，违反本文件自订的「非空即事件」契约

**证据链（均在 ae8c544^ 版本 relay.ts）：**

- `relay.ts:1095-1096` — `filterModelCompatible` 在候选循环**之前**静态写入 `modelSkip` 与 `attempts.push({ provider, note: 'model_mismatch' })`。这是「链上潜在候选被目录核对剔除」的静态链构图事实，不是已发生的改发事件；
- `relay.ts:1164-1170` — 预剔无条件执行：即使主选即将 200 直连成功、零改发，留痕照样生成；
- `relay.ts:1300-1306` — marks 组装缺少「偏离主选」闸门：`failover_to` 有 `!c.isPrimary` 守卫（1301 行），`model_mismatch` 没有对应守卫；
- `relay.ts:1320` — `reason: marks.length ? marks.join(',') : undefined` → 直连成功时 reason 非空；
- 契约依据：`relay.ts:883-884` 明文「改发/重放事件标记……**主选直连成功不设**——日志过滤与 Web 展示依赖『非空即事件』约定」；`relay.ts:1315-1316` 同时声明 attempts「直连成功不写」，但预剔 note 占据 attempts 头部使 `attempts.length ≥ 2`，1322 行 `attempts.length > 1` 条件被静态撑爆、错误随行。

**失败场景**：链 `[pa(主), pb(auto·目录含 glm-4.7), pc(auto·目录不含)]`，pa 直接返回 200 → 返回 `reason='model_mismatch:pc'`、`attempts=[{pc,model_mismatch},{pa,200}]` 的健康成功记录。下游按「非空即事件」把健康请求打成 warn 进错误环形缓冲、进不了成功页——健康流量系统性污染错误视图，与该特性 2026-11-08 的防噪初衷相悖。

**验证**：本仓后续修复即 `ae8c544`（我核对了 diff：新增 `deviated` 闸门——最终候选非主选 / 最终失败 / 真实改发事件（切候选、queue_full、retried_429、fallback_to）任一为真才随行 `model_mismatch`；并用 `preCullCount` 在未偏离时剥离 attempts 头部预剔 note。失败/改发路径留痕照旧，「链为何变短」的对账价值不丢）。

## 问题 2（同根因 · 测试缺口）：无「直连成功」用例

`test/relay-model-filter.test.ts:68-310` 全部用例主选都先吃 429（进入改发路径后才断言 reason），缺少「主选直连成功 + 存在预剔候选」且断言 `reason === undefined` 的用例——正是该 bug 漏网的原因（修复提交同步补了此用例）。

## 存疑

无确证的额外问题。已排查并排除的疑点：

- `picked.ordered` 共享引用：`state/routing.ts:435` 确认为 pickTarget 每次调用新建数组，链尾合成候选 `cands.push`（relay.ts:1285）不污染共享状态；
- `readUpstreamErrorText` deflate 超限内层 `throw e`（relay.ts:869）落入外层 catch 回落原始字节——与 854 行文档化回退行为（解压失败回落原文）一致，非缺陷。
```

</details>