# 船队绩效办公室（metrics）参考

> 定位：Dockmaster 的“航海日志统计学家”。它不掌舵，只做三件事——**记账、验船、提案**。
> 命令行：`node .dockmaster/scripts/metrics.mjs <cmd>`。
> 设计原则：数字可复算、比较可对照、结论带不确定性。

## 1. 三条铁律

1. **可复算**：任何一个指标都能从 `.dockmaster/state/logs/<task-id>/events.jsonl` + git + 网关账重放到同一个值。`metrics verify` 用事实摘要校验报告是否过期。
2. **可对照**：实验分组用任务级确定性哈希；观察性数据只写“相关”，不写“导致”。
3. **带不确定性**：比例给 Wilson 区间，时长/成本给 p50/p90 + bootstrap 区间；样本不足写 `insufficient`，不拿 3 张卡当趋势。

## 2. 分层

```
events.jsonl / git / gate 输出 / 网关账 / 人工批示
        │
        ▼
ingest（幂等、内容哈希 fact_id）
        │
        ▼
facts.ndjson（派生层，可删可重建）
        │
        ▼
compute（任务视图 → 漏斗 / 角色记分卡 / 成本 / 可靠性 / SLO）
        │
        ├── report（Markdown + JSON，report_id 可复算）
        ├── experiment（确定性分组 + 护栏 + 效应）
        ├── audit（自动合并抽样 + 逃逸率）
        └── rules（制度台账：命中 / 零命中 / 未接线）
```

**真相源不是 facts.ndjson。** 删掉 `.dockmaster/state/metrics/` 后重跑 `metrics ingest` 即可重建；facts 只是查询友好的派生层。

## 3. 事实 schema

`facts.ndjson` 每行一个事实，schema 为 `dockmaster.fact/v1`：

| 字段 | 说明 |
|---|---|
| `fact_id` | 内容哈希（`evt_...` / `task_...`），重复 ingest 幂等 |
| `kind` | `event`（原始事件规范化）或 `task`（卡片元信息快照） |
| `task_id` | 任务卡 id |
| `seq` / `ts` / `type` | 原始事件坐标 |
| `stage` | `intake / dispatch / execute / gate / review / merge / postmerge / terminal` |
| `actor` | `orchestrator / worker / reviewer / human / gate / external` |
| `outcome` | `pass / fail / skip / unknown`（口径集中在 `schema.mjs`） |
| `duration_ms` | 事件自带耗时（如有） |
| `attrs` | 原始事件其余字段（backend/model/prompt_profile 等） |

事件 v2 建议在写事件时补：

- `run_id`：一次 worker/reviewer 会话的稳定 id；
- `prompt_profile`：`thin / standard / strict`；
- `gate_policy_hash`：门禁配置摘要；
- `experiment_ids` / `variant`：实验分组；
- `rule_id`：命中的制度规则。

v1 的旧事件不需要重写：`ingest` 会补默认值并标 `schema_inferred`；缺的维度在报表里显示 `unknown`。

## 4. 任务视图与漏斗

`compute.buildTaskViews(facts)` 把事件聚成任务视图，漏斗阶段固定为：

```
submitted → dispatched → worker_done → gate_pass → review_pass → approved → merged → stable
```

可靠性乘法：

```
P(稳定合并) = P(派发) × P(完成|派发) × P(门禁|完成) × P(审查|门禁)
            × P(放行|审查) × P(合并|放行) × P(稳定|合并)
```

口径细节：

- **单调性**：`merged` 蕴含 `approved/review_pass/gate_pass/worker_done/dispatched`，即使中间事件缺失也不会出现“合并了但没派发”。
- **门禁**：只看**最后一次 `worker_done` 之后**的 `gate_result`；早轮失败、返工后通过是正常闭环，不算最终失败。
- **审查**：取最后一条 `review_verdict` 的 `union_blockers`（双 critic 并集）优先，其次 `blockers`；`merged` 但无审查记录标 `review_skipped`（fastlane）。
- **稳定**：默认 `unknown`。只有 `postmerge_incident` / `reverted` 事件或人工审计标签才计入；**没有记录 ≠ 稳定**。

## 5. 指标字典（v1）

### 5.1 漏斗

| id | 公式 |
|---|---|
| `funnel.dispatch_rate` | dispatched / submitted |
| `funnel.worker_done_rate` | worker_done / dispatched |
| `funnel.gate_pass_rate` | gate_pass / worker_done |
| `funnel.review_pass_rate` | review_pass / gate_pass |
| `funnel.human_approve_rate` | approved / review_pass |
| `funnel.merge_rate` | merged / submitted |
| `funnel.postmerge_stability_7d` | stable_7d / merged（unknown 单列） |

### 5.2 质量

| id | 公式 | 备注 |
|---|---|---|
| `quality.auto_merge_escape_rate` | 审计判 escaped 的自动合并 / 已审计自动合并 | 需要 `metrics audit` 抽样与人工标注 |
| `quality.reviewer_precision` | 真阻塞 / 报出的阻塞 | 需要标注集；v1 输出 `null` |
| `quality.reviewer_recall` | 真阻塞被报出 / 全部真阻塞 | 同上 |
| `quality.fixup_success_rate` | 下一轮阻塞清零的返工轮 / 返工轮 | v1 预留，事件层尚未写 `fixup_result` |
| `quality.acceptance_executable_rate` | 可映射到命令/断言的验收条 / 总条 | v1 预留 |

### 5.3 效率

| id | 公式 |
|---|---|
| `efficiency.lead_time_p50/p90` | terminal_ts − submitted_ts |
| `efficiency.queue_wait_p90` | first_worker_spawned_ts − submitted_ts |
| `efficiency.human_touch_minutes` | awaiting_human → human_gate/merged |
| `efficiency.rework_ratio` | (debug_iter + review_iter) / attempted |

### 5.4 成本

| id | 公式 | 备注 |
|---|---|---|
| `cost.billable_per_merged` | max(budget_snapshot.tokens_billable) 之和 / merged | 可计费口径，剔除缓存读 |
| `cost.cache_hit_ratio` | cache_read / tokens_in | 观测缓存效率 |
| `cost.rework_cost_share` | 返工会话成本 / 总成本 | v1 预留（需要按会话拆成本） |

> 成本首选 `budget_snapshot.tokens_billable`；旧事件无该字段时回落 `tokens_in` 并标注口径。
> USD 只有在 `project/metrics.json` 配了 `prices.input_per_mtok` / `output_per_mtok` 时才计算；否则 `unknown`，不拿 0 冒充。

### 5.5 可靠性

| id | 公式 |
|---|---|
| `reliability.retry_rate` | worker_retry / tasks |
| `reliability.permission_denial_rate` | circuit_breaker(permission_wall) / tasks |
| `reliability.same_error_loop_rate` | xte_alarm(test_loop) 或 circuit_breaker(xte_test_loop) / tasks |
| `reliability.budget_trip_rate` | circuit_breaker(max_tokens/max_wall) / tasks |
| `reliability.orphan_rate` | 预留：需要进程级证据，不在事件层臆造 |

### 5.6 覆盖与治理

| id | 公式 |
|---|---|
| `coverage.machine_gate_rate` | 有非 skipped gate_result 的任务 / worker_done 任务 |
| `coverage.independent_review_rate` | 有 review_verdict 的合并 / merged |
| `coverage.auto_merge_share` | auto merged / merged |
| `coverage.audit_sample_rate` | 审计样本 / auto merged |

### 5.7 治理与人类干预（2026-12-08）

人类每次纠错都是「哪里还不该自动化」的标签。干预台账：`.dockmaster/state/metrics/interventions.jsonl`（append-only，gitignored），由 orchestrator 在以下动作自动写入：

| 干预类型 | 触发点 | 关键字段 |
|---|---|---|
| `intent_correction` | submit 机器草稿 | `changed`（有快照时是否人改）、`reason` |
| `gate_override` | approve / reject / retry | `decision`、`reason` |
| `spec_edit` | spec build 前比对三件套快照 | `changed`、`detail`（变更文件） |
| `proposal_reject_reason` | drafts reject | `reason`（受控原因码） |
| `follow_up` | follow | `detail` |

原因码（受控词表）：`missing_context / wrong_scope / weak_acceptance / design_flaw / risk / style / duplicate / low_value / other`；自由文本统一归 `other`，原文进 `detail`（≤200 字符）。

五项核心治理指标（`metrics governance` / 报告第 4 节）。口径：任务数 = 有 `events.jsonl` 的任务视图；从未运行过的 pending 卡不计入分母（干预次数仍计入总账，避免把「还没跑」误读成「没干预」）：

| id | 公式 | unknown 口径 |
|---|---|---|
| `governance.human_touch_rate` | 有干预的任务 / 任务数 | 台账缺失 → unknown（不当 0） |
| `governance.override_rate` | (reject+retry) / 闸门批示 | 无批示 → unknown |
| `reliability.rework_ratio` | 沿用既有返工口径 | — |
| `quality.auto_merge_escape_rate` | 沿用审计逃逸率 | 无审计样本 → unknown |
| `cost.billable_per_merged` | 沿用既有成本口径 | 无 usage → unknown |

信任格建议（按任务类型聚合；阈值可在 `project/metrics.json` 的 `governance` 覆盖）：`n<20 → insufficient`；无审计样本 → `insufficient/hold`；逃逸率>2% 或否决率>10% → `shrink`；审计≥5 且逃逸≤1%、否决≤5% → `expand`；其余 `hold`。**建议只是数据判读，不自动改权**——扩权仍改 `autopilot` 配置并由人确认。

**低风险格实验启动清单（docs 自动提交；默认关闭，由人开启）**：

1. `workflow.json`：`autopilot.enabled: true`、`autoSubmitTypes: ["docs"]`（缺省即 docs）；`autoApprove.enabled` 先保持 `false`——第一阶段只自动提交，合并仍人工。
2. 基线/观察：`metrics ingest && metrics governance --window 14d`；每周 `metrics audit sample --n 10 --rate 0.1` 抽样。
3. 回缩护栏：`escape_rate > 2%` 或 `override_rate > 10%` → 立即把 `autopilot.enabled` 改回 `false`；样本 `n<20` 不扩权。
4. 扩权判据：连续两窗 `expand` 且人工审计覆盖 ≥10%，再考虑把该格 gate 提到 L1 自动合并（仍受 corePaths/releasePaths 硬闸）。

## 6. SLO 与错误预算

`project/metrics.json` 的 `slo` 是数据，不是代码：

```json
{
  "schema": "dockmaster.metrics.project/v1",
  "project": "<项目名>",
  "dimensions": ["type", "backend", "model", "prompt_profile"],
  "slo": {
    "funnel.merge_rate": 0.65,
    "quality.auto_merge_escape_rate": 0.02,
    "efficiency.lead_time_p90_minutes": 240,
    "efficiency.queue_wait_p90_minutes": 30,
    "cost.billable_per_merged": 400000
  },
  "prices": { "input_per_mtok": 0, "output_per_mtok": 0 },
  "sources": { "git": true, "gateway": true, "ci": false }
}
```

- `status`：`pass / fail / unknown`；`unknown` 必须带原因（样本不足或数据源缺失）。
- 错误预算策略（建议，写进项目治理）：
  - 预算消耗 > 50%：周报标黄，开始调查；
  - 预算消耗 > 100%：冻结自动合并、回退到上一个已知良好 prompt profile、全部走人工，直到根因消除并跑完 regression eval。
- **拔保险丝不能自动**：恢复必须人工确认。

## 7. 实验

实验是“改制度”前的可证伪检验。定义放 `.dockmaster/state/metrics/experiments/<id>.json`：

```json
{
  "id": "prompt-thin-v1",
  "status": "running",
  "unit": "task",
  "variants": { "control": {}, "thin": {} },
  "control": "control",
  "treatment": "thin",
  "primary": "funnel.merge_rate",
  "guardrails": ["quality.auto_merge_escape_rate", "cost.billable_per_merged"],
  "min_n_per_arm": 20,
  "stratify": ["type", "tier"]
}
```

- 分组：`sha256(experiment_id + task_id)` → 0..999999，按 variant 权重落桶；同一任务永远同一组。
- v1 分组落 `.dockmaster/state/metrics/experiments/<id>.assignments.json`，或读事件 `experiment_assigned` 的 `variant`。
- 派发侧接线（下一步）：orchestrator 在 `task_accepted` 后读活动实验，写 `experiment_assigned` 事件并按 variant 设置 `prompt_profile/model`。
- 判读：每臂达到 `min_n_per_arm` 才显示 `evidence: ok`；否则 `insufficient`。主指标提升但护栏恶化 → 实验失败。

## 8. 审计与制度台账

### 8.1 自动合并抽样

```bash
node .dockmaster/scripts/metrics.mjs audit sample --n 10 --rate 0.1
node .dockmaster/scripts/metrics.mjs audit record <task-id> --verdict escaped --severity high --notes "7 天内回滚"
node .dockmaster/scripts/metrics.mjs audit stats
```

- 抽样确定性：按 `sha256(task_id + 日期)` 排序，同一天重跑同一批。
- 逃逸率用 Wilson 区间；超过 SLO 冻结自动合并，退回人工闸门。

### 8.2 制度台账

`project/rules.json` 给每条规则建账：

```json
{
  "id": "R-PORT-001",
  "title": "受保护端口红线",
  "layer": "gate",
  "enforcement": "deterministic",
  "owner": "harbormaster",
  "metric": "rule.port_violation_rate",
  "match": { "event_type": "gate_result", "gate": "port_scan", "result": "fail" },
  "instrumented": true,
  "status": "active"
}
```

`metrics rules audit` 输出：

- `active`：窗口内有命中；
- `stale`：窗口内零命中——候选降级/删除，或确认它仍在防低频高损事故；
- `uninstrumented`：纯 prompt/人工规则，尚未写 `rule_id` 事件——不伪造命中。

每季度做一次 rule audit：零命中且非红线的规则降级/删除；高误杀规则改判定或回人工；高 token 成本、低命中的规则从 prompt 移到 hook/gate。

## 9. 命令

```bash
node .dockmaster/scripts/metrics.mjs ingest [--rebuild] [--json]
node .dockmaster/scripts/metrics.mjs report [--window 30d] [--json] [--no-save]
node .dockmaster/scripts/metrics.mjs funnel [--window 30d] [--json]
node .dockmaster/scripts/metrics.mjs slo [--window 30d] [--json]
node .dockmaster/scripts/metrics.mjs governance [--window 30d] [--json]
node .dockmaster/scripts/metrics.mjs doctor [--json]
node .dockmaster/scripts/metrics.mjs verify [--latest|<report-id>]
node .dockmaster/scripts/metrics.mjs explain <task-id> [--json]
node .dockmaster/scripts/metrics.mjs experiment create <spec.json> | list | assign <id> <task-id> | report <id>
node .dockmaster/scripts/metrics.mjs audit sample [--n 10] [--rate 0.1] | record <task-id> --verdict ok|escaped|unclear | stats
node .dockmaster/scripts/metrics.mjs rules list | rules audit [--window 90d]
```

## 10. 数据质量与限制（v1 如实声明）

- **无 facts 时**：`report` 会输出空漏斗，`doctor` 给 warn；先跑 `ingest`。
- **稳定率**：默认 `unknown`，因为 v1 不自动扫描 git revert/incident；需要 `postmerge_incident` / `reverted` 事件或审计标签。
- **reviewer precision/recall**：需要标注集（`metrics audit` 或 reviewer eval）；v1 不给数字。
- **人类干预**：台账缺失时 `human_touch_rate/override_rate` 记 unknown，不当 0；台账只在 orchestration 的人类动作点生成，自动动作不计入。
- **USD 成本**：需要项目配单价；否则只输出 token 口径。
- **网关实测对账**：仍由 `reconcile` 负责；metrics 的成本读事件账，不替代双账本。
- **跨项目比较**：只做项目内 A/B；跨项目只比同任务类型的相对变化，不比原始合并率。
- **隐私**：facts 只存事件元数据，不存 prompt 正文/代码/secret；项目可通过 `privacy` 声明约束。

## 11. 可移植性

- 引擎面只放定义与算法：`scripts/metrics.mjs`、`scripts/metrics/`、`reference/metrics.md`。
- 项目面只放目标与开关：`project/metrics.json`、`project/rules.json`。
- 引擎代码不含项目字面量；`portability-lint` 覆盖 `scripts/`。
- 缺数据源标 `unknown`，不标 0；`metrics doctor` 检查配置、schema、事实质量、git/CI 源。
- schema 升级：`FACT_SCHEMA` 变更 + `metrics ingest --rebuild` + `metrics doctor`；旧事件通过默认值兼容。

## 12. 下一步接线（不在 v1）

1. orchestrator 在 `task_accepted` 后写 `experiment_assigned`（variant/prompt_profile/model）。
2. worker/reviewer 会话写 `run_id`、`prompt_profile`、`gate_policy_hash`。
3. 门禁/审查命中规则时写 `rule_id`，让 `rules audit` 从“可观测规则”扩展到全部制度。
4. 合并后接 `postmerge` 事件（revert/incident），把 `stable` 从 unknown 变成实测。
5. 网关 source 适配 `reconcile` 的实测账，做 billable vs measured 分歧率。
