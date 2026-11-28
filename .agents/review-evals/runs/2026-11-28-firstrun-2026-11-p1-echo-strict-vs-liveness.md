# 审查评测报告

- 考题：1，审出：1，未审出：0
- 模型：glm-5-3-flash-260828
- 评分口径：expect 关键词命中（启发式），精确判定看原文

## 2026-11-p1-echo-strict-vs-liveness — ✅ 审出

- 考题：P1 鉴权回声判定 trim 全等「MODELDOCK-OK」（宁严勿松）用错地方：探针使命是活性/鉴权链路检查不是指令遵循评分，对话/代理风格模型（glm-5-3-flash 实测）不逐字回显即被误标 degraded——假阳性把健康服务标坏；fixedBy 放宽为剥推理块/围栏后 canary 独立词出现即 healthy（对齐 P8 包含式口径），拼接词仍拒
- 关键词：trim=中，全等=中，回显=中，degraded=中，对话模型=中
- 完整输出：/var/folders/vw/7vttg54s74ng208jp5063f0c0000gp/T/modeldock-review-eval-zRRvUt/2026-11-p1-echo-strict-vs-liveness.output.txt

<details><summary>模型原文</summary>

```text
发现 3 个问题（1 主缺陷 + 2 记账/接线缺陷），均已读仓内源码与后续提交佐证。行号按 0c525e5 版 p1.ts 新文件行号。

---

**问题 1（主缺陷，即后续修复对象）：P1 回显判定 trim 全等 + 16-token 预算，把健康模型误标 degraded**

- 证据：`src/gateway/probe/runners/p1.ts:65`（0c525e5）`if (reply?.trim() === P1_CANARY)`——「宁严勿松」的 trim 全等口径；`:31` 经 `probeWire()` 拼装，`wire.ts` 默认 `maxTokens = PROBE_DEFAULT_MAX_TOKENS = 16`（`src/gateway/probe/wire.ts:13`）。
- 两条实测必现的失败路径：
  1. 对话/代理风格模型会给 canary 包客套话/引号/标点（如「好的：MODELDOCK-OK。」），trim 全等必不命中 → healthy 服务被打 degraded。
  2. 思考型模型（anthropic 线当时无 `thinking:{type:disabled}` 注入，`wire.ts` 0c525e5 无该字段）：推理块烧掉 16-token 正文预算 → `extractReplyText` 返回 undefined → 走 `:70-73` 分支，证据只有 `actual: '-'`（`:72`），无从排查。
- 后续修复佐证：`345b127`「P1 回显判定放宽——剥推理块/围栏后 canary 独立词出现即 healthy，修对话模型误标降级；空回复证据带响应体片段」（现 p1.ts:2-6 注释明言「glm-5-3-flash 等对话/代理风格模型实测必现」）；思考预算问题后续另由 `75b32ed`（anthropic 线缺省关思考）收口——本 diff 是该回归的暴露点。

**问题 2：`sumUsageTokens` 正数字段全加，OpenAI 线 `total_tokens` 重复计账（探针月度预算被 2 倍消耗）**

- 证据：`p1.ts:16-21`（0c525e5）对 `usage` 的所有正数字段求和。注释宣称「与请求日志 dayTokens 口径一致」，但 `src/gateway/state/tokenlimits.ts:64` 的 dayTokens 只加 `input_tokens + cache_read + cache_creation + output` 四个具名字段，不含 total。
- 生产 transport（HEAD `src/gateway/probe/engine.ts:476-489`）把上游 usage **原样逐字段拷入**（含 `total_tokens`），openai 协议上游标准返回 `{prompt_tokens, completion_tokens, total_tokens}` → 账本与 `probeBudgetTokens` 月度预算按 ~2× 实际消耗扣减。该函数至今未修（HEAD `p1.ts:30-34`、`runners/shared.ts:13-17` 同款），非单 diff 引入后已修复，是仍在场的缺陷。

**问题 3：req 构造丢弃 `ctx.target.keyIndex`，逐把审计复用 runP1 时全部落回轮转主选**

- 证据：`p1.ts:29-35`（0c525e5）构造 `ProbeUpstreamRequest` 未透传 `keyIndex`，而同提交的 `engine.ts` `ProbeTarget` 已声明 `keyIndex?`（注释「P2 逐把审计用」）。P2（任务 4）按设计逐把复用 runP1 时，每把 key 都会走轮转主选而非直发目标把。下一提交 `9773b04` 即补 `...(ctx.target.keyIndex != null ? { keyIndex: ... } : {})`（现 p1.ts:47）+ transport `forceKeyIndex` 支持。

---

**存疑**

1. **abort 归档为 unreachable**：`p1.ts:37-42`（0c525e5）把 transport 抛错一律归 `unreachable`——引擎批量取消（`opts.signal` 在途 abort）时，取消也会作为 unreachable 证据写入 verdict。但引擎自身的 runner 兜底（`engine.ts:711-713`）同款处理，属引擎级口径而非本 diff 独有，且后续未改——缺「这是缺陷还是既定取舍」的证据，不立为发现。
2. `resp.headers?.['retry-after']` 依赖 transport 传小写头名；0c525e5 时生产 transport 尚未接线（仅导出桩），当时无法确证大小写口径，现 HEAD 实现传 undici 原样小写头、无问题。

其余核过无问题：`isQuotaError(status, bodyText)` 签名与 `relay.ts:851` 一致；401/403 → quota → 429 → ≥400 分支次序正确；`t()` 双语参数齐全。
```

</details>