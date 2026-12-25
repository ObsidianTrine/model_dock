---
name: dockmaster
description: >-
  坞长调度台：把一句话派活翻译成任务卡，驱动 .dockmaster/scripts/orchestrator.mjs 自治闭环
  （拆卡 → 后台 headless worker → 门禁 → 独立审查 → 合并到本地 main，不 push 远程）。
  用户说 /dockmaster、「让坞长做 X」「派个任务给 dockmaster」「开船：修一下 X」「用前进2跑」时使用；
  「自由航行 / 自己找活干跑一阵」→ sail，「先调研 X」→ research，「先设计再施工」→ spec，
  「验证全链路 / 跑个冒烟」→ 冒烟配方，「定时巡检」→ nightly/schedule，连续自治 → watch。
  对话可指定档位（前进1-4）、引擎（harness）与服务商/模型。
  仅在用户指名派活时加载；只是提到 dockmaster 而没派活，先问一句，不要抢跑。
---

# dockmaster —— Dockmaster 港务调度台

> **Dockmaster（坞长）** = `.dockmaster/` 自治编排体系的名字；命令行仍是 `orchestrator.mjs`。对每艘船它是船长，对整支船队它是坞长——harness 是船、大模型是发动机、船东（用户）递托运单等出港。完整叙事与 runbook 地图见 `.dockmaster/workflows/orchestrator.md`。

**一句话派活**：「帮我优化 README，前进1」「让 dockmaster 修 XPLAT-09，前进3」「开船：审查用 zcode」。你的职责：把这句话翻译成托运单（任务卡）、按档位派船、盯闸门、汇报结果——**自动做完所有决策，最多问一个问题**，其余在汇报里说明「选了什么、为什么、怎么说一声就改」。**卡是生成物**：默认用 `intent` 让 Planner 代写，你只补 gate/档位等系统覆盖；不要要求用户手写卡。改码的是 headless worker，不是你；你不直接 Edit/Write 仓库源代码。完整手册在 `.dockmaster/workflows/orchestrator.md`，本技能只留调度台最小操作。

## 第 1 步：说意图（任务 + 档位 + 船 + 卡，由 Planner 代写）

卡模板、档位/船/模型选择与字段说明见 [`references/card-translation.md`](references/card-translation.md)。核心纪律：卡是生成物，默认用 `intent` 让 Planner 代写；你只补 gate/档位等系统覆盖。意图卡的写法与示例见同文件「说意图」节。

## 第 2 步：submit + 后台跑

```bash
node .dockmaster/scripts/orchestrator.mjs drafts list           # 待审提案箱（摘要一行一张）
node .dockmaster/scripts/orchestrator.mjs drafts show <id>      # 看 5-8 行计划摘要
node .dockmaster/scripts/orchestrator.mjs submit <task-id>      # 提交 Planner 草稿；submit <卡文件路径> = 专家导入
node .dockmaster/scripts/orchestrator.mjs run <task-id> --worker-backend <船> --approve-backend-switch?   # 单卡闭环（档位对应的船，见第 1 步表）
node .dockmaster/scripts/orchestrator.mjs drain                  # 多卡清队列（--workers N 并发，按改动面分区互斥）
```

**必须后台执行**（Bash `run_in_background`），绝不同步等待。闭环几分钟到几十分钟；引擎起不来（CLI 缺失/429）时**禁止自行换引擎**，退避重试，连续 2 轮失败停下向用户申请批准。后台完成通知到达后进入第 3 步。

## 第 3 步：盯进度、处理闸门

轮询观测（不必密集）：`status` 队列全貌；`status <task-id>` / `logs <task-id>` 事件时间线（worker_spawned→worker_turn→gate_result→review_verdict…）；现场看 `.dockmaster/worktrees/<task-id>/NOTES.md`（复诵 + 航次计划 + 进度）。用户中途补要求：`follow <task-id> "<补充指令>"`（会话边界送达，不必打回重跑）。

**里程碑播报（调度台职责）**：后台跑期间，在三个节点主动向用户汇报（不必等用户问）——① worker 完成、进入门禁/审查；② 审查结论出来（阻塞/建议数）；③ 落位（merged / awaiting-human / blocked）。实现=节点处读一次 `status <task-id>` 摘要转述；让「人在窗口」全程有回声，而不是只在进程退出时响一次。

落位处置：
- **merged** → 完成（L1 自动合并进本地 main）。
- **awaiting-human** → 你亲自看 diff 与审查结论，三选一：`approve`（合并）/ `retry --note`（打回）/ `reject --reason`（废弃）；**拿不准就停下向用户请示**。L3 闸门另有超时委托（分层审核超时委托，orch-observe.md）：落位后缺省 3 分钟内没批，autoapprove sweep 会按最后一条审查结论的推荐自动执行（blockers=0 合并 / >0 限次返工；无审查结论 fail-closed 不动）——所以要批示就趁窗口内批，超时后再批也以先到者为准。
- **blocked / failed** → 异常处置速查（文末）。

## 第 4 步：收尾汇报

全部卡落定后逐任务汇报：改了什么（文件与要点）、测试与门禁结果、审查结论（阻塞/建议数）、合并 commit、耗时与 token 用量（可 `reconcile <task-id>` 对账）。**最后一行固定提示：已合并到本地 main，未 push 远程，是否 push 由用户决定。**

## 其他路径（细节见手册对应节，这里只留闸门纪律）

sail / research / spec / nightly / watch / vts / push-review 等路径的触发条件与闸门纪律见 [`references/paths.md`](references/paths.md)。

## 红线（永不）

- **禁止 push / tag 远程**（本仓不依赖 npm 包——工具链自身零依赖，无 publish 一说）——合并终点是本地 main；worker 被 policy 硬拦，你也不得代执行。确需 push 上远程（船东明确要求）：先过 `orch push-review`（pass 且 24h 内且 HEAD 未变时 hook 闸自动放行 main），或由船东当场 `AGENTS_ALLOW_PUSH=1` 授权（见 orch-autonomy.md「push 审查门禁」）。
- **受保护端口永不触碰**（`workflow.json` 的 `protectedPorts`；本仓未配置 = 不启用）。
- 不改门禁与熔断逻辑来「让任务通过」；红线门禁失败 = 改设计，不可调试（本仓未配置 port_scan / native_scan 相应门禁，受保护端口由 workflow.json `protectedPorts` 拦截）。
- 自治跑中引擎故障**禁止自行换引擎**（切换=换计费方，必须用户批准）；测试结束清理你拉起的全部临时进程。

## 异常速查

常见异常与处置见 [`references/troubleshooting.md`](references/troubleshooting.md)，完整表在 `.dockmaster/docs/orchestrator-usage.md` §7。

## 深入文档

- 入口与速查（是什么 / 官方映射表 / 命令速查 / 文档地图）：`.dockmaster/workflows/orchestrator.md`
- 核心闭环 runbook（任务卡 / 泊位状态机 / 熔断与看门狗 / 后端与 tier / 权限红线 / fastlane / 互斥并行）：`.dockmaster/workflows/orch-loop.md`
- 自主模式 runbook（引水闸 / 提案与 autopilot / 巡检与 propose / 上游管线 / nightly / watch / sail / push-review / 双向批示）：`.dockmaster/workflows/orch-autonomy.md`
- 供给与守卫 runbook（动态选船 / 并发供给闸 / configGuard / drafts gc / scanAutoFix / 一次性凭据）：`.dockmaster/workflows/orch-supply.md`
- 观测对账 runbook（stats / drift / reconcile / 舰队控制台 / 评测集 / autoapprove / notify-digest）：`.dockmaster/workflows/orch-observe.md`
- 生态与边界 runbook（spec / 发版提案 / 与 feature-branch 的关系 / 移植到其他项目）：`.dockmaster/workflows/orch-ecosystem.md`
- 交管台（VTS 常驻实体：值更簿 / 瞭望哨 / 批示信令 / duty 档）：`.dockmaster/scripts/orchestrator/vts.mjs`（模块头注释即 runbook；CLI `vts start|tell|status|stop`）
- 使用指南（状态机、闸门交互、混合节奏）：`.dockmaster/docs/orchestrator-usage.md`
- 设计与原理：`.dockmaster/docs/design-orchestrator.md`
