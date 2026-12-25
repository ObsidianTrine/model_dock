# orchestrator.mjs 命令参考（orch-commands）

> `node .dockmaster/scripts/orchestrator.mjs <cmd>` 全部子命令速查，按场景分组。
> **权威源 = orchestrator.mjs 的 `usage()` 输出**（本仓无文档一致性测试，以 `usage()` 为准）；本表按域重组便于查阅——改命令面时三处同步：`usage()` / `.dockmaster/workflows/orchestrator.md` 速查 / 本表。
> 场景语义与闸门纪律见对应 runbook：闭环 `.dockmaster/workflows/orch-loop.md`、自主模式 `orch-autonomy.md`、供给 `orch-supply.md`、观测 `orch-observe.md`、周边 `orch-ecosystem.md`。

## 闭环核心（任务卡进、合并出）

| 命令 | 作用 |
|---|---|
| `submit <card.md\|draft-id> [--reason <原因码>]` | 校验任务卡并提交到 pending/（草稿 id 自动在 drafts/ 解析；提交即记人类干预台账；手写卡仅专家导入） |
| `run <task-id\|--next> [--backend mock] [--review-backend <name\|same>]` | 启动单任务闭环（--next 自动取最高优先级 pending；审查后端缺省自动异构互审） |
| `drain [--max N] [--workers N] [--backend mock] [--review-backend …]` | 清空 pending 队列（--workers N 并发跑，按改动面分区互斥、按优先级挑卡；自动合并卡由合并列车在静默点批量整合，见 orch-loop.md『互斥与并行』） |
| `status [task-id]` | 队列全貌 / 单任务事件时间线 |
| `memory status [--rebuild]` | 港务状态板（state/memory/STATUS.md，队列+事件账的可重建投影，不依赖 VTS 常驻）：跨会话 30 秒全局感；文件缺失现场生成；--rebuild 强制重建 |
| `memory list` | 列待批示的记忆候选（nightly 提取产物落 state/memory/candidates/） |
| `memory extract [--dry]` | 手动跑偏好提取（扫事件账人工批示→候选；--dry 只报告不落盘；nightly 自动档每夜自跑，workflow.json memory.extraction=false 关） |
| `memory promote <id>` | 批准记忆候选：锚点核验（事件账可回查）+ 密钥扫描 → 写入 project/memory/entries/ 并机械重建索引（exit 2=锚点缺失 3=密钥 4=slug 冲突 5=超预算） |
| `memory discard <id>` | 丢弃记忆候选 |
| `memory rebuild-index` | 从 entries/ 机械重建 MEMORY.md 索引（人工手改会被覆写） |
| `memory search "<查询词>" [--limit N] [--scope all\|events\|cards\|research]` | 跨任务情节检索（事件账/队列卡/调研 brief 全文子串，无索引全扫；无命中 exit 1；不含 worktree NOTES.md——落位即清理） |
| `resume <task-id> [--backend mock]` | 崩溃任务带恢复上下文续做 |
| `abandon <task-id>` | 放弃任务（worktree 清理按 Rescue 手册人工做） |
| `approve <task-id>` | 人工闸门：批准合并（调 feature-branch finish；rebase 冲突退出码 3、整合验证失败退出码 4——卡留在闸门并打印「人工解决 / retry 打回」两条出路；分支已被别的整合合入、只是分支 / worktree 没清的，补完清理并落 merged/） |
| `reject <task-id> --reason "..."` | 人工闸门：驳回（附原因，转 failed/） |
| `retry <task-id> --note "..."` | 人工闸门：打回重试（附补充指令） |
| `logs <task-id>` | 打印事件时间线 |
| `follow <task-id> <补充指令>` | 运行中任务的直通信息通道（写 inbox，会话边界送达 worker；awaiting-human 用 retry --note） |
| `autoapprove [--timeout N] [--dry-run] [--sleep-first]` | 分层审核超时 sweep：扫 awaiting-human 卡（spec 审查结论仅 autoApprove.specBuild.enabled=true 时扫描，缺省关），把拍板窗口（autoApprove.timeoutMinutes 缺省 3 分钟）已过的按最后一条 review_verdict 推荐自动执行（blockers=0/skipped→merge；>0→限次 retry；无审查结论 fail-closed 不动作；drift 降级跳过）。等合并列车整合的卡（`merge_ready`）不当超时批示，改由合并列车接续整合（一批一次门禁；别处还有任务在跑时只做免验证落钩），整合不了的留人。--dry-run 只报告；watch/sail/nightly 每周期开头自动跑 |
| `stats [--days N] [--json] [--cost]` | 运行度量：每卡 wall/turns/迭代/token 峰值/watchdog/follow-up/合并冲突与回炉聚合 + 整合验证形态（免验证落钩 / 批验 / 全量、整合锁等待）（只读）；--cost 加燃油账（宿主网关实测 × 价目，USD） |
| `drill [--backend mock]` | 弃船演习：临时港 mock 跑一张合成托运单，验证闭环自身健康（不烧真钱、不碰真队列） |

## 自主模式（授权制）

| 命令 | 作用 |
|---|---|
| `nightly [--no-tests] [--plan] [--auto N] [--backend …] [--review-backend …] [--manual]` | 一次完整巡检编排（scan + drift 报告；测试源默认运行，--no-tests 关闭；--plan 加跑 planner 提案；--auto N 顺带跑 high 提案并 drain——worker 烧钱仅在此档）。--manual 显式人工触发，不受 20h 双跑防护限制 |
| `watch [--interval 30] [--max-cycles N] [--backend …] [--review-backend …]` | 连续自治运行：drain → 队列空时 scan+propose → 休眠循环；停止文件 `.dockmaster/state/.watch-stop`；drift 降级自动退出 |
| `sail --minutes N（或 --duration 2h\|90m\|1h30m\|90s）[--max-tasks N] [--max-cost-usd N] [--interval 10] [--backend …] [--review-backend …]` | 自由航行：时间盒完全自治——scan 勘察 → propose 规划+自动提交 → drain 执行循环，到点收帆交航海报告（logs/sail/<ts>/report.md）。停止：.sail-stop / drift 降级 / --max-tasks / --max-cost-usd（宿主网关实测价达上限即收帆，只停不换引擎）；开 sail 即本航次自动提交授权（deps/人工草稿/核心·发布路径永不自动） |
| `schedule install\|uninstall\|status [--mode nightly\|watch\|sail] [--hour 0-23] [--minute 0-59] [--interval 30] [--tests] [--auto N] [--minutes N\|--duration 2h] [--dry-run]` | 定时调度注册（launchd/crontab/schtasks 经 wrapper 绝对路径启动） |
| `propose [--max N] [--backend mock]` | autopilot 需求综合：goals.md + 巡检提案 → planner 高质量提案落 drafts/（白名单卡自动提交） |
| `drafts list / drafts show <id\|path>` | 待审提案箱：list 列清单（id/类型/来源/目标），show 看 5-8 行计划摘要——审阅面不看 YAML |
| `drafts reject <id> --reason <原因码> [--note "说明"]` | 否决提案：归档到 drafts/superseded/ 并写人类干预台账（原因码见 metrics.md 5.7） |
| `drafts gc [--apply]` | 提案生命周期清退（--dry-run 只列清单；--apply 迁移文件，永不删除）：与 merged 卡 files_hint 重叠的提案迁 drafts/superseded/，超 draftsGc.maxAgeDays（缺省 14 天）且队列零痕迹的机器提案自动清退，超 draftsGc.archiveDays（缺省 30 天）迁 drafts/archived/ |

## 信号与规划（spec / research / 巡检）

| 命令 | 作用 |
|---|---|
| `scan [--todo] [--audit] [--tests] [--issues] [--ki] [--ci] [--dry-run] [--run]` | 巡检出提案落 drafts/（人工批量 submit 或 autopilot 白名单自动提交；--run 对 high 提案立即提交并闭环） |
| `intent "<一句话描述>" [--from-file <需求文档>] [--answers "<澄清回答>"] [--draft] [--backend mock]` | 唯一人工写入口：Planner 把意图编译成任务卡；纯问答直接回答不建卡；feature 自动转入规格流程（--draft 只留草稿）；歧义先反问（--answers 续跑）；产出打印 5-8 行计划摘要；--from-file 长需求文档上限 8000 字符 |
| `spec "<一句话描述特性>" [--from-brief <brief-id\|topic-id[,id2…]>] [--backend mock]` | 规格驱动：Planner 出 requirements/design/tasks 三件套，人工审阅后再拆卡；--from-brief 把调研结论注入设计（rollup unsafe 一票否决拒绝注入） |
| `spec build <id>` | 把已审阅规格的 tasks 拆成任务卡进 pending/（design 全文注入卡背景；幂等） |
| `spec list / spec show <id> / spec status <id>` | 浏览规格目录 / 单规格任务概要 / 规格全局进度锚（progress.json） |
| `spec review <id> [--backend <名>] [--model m]` | 三件套 agent 分层审查（L0 确定性 + L2 六维评分 + findings 定位对账；六维=spec-review.mjs `SPEC_DIM_WEIGHTS`：completeness/unambiguity/consistency/testability/feasibility/integration）——**advisory**，拆卡仍人审（可 opt-in 委托超时自动拆卡）；规约 `.dockmaster/conventions/spec-review.md` |
| `research "<调研问题>" [--min-citations N] [--model m] [--backend mock]` | 上游调研：researcher 只读+联网会话产出带引用 brief——feature 提案与 spec --from-brief 消费；无引用即拒收 |
| `research --selftest` | 实测当前后端 WebFetch/WebSearch 可用性（烧少量 token） |
| `research multi "<主题>" --dim "<维度1>" --dim "<维度2>" …` | 多维调研（维度 ≥2，上限 research.maxDims 缺省 4）：单维失败隔离不炸批次；落 research/topics/<topic-id>.json（rollup 最差档聚合） |
| `research verify <brief-id\|topic-id> [--backend …] [--model m]` | L2 可信度复核：readonly 会话判内部一致性；判出矛盾自动跑联网仲裁轮（upheld 翻案解除否决） |
| `research stats` | L3 可信度台账：按调研船模型聚合核实率与判级分布 |
| `research snapshot <brief-id> [--mirror] [--max N]` | 对既有 brief 补跑引用快照（幂等，零 LLM token）；--mirror 经 r.jina.ai 镜像读取（默认关） |

## 质量与观测（对账 / 降级 / 发版 / 审查闸）

| 命令 | 作用 |
|---|---|
| `drift [--clear]` | 质量漂移报告：自动合并回溯失败率超 20% 自动降级全人工（--clear 人工恢复） |
| `reconcile [task-id] [--fix-states]` | 用量对账（自报 token vs 宿主网关实测）+ 燃油账（需 gatewayAdmin）+ 卡状态对账（--fix-states 把「已合并未落位」的卡落位） |
| `release-propose [X.Y.Z]` | 发版提案：盘点提交 + semver 定档 + CHANGELOG 草稿（只读仓库；确认后说「发布 vX.Y.Z」） |
| `push-review [--range A..B] [--model m] [--backend mock]` | push 前整体审查（红线口径 = workflow.json reviewNotes；diff >400KB 拒绝建议分段）——verdict=fail 退出码非 0；pass 且 24h 内且 HEAD 未变时 hook 闸自动放行 `git push`（受保护分支 `main` / `develop`） |
| `notify-digest --flush [--sleep N]` | digest 聚合通报冲刷：睡满 notify.digest.quietWindowSec 后把待发事件合并成一条扁平事件流通报发出 |

## 船队绩效（metrics，只读分析面）

`metrics.mjs` 不属于 orchestrator 闭环，但消费同一本 `events.jsonl`；设计见 `reference/metrics.md`。

| 命令 | 作用 |
|---|---|
| `node .dockmaster/scripts/metrics.mjs ingest [--rebuild]` | 事件 → 事实层（幂等、内容哈希）；`--rebuild` 清空重算 |
| `node .dockmaster/scripts/metrics.mjs report [--window 30d]` | 船队周报/月报：漏斗、角色记分卡、治理/人类干预、成本、可靠性、SLO、制度台账；落盘 `.dockmaster/state/metrics/reports/` |
| `metrics funnel` / `metrics slo` | 只打漏斗 / 只打 SLO |
| `metrics governance [--window 30d]` | 只打治理面：人类干预台账、触达率、否决率、信任格扩权/回缩建议 |
| `metrics doctor` | 配置/schema/事实质量/数据源自检；缺数据 warn，配置坏 error |
| `metrics verify --latest` | 用当前事实重算 report_id，判断报告是否过期 |
| `metrics explain <task-id>` | 单任务时间线、成本、审查/模型、轮次 |
| `metrics experiment create/assign/report` | 受控实验：确定性分组 + 主指标/护栏 + 样本不足标记 |
| `metrics audit sample/record/stats` | 自动合并抽样、人工标注、逃逸率（Wilson 区间） |
| `metrics rules list/audit` | 制度台账：命中 / 零命中 / 未接线，季度审计用 |

## 宿主 hook 注册（与编排器无关，队外工具）

`init.mjs` 与 `host-sync.mjs` 不属于 orchestrator 命令，但移植项目时是第一步，一并列这里。

| 命令 | 作用 |
|---|---|
| `node .dockmaster/scripts/init.mjs [init] [--defaults\|--force\|--dry-run]` | 一键初始化（幂等）：探测画像 → `workflow.json` 缺则生成、已存在则只补缺失的可移植键；注册**项目级**宿主 hook；补 `AGENTS.md`/`.gitignore`/`engine.lock.json`（`--force` 重建 workflow 前会写 `*.bak`） |
| `node .dockmaster/scripts/init.mjs migrate [--dry-run]` | 只做配置增量迁移：补 `layout/onboardingDocs/productPaths/securityScan/ci/knownIssuesDoc/engineGuard`，不覆盖任何既有值 |
| `node .dockmaster/scripts/init.mjs profile [--json]` | 只探测不写盘：命中的技术栈画像 + 建议配置 |
| `node .dockmaster/scripts/init.mjs doctor [--json]` | 自检：配置/未知键、layout、baseBranch、host 漂移、portability-lint、引擎锁、.gitignore、AGENTS.md；error 退出 1 |
| `node .dockmaster/scripts/init.mjs upgrade --from <引擎源> [--dry-run]` | 用引擎源的引擎面覆盖本仓引擎面；项目面（`workflow.json`、项目手册/门禁/评测集）永不删除 |
| `node .dockmaster/scripts/init.mjs --hooks-only` | 只补项目级宿主 hook 注册，连 `AGENTS.md` 也不碰 |
| `node .dockmaster/scripts/portability-lint.mjs [--update-baseline]` | 引擎代码项目字面量棘轮：新增违规即 exit 1；修复后下调基线 |
| `node .dockmaster/scripts/run-tests.mjs` | 引擎自测（node:test，零第三方依赖） |
| `node .dockmaster/scripts/host-sync.mjs [--host all\|auto\|claude,zcode,dsh]` | 按 `.dockmaster/hosts/*.json` 同步宿主配置（JSON 宿主合并式；DSH 插件型只校验目录） |
| `node .dockmaster/scripts/host-sync.mjs --check` | 只校验不落盘，漂移即 exit 1（已接入 `test-gate.mjs`） |
| `node .dockmaster/scripts/host-sync.mjs --print` | 打印合并后的期望内容，用于 review |
| `node .dockmaster/scripts/host-sync.mjs --install-machine` | 可选·用户级兜底：拷 `claude-dispatch.mjs` 到 `~/.dockmaster/hooks/` 并合并进 `~/.claude/settings.json`（项目级注册仍是主路径） |
