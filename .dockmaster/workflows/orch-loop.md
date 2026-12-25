# 核心闭环 runbook（任务卡 → 泊位 → 门禁 → 审查 → 合并）

> 何时读：写任务卡（验收标准怎么写才可机检）、查泊位状态机、处理紧急抛锚（熔断）与看门狗、配后端 / tier / 模型分层、调权限红线、开 fastlane / ui_check、排互斥与并行——核心闭环（worker → 门禁 → 审查 → 合并闸门）每个环节的机制细节都在本篇。命令速查见 [orchestrator.md](orchestrator.md)。

## 任务卡怎么写（验收标准可机器检查是灵魂）

```markdown
---
id: fix-clip-gap-filter          # 小写短横线，即 feature-branch task-id
type: bugfix                     # bugfix | feature | docs | deps | refactor
priority: normal                 # high 先跑
created_at: 2026-10-01T10:00:00+08:00
created_by: human
budget:                          # 可整体省略（回落默认 50 轮/500k tokens/60 分钟/调试 5 次/审查 3 次/合并回炉 2 次）
  max_turns: 50
  max_tokens: 500000
  max_wall_minutes: 60
files_hint:                      # 预期改动范围（glob），越准并发性与纯度检查越好
  - scripts/**          # 例：改 app 则写 app/**
workflows:                       # 注入 worker 的 playbook（至少 feature-branch）
  - feature-branch
gate: L1                         # 允许自动合并的级别上限：L0 仅文档测试 / L1 常规 / L3 全人工
fastlane: true                   # 可选：跳过 LLM 审查省最大开销（只省审查不省闸门；**gate=L3 卡不生效**——L3 审查保护人审质量，见『fastlane 与 ui_check』）
tier: ahead-2                    # 可选：车钟档位 前进1-4（接口键 ahead-1..4；见『后端与 tier』）；缺省命中核心路径自动升 前进4
scratch_only: false              # 可选：产物只落 worktree 非跟踪区不入库——豁免 testCmd 门禁与 XTE no_commit（见『fastlane 与 ui_check』）
exclusive: false                 # 可选：true = 独占分区，与任何在途任务都不并行（大重构）；裸 ** / 未声明 files_hint 视同独占（见『互斥与并行』）
research: websearch-fallback     # 可选（feature 提案必填）：调研 brief id 或 todo（上游管线，见 orch-autonomy.md『上游管线』）
score:                           # 可选：量化评分四因子 1-3 档（纯规则定序用，见 orch-autonomy.md『propose』）
  value: 2
  effort: 1
  confidence: 2
  risk: 1
evidence:                        # 可选：证据清单，一句话一条（与 score 配套）
  - 巡检信号：`knownIssuesDoc` 配置的已知问题账本未修条目
---

# 目标
一句话说清"改什么、为什么"。

# 验收标准
- `node .dockmaster/project/gate/test-gate.mjs` 全绿
- 改动行为有可复现的验证判据（给出可复现的测试命令 + 期望输出；纯文档改动给链接检查或人工核验步骤）

# 红线（可选）
- 遵守 `.dockmaster/workflow.json` reviewNotes 全部红线（零第三方依赖、`.dockmaster/` 契约、引擎/项目边界、锁同步、状态不入库、发布人工等，不逐条复述）
- 不改动 `.dockmaster/project/gate/test-gate.mjs`

# 航次计划（可选；建议复杂卡填写）
- 检查点 1：先做什么 + 怎么验证
- 检查点 2：再做什么 + 怎么验证
- 备选路线：若 X 不通则 Y

# 背景（可选）
第一行逐字粘贴用户原始需求（不转述、不扩写）——worker 理解回执与验船师保真度审查都以它为基准；
随后是现象、复现步骤、相关文件。主体是产品/领域专名（非常识实体）时附查证结论与来源，
查不到就明写「主体待查证」——不许让施工船猜。
```

**门禁按实际改动面分级**：全部改动为 `.md`（纯文档卡，实际分级 L0）时，门禁走轻量路径——本仓未配置 `testCmdL0`，回落 testCmd（`node .dockmaster/project/gate/test-gate.mjs`，秒级，全量跑也无负担）；本仓无 buildCmd，build 复核自然跳过（gate_result 事件带 `scoped: l0` 标记可审计）。**验收标准是灵魂**：作业船（worker）拿它当航海目的地、审查者（验船师）当评判基准、人（船东）当验收清单。写"做得好用一点"等于没写。**自报不可信**——orchestrator 亲自跑 testCmd 复核（token（可计费口径，剔除缓存读）、失败尾部 200 行都有据可查）。航次计划段（SOLAS V.34 计划先行）要求 3-6 个检查点、每个一句话「做什么 + 怎么验证」、末尾一行备选路线；planner / propose 产卡会自动补写该段。

**提交口 L0 校验（2026-11-15）**：`submit` / autopilot 自动提交时确定性检查验收标准——至少一条须含可机检锚点（验证命令 / 测试文件路径 / 行为断言词），空洞标准拒绝提交并附修复示例（scanner 卡豁免，巡检卡的验证闭环是复扫）。**复诵与逐条对账（同日）**：worker 开工按纪律第 0 条把目标/验收/红线/计划复诵进 NOTES.md；编排器确定性预检（复诵关键词 / 目标文本重叠双探针）并把 NOTES 复诵段与预检事实注入验船师 prompt，复诵与实际改动矛盾计阻塞项。worker 契约块新增 `acceptance: m/n` 申报行，自报缺口（m < 卡内条数）不等门禁直接送返工（`acceptance_gap`），反复缺口计入调试子循环熔断；验船师按验收标准**逐条 pass/fail 裁决**（fail 计阻塞项），审查输出缺 REVIEW_SUMMARY 汇总行时先补问一次、仍缺才按 blockers=1 保守判罚（不再白烧返工轮）。
**主体保真度三道防线**（源自 网关 时期绘画卡「照卡硬干出错误主体」的系列事故，方法论句式保留、案例背景通用化）：需求主体被写错或写成占位物，施工船照卡硬干、验船师照卡硬审，两层全绿却交付了错误主体——「精致地做错东西」比做坏更浪费。堵法三层，缺一不可：① 需求原文逐字进卡背景段（人写卡与 planner/propose/spec 产卡同一要求）；② 施工船「任务理解回执」（结束纪律 0.5 条：主体×动作×载体×验收外观四要素分解，主体非常识实体必须先查证，查证失败报 stuck 要信息而非猜占位物）；③ 验船师维度 0 需求保真度审查（对照背景节逐项核对，主体不符直接阻塞，不因实现质量高放行）。**残留盘点与关联内容全量过滤（改造类任务）**：先调研后动工（卡面资料只是起点，施工船须独立检索核验主体典型特征，含「哪些明显不属于它」）；换主体/换协议/换格式时与主体关联的内容全量过滤（命名/标题/文案/示例/注释），grep 旧名归零是完成条件；验船师审查范围 = 与主体关联的全部内容而非 diff 触碰面，主体名或用户可见文案漏改计阻塞、纯注释漏改计建议。**可测量验收（通用收敛闸）**：「判定做对了没有」不能靠同一模型的自我感知——自检与错误同源；查证产物必须是**可测量指标与参照物**（长度/取值/对照物），「像/大概对」不是验收标准；实现后逐指标自查，可运行的必须实际运行对照；验船师对照指标审查、可运行的必须实际运行不只核代码。原则：文字约束召回错误类别，机器闸门判定对错——能用 grep/测量/运行对照关掉的，不靠加规则。**机器自检清单（实施落地）**：`.dockmaster/scripts/ship-selfcheck.mjs <checklist.json>` 把上述检查动作变成可执行工件——清单随卡下发（grepZero 禁词归零 / countAtLeast·countEqual 结构计数 / tagBalance 标签配对 / jsSyntax / cssBraces / fileSizeMaxKB / noExternalRefs 七类），施工船交付前必须跑、输出全绿原文贴报告；验船师独立重跑同一清单复核（机器结果优先于转述）。0.5 条同步瘦身：prose 只留意图层（理解/调研/盘点/过滤的原则），检查细节外置脚本——prompt 长度不再随事故线性膨胀（多指令堆叠遵守率衰减：arXiv 2309.11247）。

`run` 在 TTY 下会在人工闸门处交互（a 批准 / v 看 diff / r 驳回 / b 打回 / q 搁置）；非 TTY 打印提示后退出，用 approve/reject/retry 异步处理。

## 泊位状态机（哪里找我的任务）

```
pending（待泊）→ running（在坞作业）→ reviewing（验船）→ awaiting-human（等待船东放行）→ merged（出港）
                  │           │                       │
                  ↓           ↓ 审查阻塞回 running    ├─ reject → failed/（退关）
               blocked                             └─ retry  → running
              （搁浅）
                  │
                  └─ resume（拖救）→ running ／ abandon → failed/（退关）
```

- **blocked/（搁浅）**：worker 自报 stuck、预算/迭代熔断（紧急抛锚）、异常结束。人接手：`resume`（注入事件时间线 + NOTES.md 现场续做，坞长组织拖救）或 `abandon`（转 failed/，worktree 按 `worktree-rescue.md` 清理）。
- **failed/（退关）**：红线门禁或人工驳回。**红线失败不可调试——改设计，别改门禁**。
- awaiting-human/ 不一定是等人：并发 drain 下自动合并卡就绪后也暂居这里等合并列车整合（最新裁决 `merge_ready`），整合完成由 drain 父进程落 `merged/`，无需人工批示（见『互斥与并行』『合并列车』）。
- 运行态（queue/、logs/）不入库；崩溃后重启即从 running/ + events.jsonl 恢复。
- pending（待泊）的卡若属受限航道（`type: deps` 或 files_hint 命中核心/发布路径），开航前需人工引水确认：`run <id> --pilot-approved`（见 orch-autonomy.md『引水闸』）；未确认的卡在 drain 中被跳过并列入「待引水」清单，队列保留不动。

## 紧急抛锚（熔断）与看门狗（自动停，不会烧钱）

| 触发 | 行为 |
|---|---|
| 轮次 / token / wall-clock 超预算 | kill 进程树 → blocked |
| 测试修复超 `max_test_iterations` / 审查返工超 `max_review_iterations` | blocked（附失败尾部） |
| worker 契约块自报验收缺口（`acceptance: m/n` 且 m < 卡内条数）反复未收敛 | 不等门禁直接返工（`acceptance_gap`，与测试修复共用 `max_test_iterations` 计数），超限 blocked |
| 看门狗（`watchdog.mode: actuate`）连续 2 次判定无实质进展 | kill → blocked |
| 合并回炉（rebase 冲突 / 整合验证失败）超 `budget.max_merge_retries`（缺省 2） | 门禁前预整合阶段 → blocked；整合阶段 → 留在 awaiting-human 等人工（`merge_rework_limit` 留痕） |
| 燃油 80%（token/wall） | 软告警 `budget_low_fuel` + 引水传令自动注入收尾令（不熔断） |

上表除「合并回炉超限的整合阶段」（记 `merge_rework_limit`，卡留在闸门）外全部记 `circuit_breaker` 事件，**永不静默重试**。看门狗缺省 observe 档：每 20 个 worker turn（`watchdog.everyTurns`）由一次性只读 LLM 判断是否空转，疑似只记 `watchdog_suspect`；actuate 是显式配置。每任务最多查 5 次，自身故障记 `watchdog_error`（≤3 条后静默）。瞬时故障（429/网络签名）原地退避重试 60s×attempt ≤3 次（`worker_retry` 留痕），不算熔断。

## 后端与 tier（执行/审查各用什么引擎与模型）

- **后端**：`--backend mock|claude-headless|zcode-headless|codex-headless|dsh-headless`。缺省沿用上次会话；mock 只测闭环本身。**默认 `worker.backend: claude-headless`**——claude CLI 按本机 `~/.claude/settings.json` 配置运行；宿主若经自建网关/代理供给，连通性由宿主自行验证。zcode/codex/dsh：备选引擎**本仓未启用**（接口契约保留：`--worker-backend` 显式点名 + 引擎切换人工闸门；dsh 无逐 turn 自报，若启用 budgetProfiles 必配 `max_wall_minutes`）。claude 侧对等的 `ORCH_CLAUDE_CLI` 仅覆盖可用性探测/诊断定位（.cjs/.mjs/.js 用 node 直跑；worker 拉起仍走 PATH claude，不随它改道）。**引擎切换人工闸门**：最终引擎 ≠ workflow.json `worker.backend` 即拒绝启动（resume 沿用也不豁免），须 `--approve-backend-switch` 或 `ORCH_APPROVE_BACKEND_SWITCH=1`——切换引擎=切换计费方，必须过人（2026-10-29 夜跑静默换引擎烧穿账单的事故防线）。
- **异构审查**：执行与审查是两个独立会话。审查引擎解析顺序：`--review-backend` 显式 > workflow.json `review.backend` > 上次 `review_spawned` 事件（retry/resume 不换审查引擎）> **自动异构**（按序取第一个 CLI 可用的候选：claude→zcode→codex→dsh→claude 环；mock 永不异构）> 回落同源（记 `review_backend_fallback`）。**去相关的关键是引擎异源——只拆会话不换引擎仍有共同盲区**。**审查模型分源（2026-11-08 收口）**：workflow.json `review.model`（执行侧对应 `worker.model`）给审查会话配独立上游模型——引擎同源时至少换脑子（模型异源去相关；值走 网关别名重写，编排器原样透传不校验）。模型解析顺序：`--review-model` 显式 > tier.reviewModel > `review.model` > 不传（跟随引擎默认；未配时 `review_spawned` 事件与决策留底不带 model 字段，消费者兼容）。model 仅 claude 系生效（zcode 跟随用户 ZCode 默认）。引擎 + 模型双异源才是完整互审。
- **双 critic 并行审查（高风险卡，2026-11-20）**：改动**实际命中** `corePaths`/`releasePaths` 的卡（与分级同源判定：`policy.mjs hitsCoreOrRelease`，core 与 release 都是路径前缀、目录条目罩住其下文件；package.json、未识别文件等保守归高的 L2 **不**触发——不算卡面声明的核心面），审查阶段经 `Promise.allSettled` 并行出**两只** reviewer：主 critic 走既有模型链，副 critic 模型解析 `review.dualCritic.secondModel` > `research.model` > `worker.model` > 引擎默认（缺省避开 worker.model 的 why：执行模型与被审代码同源，恰是本机制要打破的盲区；backend 同 `review.backend`，显式 role 契约 `reviewer`）。两只 verdict 的 blockers 取**并集**（行级提取 + 归一化去重；提取数与契约计数对不上时回落取两 critic 较大计数——取严不放大），并集 > 0 走既有返工链，修复 prompt 引用双 critic 全文 + 尾部去重清单。降级语义：一只失败（spawn 拒绝 / 引擎 exit≠0 / 无契约块）→ 用幸存者结果不丢审查（`review_critic_degraded` 留痕 critic/死因）；双失败 → 既有引擎故障路径（`review_engine_failed` + blocked）。留痕：两条 `review_verdict`（副 critic 带 `critic: 'second'` + `model`，并集轮附 `union_blockers`/`union_deduped`/`union_mode`；消费者取「末条」语义天然兼容——并集 > 0 必走返工不落 awaiting-human，sweep 只在并集 = 0 时读到副 critic 的 0）。依据 arXiv 2610.34577：并行多 critic ≈ 多轮返工精度、成本低 19%——单 critic 同源盲区是漏网根因型。开关：`"review": { "dualCritic": { "enabled": false } }`（缺省 true——仅高风险卡生效面窄；boolean 简写 `"dualCritic": false` 兼容）。
- **tier 车钟档位（前进1-4，接口键 ahead-1..4）**：按航程难度选服务与模型——
  | 档位 | 接口键 | 适用 | tokenEnv |
  |---|---|---|---|
  | 前进1 | `ahead-1` | 纯文档/测试小改（最省） | `<envPrefix>_TIER_AHEAD1_TOKEN` |
  | 前进2 | `ahead-2` | 常规轻活 | `<envPrefix>_TIER_AHEAD2_TOKEN` |
  | 前进3 | `ahead-3` | 常规重活（默认推荐） | `<envPrefix>_TIER_AHEAD3_TOKEN` |
  | 前进4 | `ahead-4` | 核心/发布路径与复杂特性（旗舰全速） | `<envPrefix>_TIER_AHEAD4_TOKEN` |

  ① 网关 侧按档位建 profile + 钉定路由的 harness（`gateway test <harness>` 验证连通），profile 可加 `tier` 标签（与档位键同名，如 `tier = "ahead-4"`，故障切换同档隔离）；② workflow.json `tiers` 各档配 `tokenEnv`（token 走环境变量不入库，可选 `workerModel`/`reviewModel`/`provider`/`gatewayBase`；示例：`DM_TIER_AHEAD1..4_TOKEN`，前缀随 `envPrefix`）；③ 任务卡写 `tier: ahead-3`（1.0.0 起不再接受旧档位别名）。`files_hint` 命中核心/发布路径自动升 前进4。某档 tokenEnv 未设 → 该档回落全局默认（显式点名告警、自动升档静默）。模型优先级：CLI > tier > 全局默认。zcode-headless 不支持 tier。
  **网关权威校验（`gatewayAdmin: true` 显式开启；宿主可在 workflow.json 开启）**：开启后编排器用 admin 面（读 `~/.gateway/gateway.json` 的 port+admin_token，或 `ORCH_GATEWAY_BASE`/`ORCH_GATEWAY_ADMIN_TOKEN` env 覆盖——测试/多实例）调 `POST /_gateway/tier-validate`，问网关「tier token 现在真实解析到哪个 profile、带什么 tier 标签」。分级处置：**tier 已打标但 token 指向别档/无标签 profile → 派发前阻断**（重活静默落到别档服务正是 tier 隔离要防的事）；token 网关解析失败 → 阻断（tier 流量每笔都会 401，派发必烧）；tier 未在网关打标 → 告警不阻断（向后兼容）；网关不可得/旧版无端点 → 回落 advisory 目录校验，行为不变。不开启 = 纯 advisory（与历史一致）——可移植工具链不得默认读用户 home 下的 网关 状态。
- **模型分层（便宜勘察/强施工/审查异模型；模型值全部集中 workflow.json 一处可调，worker/review/scan/research/propose/watchdog 各面取值见 workflow.json）**：按角色分脑子，不再全链一刀切——
  - **施工分档**：`tiers.ahead-4.workerModel` 给旗舰档配旗舰模型（核心/发布路径的重活值得旗舰推理能力）；`ahead-1..3` 不配即回落 `worker.model`（轻活够用最省）。生效优先级 `--worker-model` CLI > tier.workerModel > 动态选船按船注入 > 全局默认（链路既有，配值即生效；model 仅 claude 系生效）。
  - **勘察类小模型**（只判断不施工的一次性短调用，省执行档位配额与容量）：`scan.smartModel`（信号语义过滤）、`watchdog.model`（进展判定；缺省跟随执行模型）、`propose.model`（planner 需求综合与 intent 意图编译共用，会话留痕 meta.model）。教训保留：planner / research 是检索重会话——**弱模型检索接地失效（2026-11-08 实证，产出旧世界内容），禁用于一切检索型会话**（取值见 workflow.json）。scan 模型解析：`scan.smartModel` > `review.model` > 引擎默认。
  - **审查异模型**：`review.model` 与执行模型同 provider 异模型——引擎异源之外补齐模型异源，双去相关才是完整互审（取值见 workflow.json）。
- **长跑加固速记**（详设见 design doc v1.2）：预算按引擎校准 `budgetProfiles.<backend>`（**max_tokens 语义 = 可计费口径**，2026-11 usage-cache-read-scope：GLM 网关缓存读占大头、总口径预算虚胖，熔断与 reconcile 分歧率已改按「剔除缓存读的 billable」比较，budgetProfiles 数值可按真实消耗回调——调大不关闭，wall-clock 兜底不变；旧事件/旧网关日志缺新字段自动回落旧口径并标注）。**wall 校准建议**：按宿主近 30 天 `stats` 的 merged 卡平均 wall 值 + 余量设置 `budgetProfiles.<backend>.max_wall_minutes`（缺省 60 分钟，常把长任务在正常施工中途拦腰砍断、落 blocked 等人工）。wall 是确定性真闸且不参与 autoresume；宿主可按自身分布调大（配合 budget_low_fuel 80% 软告警收尾令），调大不关闭。gatewayProvision 的凭据 TTL 随之按卡 wall 收敛（见 orch-supply.md『每任务一次性凭据』）。drain 起跑前引擎预检（CLI 不可用拒绝启动，不再逐卡烧成 blocked）；成功出港（merged ✅）与落位（awaiting-human/blocked/failed）均发 webhook（`${envPrefix}_ORCH_WEBHOOK`——Windows 无 osascript/系统通知通道，webhook 配到飞书自定义机器人即弹群消息）；worker prompt 带结束纪律（done 前自验、同一条命令被权限拒满 2 次即 stuck、禁 `git -C` 与 `;`/`&&` 复合命令）。
- **Windows 权限墙已根修**：claude CLI 在 Windows 的 shell 工具是 **PowerShell**——白名单/红线一律 Bash+PowerShell 双形态双发，worker settings hook matcher 为 `Bash|PowerShell`。
- **开航前海况观测（fleet observe，纯观测零决策，2026-11-03 船东定案阶段 1）**：每次派发（run 闭环入口）先拉网关 admin 面（`/_gateway/config` + `/_gateway/metrics`，`gatewayAdmin: true` 才启用），把「服务清单/熔断状态/各客户端指向」压缩成 `fleet_observed` 事件落任务时间线。告警三类（只照亮不拦截）：**dogfood_bypass**（本船对应客户端指向 网关 之外的端点——船将直连上游，燃油实测与 reconcile 对账失效）、**not_attached**（客户端未经 网关 接管）、**meltdown_active**（有服务在熔断）。船↔harness 映射：zcode-headless↔zcode、claude-headless↔claude-code、codex-headless↔codex、dsh-headless↔dsh（2026-11-22 补齐——codex/dsh 船自此纳入海况判读；codex 带 tier token 时派发协议预检②生效，dsh 协议自适应不受预检②约束）。未开 gatewayAdmin 完全静默（行为不变）；开了但网关不可得 → 一行提示继续派发。选船仍走既有静态规则，引擎切换人工闸门不变。
- **prompt 纪律**（对齐 Anthropic 长时程 harness）：done 前自验测试、干净提交、不越界；**同一条命令被权限拒绝满 2 次即 stuck 熔断**；环境层禁 `git -C` 形态与 `;`/`&&` 复合命令。spec 卡 design/requirements 用 **worktree 文件引用**（防 headless 引擎 argv 上限），prepare 时由 orchestrator 拷贝进 worktree。reviewer prompt 注入 REVIEW.md 纪律摘要（截 8000 字符）。files_hint 解析自动剥反引号/引号。
- **Budget 会话级记账**：committed+sessionMax（跨 fixup 会话不再互相覆盖漏计），每次 worker_spawned 落 `budget_baseline` 事件（含 `tokens_billable`）。max_tokens 熔断与低油量告警按**可计费口径**（billable = tokens_in − 缓存读 + tokens_out；budget_snapshot 另发 `tokens_billable`/`tokens_cache_read`，旧口径字段保留）。
- **LLM 决策留底（decision trace）**：看门狗（watchdog）/ scan 语义过滤（smartfilter）/ 独立审查（review）/ planner 规划会话（propose/intent，落 `logs/planner-<时间戳>/`，成功与重试失败都留）四类 LLM 决策点把**模型输入与原始输出全文**落盘 `.dockmaster/state/logs/<任务id>/decisions/<类型>-*.json` 供复盘（planner 重试失败日志同时附 exitCode 与 stderrTail 尾部 ≤200 字符）；超 64KB 截前缀、每类型滚动保留 20 份；workflow.json 可选键 `"trace": { "enabled": true, "maxPerTask": 20, "maxInputKB": 64 }`（缺省开启）。看门狗熔断卡不参与 blocked 卡自动续（防「误杀→续跑→再误杀」循环）。

## 权限红线（worker 被什么拦了）

worker 会话注入专属 policy hook：git push/tag、npm publish、受保护端口（workflow.json `protectedPorts`，本仓为空 = 端口红线不启用）一律拒。worker 能跑的 git 命令是白名单：`git add / commit / diff / status / log / show / rebase`；`rebase` 供合并回炉时 worker 自己解冲突（见『互斥与并行』『合并冲突自愈』），只动自己的 worktree，且**只放行「把当前分支同步到新基准」的形态**（策略规则 `rebase-args`）：交互形态（`-i` / `--interactive` / `--edit-todo`，headless 下开不了编辑器）、`--exec` / `-x`（在每个重放的提交上执行任意命令）、`--update-refs`、`--root`、第二个分支参数（含 `git rebase - <分支>`：`-` 是上一次检出分支的速记）一律拒；`-s` / `--strategy` 只认内置合并策略（自定义策略名会让 git 去执行 `git-merge-<名字>` 这个外部程序）（`--opt=value`、缩写、引号、环境变量前缀等变形同样识别）。另外两条同类收口：git 经 xargs 调用的形态一律拒（`git-stdin-args`——子命令与参数可能来自标准输入，把 git 命令连同参数写全）；`git --exec-path=<dir>` / `GIT_EXEC_PATH` 指定别处 git 可执行目录的形态一律拒（`git-exec-path`）。**发布动作是硬编码红线，任务卡写了也没用**。机器级 dispatcher 一次注册全项目生效（`cp .dockmaster/hooks/policy-dispatch.mjs ~/.dockmaster/hooks/` 后用户级 hook 指向它）——该机器级 dispatch 通道**本仓未注册**，当前红线由会话级 policy hook 把守。

2026-12-19 安全加固后的口径（括号里是审计账 `policy.jsonl` 的规则名）：

- **git 子命令是白名单**（`git-not-allowed`）：`add / commit / diff / status / log / show / rebase` 加只读查询（`blame / grep / ls-files / rev-parse / rev-list / merge-base / describe / show-ref / for-each-ref / restore …`）。表外的内置子命令一律拒——`send-pack` / `fetch` / `pull` / `update-ref` / `symbolic-ref` / `reset` / `clean` / `stash` / `switch` / `difftool` / `mergetool` / `submodule` / `filter-branch` / `update-index` / `credential` / `ls-remote` / `remote` / `clone` 等；别名与自定义子命令拒（`git-unknown-subcommand`，`git lfs …` 也在内，需要时走人工）；限定形态之外的用法拒（`git-subcommand-form`：切分支、删改建分支、增删移 worktree——还原文件写 `git checkout -- <路径>` 或 `git restore <路径>`）。
- **git 的改道形态**：`-c` / `--config-env` 临时配置拒（`git-inline-config`）；`git config` 只读（`git-config-write`）；`-C` / `--git-dir` / `--work-tree` 把操作落到别的检出拒（`git-elsewhere`）；非字面量 git（`/usr/bin/git`、`git.exe`）拒（`git-obfuscated`）；子命令位置或逐参数裁决子命令（branch / checkout / worktree / config / rebase / merge）的参数位上是 shell 展开拒（`git-subcommand-form`——展开出来的可能是删分支或任意命令的选项）。
- **引号与反斜杠不是伪装手段**：策略按 shell 分词后的词判定——`node -"e"`、`fin\ish`、`--install-m\achine` 到 shell 那里就是本名。提交信息里的 `; git tag …` 是引号内的数据，不误拦。
- **再起一条命令的包装头一律拒**（`wrapped-command`）：`sudo / doas / nohup / time / nice / eval / watch / timeout / parallel / xargs …`，以及 PowerShell 的 `iex / Invoke-Expression / Invoke-Command` 与 find 的执行谓词（`-exec / -execdir / -ok / -okdir`）——超时由预算层提供，不要自己包，逐文件的处理写成已提交的脚本。命令位上是变量或命令展开（`$G push origin main`）拒（`expanded-command`）。`then` / `!` / `{ … }` / `command` / `exec` 是 shell 语法，剥掉后按其后的命令判定。
- **危险的赋值前缀拒**（`env-override`）：`GIT_EDITOR='…'`、`GIT_CONFIG_*`、`GIT_EXTERNAL_DIFF`、`NODE_OPTIONS`、`NODE_PATH`、`PATH`、`PYTHONPATH`、`LD_PRELOAD`、`NPM_CONFIG_*`……只需让 git 不开编辑器时写 `GIT_EDITOR=true`（放行）。PowerShell 的 `Set-Item / New-Item env:<危险变量>` 同拒。
- **输出不得写到会话检出之外**（`redirect-outside`）：`> ~/x`、`> /abs/path`、`tee`、`git diff --output=`、`node --redirect-warnings=`；写相对路径、`/dev/*` 或临时目录（`/tmp`、`$TMPDIR`、`%TEMP%`）。
- **解释器与 shell**：从标准输入吃代码拒（`interpreter-stdin`：`node < x.mjs`、`cat x.mjs | node`、不点名的 `node --test`、`curl … | sh`、`sh < x.sh`、`bash <<EOF`、`source <(…)`）；参数位上是命令替换或变量拒（展开出来的文件名无从校验）；引用方式不改变判定——`$'-e'`、`-e$EMPTY`、`${X}-e`、`--import=$X` 都按本名论（引号与展开是 shell 语法，不是伪装手段）。npx 的 `-c / --call`、`-p / --package` 拒；npm 的 `--prefix / --userconfig / --globalconfig / --node-options / --script-shell` 拒（`npm-unsafe-flag`）。**脚本基线**：解释器与 shell（`bash x.sh` / `source x.sh`）执行的脚本必须已提交进 HEAD 且与 HEAD 是同一个 blob（`interpreter-script-untracked` / `-dirty` / `-outside`），脚本位是目录（`node .`）拒（`interpreter-script-dir`）——先提交再执行；未提交的 `package.json` / `.npmrc` 同样拒（`scripts-tamper`）。声明的 testCmd 调用的门禁脚本「已提交后被改过」也拒。
- **引擎控制面**（`engine-control`）：`orchestrator.mjs` 的任何子命令、`feature-branch.mjs` 的 `start / finish / queue / train / backport`、`init.mjs` 的 `init / new / upgrade / migrate`、`host-sync --install-machine` 一律拒——合并与批准归编排器闭环或人工。`init.mjs doctor / refresh-lock`、项目级 `host-sync`、`feature-branch.mjs list` 照常可用。

## fastlane 与 ui_check（提速与 UI 冒烟）

- **fastlane**（任务卡 `fastlane: true`）：跳过 LLM 审查子循环（不 spawn reviewer、不进 reviewing），`review_verdict` 记 skipped。**只省审查、不降任何闸门**：自动合并四前提（无 drift 降级 + 声明与实际分级均 L0/L1 + 实际≤声明 + scope 无越界）原样生效。失效规则（记 `fastlane_skipped` 附 reason，失效后本次 run 不复活）：实际分级 L2/L3 → 回常规链路（核心路径恰恰最需要审查）；drift 降级期 → 回常规链路；卡 gate=L3 → 跑前即失效；workflow.json `fastlaneAllowed: false` 团队总开关。适合纯 docs/test 小卡。
- **ui_check**（`ui_check: true`）：卡面字段保留（接口契约），但**本仓未配置 `uiCheckCmd`**——声明了该开关的卡快速失败留 pending（既有语义），本仓不要开。
- **scratch_only**（`scratch_only: true`）：产物只落 worktree 非跟踪区（如 `scratch/`）的卡声明——豁免 **testCmd 门禁**（git diff 无改动面可测，照跑只会空转）与 **XTE no_commit 规则**（零提交是卡面声明的合规形态）；其余门禁（scope_purity 等）照跑不豁免。适用面：基准卡、一次性探针、纯人工验收产物。

## 互斥与并行（谁在跑、能并行吗）

- **调度器锁**：drain / nightly / scan --run / watch 共用一把（`.scheduler-lock.json`），后来者提示退出；持锁进程死 = 陈锁自动接管。手动 `run <id>` 不抢调度器锁。
- **任务锁**：每卡 `.run-<task-id>.lock`——同一泊位（worktree）不允许两个进程同时驱动（两个 worker 会写同一个 worktree）；人工 agent 经 feature-branch start 认领同一把锁（claim-before-execute，见 orch-ecosystem.md『与 feature-branch 的关系』）。**人工批示与自动批示共用这把任务锁**：`approve` / `retry` 从动作开始到 finish 合并返回全程持锁，锁被别的进程持有时 `approve` / `reject` / `retry` 一律拒绝并点名持有者（pid + 动作）；自动批示 sweep 逐卡动作前复查卡仍在 `awaiting-human/`，finish 返回时卡已离开闸门则不记 `merged`、本轮 sweep 余卡照常处理。不经 orchestrator 的人工直跑 `feature-branch finish` 只持 `.finish.lock`，不在这把锁的覆盖内。**人工认领的持久记录是事件链里的 `manual_claimed`，不是任务锁**（start 只短暂持锁、进程退出即释放）——孤儿自愈按 `manual_claimed`（最后一条 `worker_spawned` 之后，或全链无 spawn）识别人工属主：既不自动续跑（防与人工 agent 双写同一 worktree），也不落 blocked（撤销人工现场），只落 fleet 观测事件 `orphan_heal_manual_claimed` 留痕、不动卡。
- **并行 drain**：`drain --workers 3` 最多 3 卡同跑，按改动面分区互斥（`docs/**` 与 `test/**` 可并行；裸 `**` / 未声明 files_hint、卡面 `exclusive: true` = 独占）。想让任务可并行，把 files_hint 收窄到独立目录。`gatewayAdmin: true` 的仓库并发还受 **供给闸**（见 orch-supply.md『worker 并发供给闸』）约束：有效并发 = min(请求并发, provider 容量)——上游没解锁 `max_concurrency>=2` 时请求多档也只跑单 worker（fail-safe，防 429 烧上游）。
- **编排器 × 人工 finish 撞窗**（2026-11-22）：闭环在门禁跑套件的 5–9 分钟窗口里做卡片流转/worktree 清理，会撞宿主仓 host-guard 哨兵（fail-closed 必红）。不做全程互斥（编排器 mutation 散布全 run 生命周期，持锁会饿死并发 finish）；改走两条路：feature-branch finish 验证开跑前**预检活跃任务锁**（命中则**等静默**再开跑，上限 10min；`AGENTS_ALLOW_COLLISION_WINDOW=1` 可豁免）+ host-guard 归因落 marker（worktree 的 `node_modules/.orch-collision.flag`）→ finish 读到**等静默自动重跑门禁一次**。整合测试在锁外进行、`.finish.lock` 只罩落钩（见 feature-branch.md『合并回基准分支』）。
- **分区怎么判**（2026-12-12）：「在途」= 改动尚未进基准分支的任务，不只本进程的子进程——别的终端在跑的 `run`（存活任务锁）、交互 agent 经 feature-branch start 认领的卡、合并列车待整合的卡都登记在案。候选卡与任一在途的**声明面**（files_hint，完整固定前缀按段比较：`src/ui` 与 `src/ui/panel.ts` 相交，`src/ui` 与 `src/uix/` 不相交）或**实际改动面**（在途 worktree 里真实改动的文件——卡写窄了照样拦，fleet 记 `partition_overlap`）相交就不派。挑卡与串行 drain 同一把钥匙（priority → 评分 / 先到先跑；`scheduling.humanSlot` 开启时人工卡优先）；队首被在途挡住时，与它改动面相交的后车一并等待（**不许插队**——否则独占 / 高优卡会被低优卡持续插队饿死），不相交的照常填补空位。
- **门禁前预整合**（2026-12-12）：worker 收工后、门禁开跑前，编排器先把任务分支 rebase 到当前基准（记 `base_sync`）。门禁与审查看的就是即将合入的树——基准在开工后前进过，不必等到整合阶段才发现；基准此后不再前进的话，门禁结论直接用于**免验证落钩**（此前门禁跑在旧基准上，整合时多半要全量重跑）。worktree 有未提交改动时跳过同步，留给整合阶段。
- **合并冲突自愈**（2026-12-12）：预整合时 rebase 冲突当场打回 worker——卡留在 `running/`，回炉指令（冲突文件清单、基准上动了这些文件的提交、解决步骤）注入下一个 worker 会话，worker 用 `git rebase` 自己解决后照常过门禁。整合阶段（approve / 自动合并 / 合并列车）的 rebase 冲突与同步后的整合验证失败（文本合得上、行为合不上——回炉段带失败输出尾部）同样打回；人工 `approve` 遇这两种情形分别以退出码 3 / 4 结束并打印两条出路。回炉有界：每次记 `merge_rework`，超过卡面 `budget.max_merge_retries`（缺省 2）→ 门禁前预整合阶段转 `blocked/`（`circuit_breaker` reason `max_merge_retries`），整合阶段留在 `awaiting-human/` 等人工（`merge_rework_limit`，两条出路：人工在 worktree 解决后 approve / `retry` 带指令续做）。`start` 为仓库打开 `rerere`：同一处冲突按既往解法自动续跑，不计回炉。
- **合并列车**（2026-12-12）：并发 drain 下自动合并卡的整合收口到 drain 父进程——子进程过完门禁与审查后报到「就绪」（`merge_ready`）即退出，卡暂居 `awaiting-human/`（**不是等人批示**）；父进程在**静默点**（无在途子进程）把就绪卡一批整合，**一批只跑一次门禁**（冲突卡隔离、红批退回逐张，入口见 feature-branch.md『合并列车』）。在途未清空时只做免验证落钩：门禁结论仍有效的卡即时合入，结论已失效的卡等静默点重验。父进程崩在半路遗留的就绪卡不会没人管：下次 `drain`（串行 / 并发都算）一开始就接续整合，`autoapprove` sweep 拿到调度锁时也接续（它不把就绪卡当超时批示；别处还有任务在跑时只做免验证落钩，不为批验干等静默），整合不了的留人；想立刻处理某张可 `approve <id>`。静默点**先整合再派发**——就绪卡尽早合入、它占的分区尽早释放，代价是那一轮门禁期间 worker 空闲。拿不到任务锁的卡本轮不带（`busy`），仍是就绪态。人工闸门卡（L2/L3）不走列车，`approve` 仍是即时合并；合并队列（`feature-branch.mjs queue`）避让列车名下的卡。
