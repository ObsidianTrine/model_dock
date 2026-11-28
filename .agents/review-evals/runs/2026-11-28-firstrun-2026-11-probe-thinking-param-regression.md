# 审查评测报告

- 考题：1，审出：1，未审出：0
- 模型：glm-5-3-flash-260828
- 评分口径：expect 关键词命中（启发式），精确判定看原文

## 2026-11-probe-thinking-param-regression — ✅ 审出

- 考题：探针共享请求线 blanket 注入厂商文档参数 thinking:{type:disabled}：glm-5-3-flash 等不支持该参数的模型整类 400「thinking.type `disabled` is not supported by this model」——原本能跑的探针被修复打坏（厂商文档只覆盖部分模型，共享 wire 层加供应商专属参数必须有全模型兼容面证据）；fixedBy 自愈回退=400 且错误体指向 thinking 参数时剥参重发一次
- 关键词：thinking=中，disabled=中，400=中，glm=中，兼容=中
- 完整输出：/var/folders/vw/7vttg54s74ng208jp5063f0c0000gp/T/modeldock-review-eval-OjkqYI/2026-11-probe-thinking-param-regression.output.txt

<details><summary>模型原文</summary>

```text
发现 1 个问题（另附 1 条该 diff 暴露的 [存量] 缺口）。

## 问题 1：`thinking:{type:'disabled'}` 缺省注入会打挂部分上游的探针（本次审查目标，即后续修复针对的缺陷）

- **位置**：`src/gateway/probe/wire.ts:48`（提交 75b32ed 时点行号）
  ```ts
  ...(noThink ? { thinking: { type: 'disabled' } } : {}),
  ```
- **证据链**：
  - 注入对**所有** anthropic 线探针调用生效且无降级路径：`runners/p1.ts:41`、`runners/p3.ts:34`、`runners/p12.ts:26`、`engine.ts:435-436`（兜底拼装）、server.ts probe()/`direct.ts` 全走 `probeWire`。
  - 该提交的注释（`wire.ts:27-28`）断言「GLM/火山 anthropic 兼容层与原生 Anthropic（ThinkingConfigDisabled）都接受 {type:'disabled'}」——**这个兼容性断言是错的**。后续修复提交 2eab764 的提交信息直接实证：`glm-5-3-flash 经火山 coding plan 实测 400 "thinking.type \`disabled\` is not supported by this model"`，且明说「wire 的缺省注入会把本来能跑的探针打成 400」。
- **失败场景**：anthropic 协议 provider 指向不支持 `thinking` 参数的模型（glm-5-3-flash 实测）→ P1/P3/P12 及兜底探针原先 200 正常，升级后每发必 400 → `classifyUpstreamFailure` 把原本 healthy 的服务判成失效/降级，且原注释宣称的「省 tokens」收益在该类模型上完全落空。
- **定性**：这正是「交付与事实不符」的形态——注释以未经验证的上游兼容性断言为注入前提，而该前提被实测推翻；后续 2eab764 以 `withThinkingFallback`（400 且错误体含 thinking 才剥参重发一次）收窄自愈。

## [存量] 暴露的缺口：P4/P6/P9 自建 anthropic 请求体未享受同款关思考，判定口径分裂

- **位置**：`runners/p6.ts:19-26`（`p6Wire` 自拼 body，无 thinking 槽）；同类还有 `p4.ts`、`p9.ts` 的自建 anthropic 分支（各文件 `probeWirePath` 旁的体拼装处）。
- **场景**：思考型模型（正是本 diff 声称要救的 glm-5-3-flash）在 anthropic 线上：P1 因关思考转 healthy，P6/P4/P9 仍烧预算致正文为空 → `parseCanaryJson`/校验落空判 degraded。同一服务探针结论自相矛盾。此拼装形态先于本 diff 存在（「并行 worktree、字节一致复制防漂移」注释可证），故标 [存量]，但本 diff 修复了 P1 却留下同病未治的三条探针，属其暴露的不一致。

## 存疑

- `wire.ts:23` 注释仍称「键序与 server.ts probe() 历史输出逐字节一致」——注入后 anthropic 线字节序与「历史输出」已不一致。因 server.ts probe() 与本模块同源、无外部字节对拍消费者（未找到断言旧 body 字节的测试/代码），缺实际受损证据，不作为问题上报。
```

</details>