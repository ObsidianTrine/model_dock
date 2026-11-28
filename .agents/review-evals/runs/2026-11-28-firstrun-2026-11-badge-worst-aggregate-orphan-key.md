# 审查评测报告

- 考题：1，审出：1，未审出：0
- 模型：glm-5-3-flash-260828
- 评分口径：expect 关键词命中（启发式），精确判定看原文

## 2026-11-badge-worst-aggregate-orphan-key — ✅ 审出

- 考题：服务卡健康徽标「全结论取最差」跨主体误伤：被动 P15 把结论记在 '-' 占位指纹三元组（provider 级）、主动探针只写真实 key 指纹三元组、换 key 后旧 key 名下的结论无销账路径——旧失效永远压住新 key 的健康实证，徽标最坏挂 7 天（2026-11-26 船东实测：修 key 重测 P1 健康后徽标仍「失效」，追问「为什么主动探针测试正常前端不显示正常」）
- 关键词：key_fp=未中，auth-dead=中，vs_rank=中，probeverdicts=中
- 完整输出：/var/folders/vw/7vttg54s74ng208jp5063f0c0000gp/T/modeldock-review-eval-KIlpAp/2026-11-badge-worst-aggregate-orphan-key.output.txt

<details><summary>模型原文</summary>

```text
发现 2 个问题

## 1. 孤儿 key 的 verdict 永不清除，持续污染服务卡「最差」徽标聚合（P1，健康信号失真）

verdict 按 `(provider, keyFp, model)` 三元组落库与回放（`verdict.ts:37-39`），但全链路**没有任何按 key 清理的路径**：

- `runtime.ts:188-191` 热加载清理只按 provider 前缀删（「同口径清理」注释明示口径是 provider 级）；从 provider 的 key 池里**删掉某把 key** 时，它的三元组 verdict 原样保留。
- `verdict.ts:303-346` `replayProbeVerdicts` 启动时把 `probe-*.jsonl` 全量回放重建热态，已删除 key 的历史坏结论（如 `auth-dead`）照样复活。
- `probe.ts:45-53` `verdictBadgeHtml` 取该 provider 全部结论的 `VS_RANK` 最差一条出徽标——孤儿 key 的失效/不可达结论直接决定徽标。

后果：用户删掉一把已死的 key 后，服务卡徽标继续显示「失效/额度/不可达」最长 7 天（直到 `effectiveVerdictState` 的 stale 兜底让它静默，`verdict.ts:56-60`），徽标语义（「这个服务现在坏了吗」）被不存在的 key 劫持。`diagCurrentHtml` 全量展示孤儿三元组尚可算「全量面」设计，但徽标聚合层不过滤当前 key 池是缺陷。修复落点应在 verdict 供给侧（端点或聚合前按当前池内 key 指纹过滤/清除）。注：`/probe/verdicts` 端点实现不在本次片段内，若它已做 key 过滤则此条降级——但所示各层（热态清理、回放、聚合）均无此过滤。

## 2. jittery 首样本进缓冲时带 `unverified` 标记，共识翻转后污染胜出证据（P2，违反自身不变量）

`verdict.ts:176-180`：新 verdict 的 jittery 首样本 `v.evidence = { ...ev, unverified: true }`，随后 `v.pending = [{ ..., evidence: v.evidence }]` —— 缓冲里存的是**已打标**证据。而 `verdict.ts:191-192` 注释明文约定「缓冲存未打标的干净证据——共识翻转后取胜出样本的原证据，不带 unverified 残留」。后续样本走冲突分支存的是干净 `ev`（`:194`），唯独首样本例外。三样本达成多数派时 `prev.evidence = win.evidence`（`:201-203`），`win` 常为首样本 → 翻转后的最终状态（如 healthy）的 evidence 永久携带 `unverified: true`，并经 `appendVerdictJsonl`（`:264`）落盘、被回放还原（`:295`）。引擎每轮 jittery 恰发 3 样本（`engine.ts:551`），新三元组首轮即触发此路径。

## 存疑

- **`loadProbeSvcTimeline` 竞态**（`probe.ts:472-484` + `openDiag :485-513`）：快速关 A 服务弹层再开 B 时，A 的 trend 响应后到会覆盖全局 `probeSvcTrend` 并以 A 的闭包 pid 重渲染，B 弹层显示「近 30 天无变化」。窗口小、属并发时序，需复现确认。
- **`registerEphemeralHarness` 同 id 重复签发泄漏旧 token**（`runtime.ts:39-52`）：`rt.ephemeral.set` 覆盖旧条目，但 `rt.tokens` 里旧 token→id 映射只在 `unregisterEphemeralHarness` 摘除新 token 时清理（`:74`），旧 token 成永久有效凭据。前提是调用方允许同 id 重签——端点层未见，无法确证是否已在入口拒绝。
```

</details>