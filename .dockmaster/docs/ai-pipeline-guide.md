# AI 自治流水线使用指南（贡献者篇）

> 面向**贡献者**的端到端指南：从「给一句话意图」到「发版提案」，自治流水线（orchestrator）的全部用法。
> 设计原理见 [design-orchestrator.md](design-orchestrator.md)；状态机与排障深读见 [orchestrator-usage.md](orchestrator-usage.md)；与既有文档的分工见文末 [§11](#11-与既有文档的分工)。
> 全部子命令与 flag 的权威清单：`.dockmaster/reference/orch-commands.md`（按场景分组），或**不带参数运行 `node .dockmaster/scripts/orchestrator.mjs`** 即打印用法；本文示例与其保持一致。

## 1. 一句话模型与适用判定

**任务卡进、合并出**：写一张任务卡（或一句话让 Planner 代写）→ orchestrator 起 worker（headless agent 会话）在独立 worktree 里改代码 → 自动跑测试 / build / 红线门禁 → 失败自动喂回修 → LLM 独立审查 → 按任务卡声明的 gate 级别**自动合并或等你点头**。

- **适合交给流水线**：目标明确、验收标准可机器检查、改动范围清晰——bug 修复、小功能、文档同步、测试补充、巡检卡处理。
- **不适合**：探索性 / 架构级改动（验收标准写不出来）、需要频繁人工决策的任务、要动发布流水线的工作。
- **混合节奏**：大任务自己走 [feature-branch 工作流](../workflows/feature-branch.md)，顺手把可独立验收的小活写成任务卡丢进队列 `drain` 消化。同一 task-id 不要两种方式混用（worktree 会撞）。

红线事实：worker 会话被 policy hook 硬拦截 `git push` / `git tag`（白名单外）、`npm publish`（本仓不依赖 npm 包，规则保留兜底），以及 `workflow.json` 声明的 `protectedPorts` 的任何触碰（本仓未配置 = 端口红线不启用）——任务卡里写了也没用；发布永远人工（见 §7）。

## 2. 快速上手：5 分钟最小闭环

```bash
# 1. 一句话给意图：Planner（只读会话）自动探索仓库、编译任务卡进队列（gate 固定 L3）
node .dockmaster/scripts/orchestrator.mjs intent "修复导出模块在新格式下的边界情况"

# 2. 清空队列：逐张跑闭环，直到 pending 跑完或全部停在人工闸门
node .dockmaster/scripts/orchestrator.mjs drain

# 3. 看结果：队列全貌 / 单任务事件时间线
node .dockmaster/scripts/orchestrator.mjs status
node .dockmaster/scripts/orchestrator.mjs status <task-id>

# 4. 审查通过的任务停在 awaiting-human，人工放行合并
node .dockmaster/scripts/orchestrator.mjs approve <task-id>
```

复杂任务想先看草稿再入队：`intent "<描述>" --draft`（只出草稿、不进队列）。想空跑闭环不烧钱：`run <task-id> --backend mock`（假 worker，秒级完成，只验证流程本身）。

意图有探索无法消解的关键歧义时，Planner 不硬编卡——先输出澄清问题（最多 3 条），按提示补答后续跑：`intent "<原意图>" --answers "答1；答2"`。长需求文档用 `--from-file 需求.md` 引入（上限 8000 字符，超限显式告警）。纯问答意图（只要解释/查询）直接回答、不建卡。Planner 判定为 `feature` 时不会直接进队列——默认**自动转入规格流程**（`research → spec → 人工审设计 → spec build`），草稿保留在 `drafts/`；只想先看草稿加 `--draft`。每次产出都会打印 5-8 行计划摘要（目标/范围/验收/风险），不需要读 YAML。

## 3. spec 三件套：先设计后施工

`intent` 适合小改动（一句话直达任务卡）；需要「先设计后施工」的特性走 `spec`——Planner 只读会话产出 requirements（用户故事 + EARS 验收标准）/ design（现状、方案、取舍、风险）/ tasks（可独立合并的任务段）三件套，落 `.dockmaster/state/specs/<id>/`（人工审阅工作区，不入 git），**审阅设计后才拆卡**：

```bash
# 1. 意图 → 三件套（不进队列）
node .dockmaster/scripts/orchestrator.mjs spec "支持配置导出为 JSON 文件"

# 2. 人工审阅 / 直接手改 specs/<id>/ 下的三个 md（这就是你的设计稿）

# 3. 确认设计后拆卡进队列（幂等：同 id 已拆过会跳过；design 全文注入每张卡的背景段）
node .dockmaster/scripts/orchestrator.mjs spec build <spec-id>

# 浏览规格目录 / 单规格任务概要
node .dockmaster/scripts/orchestrator.mjs spec list
node .dockmaster/scripts/orchestrator.mjs spec show <spec-id>

# 4. 之后就是常规闭环：drain 逐张跑（按任务序先后调度），合并逐张等人工 approve
node .dockmaster/scripts/orchestrator.mjs drain
```

要点：

- **人工闸门在「审设计」这一步**：Planner 只产文档不动代码——设计与施工分离、审点前置。
- tasks 里每个任务的「文件」行直接成为任务卡的 `files_hint`，**写得越准、并行分区越好**；缺失时兜底为 `**`（独占分区）并告警提示收窄。
- 拆出的卡 `created_at` 按任务序递增：drain 同优先级先到先跑，「依赖： 任务 N」天然先跑被依赖方，不引入显式依赖图。
- 拆出的卡 gate=L3、`created_by: planner`：开发→测试→审查照走闭环，合并仍人工。

## 4. 任务卡与队列：生成物审批、gate 选择、看进度

任务卡是 **Planner 的编译产物（内部 IR），不是人写格式**。人的主路径是：说意图（`intent`）→ 答澄清（如有）→ 看 5-8 行计划摘要 → 提交/审批；`scan`/`propose` 的提案用 `drafts list` 看清单、`drafts show <id>` 看摘要、`submit <id>` 提交。下面的 frontmatter 仅作**生成物对照 / 专家覆盖**参考（正常不需要手写；完整 schema 设计见 [design-orchestrator.md §6.1](design-orchestrator.md)）：

```markdown
---
id: fix-export-fields            # 小写短横线，= feature 分支名
type: bugfix                      # bugfix | feature | docs | deps | refactor
priority: normal                  # high 先跑
files_hint:                       # 预期改动范围（glob）——写准！影响纯度检查/审查/并行分区
  - app/**
workflows:
  - feature-branch
gate: L3
budget:                           # 可整体省略（回落默认 50轮/500k tok/60分钟）
  max_wall_minutes: 40
---

# 目标
一句话说清改什么、为什么。

# 验收标准            ← 可机器检查！orchestrator 亲自跑门禁，worker 拿它当靶子
- `node .dockmaster/project/gate/test-gate.mjs` 全绿（含 host 自检）
- 新增转换场景给出用户验证判据（输入样例 + 预期输出）
```

**gate 怎么选**（自动合并 = 审查通过 + 实际改动分级不超声明上限 + 无降级/无越界，缺一不可）：

| 声明 | 行为 |
|---|---|
| `L3`（缺省） | 永远人工 approve，最保守；不确定就用它 |
| `L1` | 实际改动为纯文档/测试或普通 `src/` 时可自动合并 |
| `L0` | 实际改动必须是纯文档/测试（`.md`、`docs/`、`test/` 等）才自动合并。**指令面与守卫自身恒为 L2**（声明 L0/L1 也会被拦下回人工）：`AGENTS.md` / `CLAUDE.md`、`.dockmaster/` 下的 `workflows/`、`conventions/`、`project/memory/`（全文注入 agent prompt）、`scripts/`、`hooks/`、`tests/`、`hosts/`、`project/gate/`（改弱它们等于改弱门禁）以及 `engine.lock.json`、`engine-manifest.json`、`workflow.schema.json` |
| 核心路径 | 实际改动触及 `workflow.json` corePaths（本仓：`engine-manifest.json`、`workflow.schema.json`、`hosts/`、`hooks/`、`policy.mjs`——边界声明、宿主注册与红线本体）一律按 L2 永人工——声明 L0/L1 也会被分级拦下回人工。条目可为文件或目录，目录条目罩住其下全部文件。未识别路径保守归高等级（偏人工） |

```bash
node .dockmaster/scripts/orchestrator.mjs submit my-task.md     # 校验 schema 并进 pending/
node .dockmaster/scripts/orchestrator.mjs run <task-id>         # 跑单个（先 --backend mock 可空跑流程）
node .dockmaster/scripts/orchestrator.mjs run --next            # 自动取最高优先级 pending（high > normal > low）
node .dockmaster/scripts/orchestrator.mjs status                # 队列全貌；加 <task-id> 看事件时间线
node .dockmaster/scripts/orchestrator.mjs logs <task-id>        # 单任务完整事件链
```

真实 worker 的用量可以用 `reconcile` 对账（自报账 vs 宿主网关实测账）：

```bash
node .dockmaster/scripts/orchestrator.mjs reconcile             # 全部已合并任务：自报 token vs 网关实测，分歧降序
node .dockmaster/scripts/orchestrator.mjs reconcile <task-id>   # 单任务
```

自报账来自任务事件（worker 回填），实测账来自网关转发日志的 usage 旁路解析——worker 流量过网关才有实测账；网关零流量会标 ⚠（说明 worker 直连了上游）。纯只读报告。

## 5. drain 闭环：批量推进与并行分区

```bash
node .dockmaster/scripts/orchestrator.mjs drain                 # 循环清空 pending（单任务熔断转 blocked/ 不阻塞后续）
node .dockmaster/scripts/orchestrator.mjs drain --max 5         # 限制最多推进 5 个任务
node .dockmaster/scripts/orchestrator.mjs drain --workers 3     # 最多 3 个任务同时跑
```

- **`--workers` 分区互斥**：按改动面分区——`files_hint` 的完整固定前缀按段比较（`docs/**` 与 `test/**`、`src/ui/**` 与 `src/core/**` 可并行；`src/ui` 与 `src/ui/panel.ts` 相交），在途任务 worktree 的**实际改动**也算；裸 `**`、未声明 hint 或卡面 `exclusive: true` = 独占。想让任务可并行，让 Planner 在生成卡时把 `files_hint` 收窄到独立目录（专家覆盖时同理）。并发下自动合并卡由合并列车在静默点批量整合（一批一次门禁），机制见 [orch-loop.md](../workflows/orch-loop.md)『互斥与并行』。
- **调度器互斥锁**：drain / nightly / 巡检自动闭环共用同一把锁（`.dockmaster/state/.scheduler-lock.json`）——他人持锁且存活时后来者打印提示直接退出（定时巡检撞上手动 drain 不会双跑同一张卡）；持锁进程已死 = 陈锁，自动接管。手动 `run <task-id>` 单卡不抢锁。
- drain 连续两轮选中同一任务会自动停止——那说明 run 子进程无法处理该任务（执行环境损坏），防止空转。

自动合并的质量由 drift 报告兜底：

```bash
node .dockmaster/scripts/orchestrator.mjs drift                 # 自动合并回溯健康度：失败率超 20% 自动降级全人工
node .dockmaster/scripts/orchestrator.mjs drift --clear         # 人工确认根因消除后恢复自动合并
```

降级期间 L0/L1 自动合并全部回人工闸门（事件 reason=drift_degraded）；降级只影响合并闸门，不影响并行调度。

## 6. approve 闸门：人工三选一与善后

审查通过后任务停在 `awaiting-human/`，人工三选一：

```bash
node .dockmaster/scripts/orchestrator.mjs approve <task-id>               # 批准合并（内部调 feature-branch finish，含最终 testCmd 验证）
node .dockmaster/scripts/orchestrator.mjs reject <task-id> --reason "…"   # 驳回 → failed/（worktree 保留现场）
node .dockmaster/scripts/orchestrator.mjs retry <task-id> --note "…"      # 打回重跑 → 附补充指令重新闭环
```

`run` 在交互终端会在闸门处直接问（a 批准 / v 看 diff / r 驳回 / b 打回 / q 搁置）；脚本 / CI 非交互时打印提示后退出——用上面的命令异步处理。

`blocked/`（预算熔断、worker 崩溃）的善后：

```bash
node .dockmaster/scripts/orchestrator.mjs resume <task-id>     # 带现场（事件时间线 + NOTES.md）续做
node .dockmaster/scripts/orchestrator.mjs abandon <task-id>    # 放弃 → failed/（worktree 按 worktree-rescue 手册人工清）
```

熔断触发条件与状态机全景（每个状态下一步是什么）见 [orchestrator-usage.md](orchestrator-usage.md)。

## 7. release-propose：发版提案

把发版第一步「盘点 + 定档 + 草稿」自动化（纯只读：不写 CHANGELOG、不提交、不打 tag）：

```bash
node .dockmaster/scripts/orchestrator.mjs release-propose          # 自动定档出提案
node .dockmaster/scripts/orchestrator.mjs release-propose 1.4.0    # 指定版本（校验 semver 与只增不减）
```

- 自动解析上个 tag 以来的内容提交（conventional 前缀），推 semver 档位（breaking 提交在 0.x 按惯例走 minor）；核对 CHANGELOG「未发布」段找疑似漏记。
- 提案文件落 `.dockmaster/state/release-proposals/`：建议版本与依据、盘点清单（无前缀提交标「待人工归类」）、CHANGELOG 版本段草稿、版本链接表行、下一步指引。
- **版本号是建议，决定权在人**（发布是不可逆公开动作）：确认后对 agent 说「发布 vX.Y.Z」，走 项目的发布 runbook「代理发布」执行序。无 feat/fix（纯文档/杂务）会提示人工裁决是否值得发版。

## 8. nightly 巡检：一次完整巡检编排

`nightly` = scan 落卡 + drift 报告 + 队列摘要的一次完整编排。`scan` 只做巡检生成任务卡：TODO/FIXME 为默认信号源（本仓 `layout.codeRoots` = `.dockmaster/scripts/`、`.dockmaster/hooks/`）；依赖审计默认 npm audit，但本仓 `package.json` 仅作脚本入口、无第三方依赖，扫描时自动跳过（`securityScan` 未配置）；测试失败源在 nightly 中**默认运行**（本仓门禁脚本秒级，`--no-tests` 关闭）；issues/CI 信号需 GitHub 远端与 gh，本地自举仓无远端时在扫描时显式告警跳过。

```bash
node .dockmaster/scripts/orchestrator.mjs scan                 # 巡检生成任务卡（不 run，是否执行由人决定；测试源仍显式开启）
node .dockmaster/scripts/orchestrator.mjs scan --dry-run       # 先看会生成什么，不落卡
node .dockmaster/scripts/orchestrator.mjs scan --tests         # 巡检含测试套件
node .dockmaster/scripts/orchestrator.mjs nightly              # 完整编排：默认含测试源 + 落卡 + drift 报告 + 队列摘要（零烧钱）
node .dockmaster/scripts/orchestrator.mjs nightly --no-tests   # 编排不含测试源（省时间）
```

- 巡检卡 `created_by: scanner`、gate=L3；卡 id 按内容哈希——信号不变重复扫描自动去重；扫描内容经消毒，无法携带指令结构进 worker。
- **`--auto N` = 夜间自动优化档**：对本次生成的 high 卡发起闭环，再 `drain --max N` 推进队列——worker 烧钱仅在此档，合并闸门不变（L3 兜底，仍等人工 approve）：

```bash
node .dockmaster/scripts/orchestrator.mjs nightly --auto 3
```

- 跑完必发通知（含异常中断）：webhook 通道按变量名分两个（前缀来自 workflow.json 的 `envPrefix`，缺省 `AGENTS`；飞书/企业微信/Slack 的 incoming webhook 皆可接，报文按 URL 域名自动适配；本地系统通知通道为 macOS darwin-only，Windows 以 webhook 为准）：
  - **`AGENTS_NIGHTLY_WEBHOOK=<url>`**：nightly 巡检摘要、sail 收帆摘要等日报类通知。
  - **`AGENTS_ORCH_WEBHOOK=<url>`**：drain 收官、风暴滞留、卡片落位（awaiting-human/blocked/failed）等单卡/调度即时提醒；未配置时静默跳过。
  - **飞书自定义机器人安全设置须选「自定义关键词」**，不要选「签名校验」——notify.mjs 不做签名校验，选签名校验会全部投递失败。
  - webhook 地址含密钥，建议不写明文进 shell 配置文件：Windows 可用用户级环境变量或凭据管理器（`cmdkey`）存放、启动时取用；macOS 走钥匙串（`security add-generic-password`，darwin-only 通道）。
  摘要始终落 `.dockmaster/state/logs/nightly.log`（超 5MB 自动轮转）。

## 9. schedule 定时：把 nightly 注册成每日任务

「夜里自动巡检（可选自动优化）、早上人工放行」的完整形态。orchestrator 本身不驻留，`schedule` 把 nightly 注册进系统定时器（macOS launchd / Linux crontab / Windows schtasks）：

```bash
# 注册每日 02:30 定时；--auto 3 = 夜里对 high 卡发起闭环并 drain 3 个（烧钱仅此档，合并仍人工）
node .dockmaster/scripts/orchestrator.mjs schedule install --hour 2 --minute 30 --auto 3

# 只看会做什么，不动系统调度（写 wrapper + 打印注册计划）
node .dockmaster/scripts/orchestrator.mjs schedule install --dry-run

node .dockmaster/scripts/orchestrator.mjs schedule status      # 查注册状态与 wrapper
node .dockmaster/scripts/orchestrator.mjs schedule uninstall   # 卸载
```

- 默认档（不带 `--auto`）零烧钱：只生成任务卡与报告，等人工 drain。
- **wrapper 固化绝对路径**：定时器经 `.dockmaster/state/nightly-runner.sh|cmd` 以绝对路径启动，运行时不做环境发现——**仓库挪位置 / node 换路径后需重跑 `schedule install`**。launchd / crontab / schtasks 的平台细节以 [.dockmaster/workflows/orch-autonomy.md](../workflows/orch-autonomy.md)「夜航巡港与定时」为准，此处不转写。

## 10. 宿主 hook 注册：`.claude/` 不在拷贝清单里

编排体系的拦截能力靠宿主 hook（Claude Code 的 PreToolUse、ZCode 的同类注册），而宿主只认项目根的固定路径（`.claude/settings.json` / `.zcode/config.json`）。**拷 `.dockmaster/` 不会带来它们**，历史上靠手写维护 `.claude/settings.json`，于是「忘拷 `.claude`」= 分支守卫静默失效。

现在的口径：**`.dockmaster/hosts/*.json` 是注册真源，宿主文件是可再生产物。**

拷完 `.dockmaster/` 直接跑一条命令即可（**幂等**：`workflow.json` 已存在则原样保留，只补 hook 与缺失的 `AGENTS.md`）：

```bash
node .dockmaster/scripts/init.mjs          # 默认：项目级 .claude/settings.json + AGENTS.md 骨架
node .dockmaster/scripts/init.mjs --hooks-only   # 只要 hook，AGENTS.md 也不碰
node .dockmaster/scripts/host-sync.mjs --check   # 校验漂移（已接入机器门禁，漂移即红）
```

- **项目级、非全局**：写的是 `<仓库>/.claude/settings.json`，跟随仓库提交，团队成员 clone 后开箱生效；不动 `~/.claude/`。
- **合并式**：目标文件已存在时只补缺失条目——`env` / `model` / `permissions` / 其他 hook / 同一 matcher 下你自己的命令全部原样保留（按 matcher 找条目、按 type+command 去重，重复执行无副作用）。**回收引擎遗留**：命令指向引擎命名空间下的 hook 脚本（`.dockmaster/hooks/`）却不在本轮期望集合里的条目会被移除——引擎 hook 改名或搬家后不会留下每次工具调用都必败的旧命令；宿主自己的 hook 不受影响。「悬空的引擎形态 hook」（命令是 `node <相对路径>/hooks/<名字>.mjs` 而脚本已不在盘上）默认不动，要清用 `host-sync.mjs --prune`。
- **拒绝覆盖**：目标文件不是合法 JSON、或 `hooks.PreToolUse` 不是数组时直接报错退出，绝不清空用户配置。
- 改注册的姿势：改 `.dockmaster/hosts/claude.json` → `node .dockmaster/scripts/host-sync.mjs` → 提交两者。只手改 `.claude/settings.json` 会让 `--check` 判红。
- 可选的用户级兜底（`host-sync.mjs --install-machine`）：本机装一次后，连 `.claude/` 都没拷的项目也受保护。它写 `~/.claude/settings.json`，**不是必需项**，不装不影响项目级守卫。
- DSH 是插件型宿主（`hosts/dsh.json`，`type: plugin-bundle`）：`host-sync` 只校验 `.dockmaster/hosts/dsh/branch-guard` 目录，安装动作由 DSH 插件管理器完成。

### 初始化、自检与升级

```bash
node .dockmaster/scripts/init.mjs init [--defaults] [--dry-run]  # 探测画像 + 补缺失键 + 注册宿主 + 锁
node .dockmaster/scripts/init.mjs migrate [--dry-run]            # 只补缺失的可移植键
node .dockmaster/scripts/init.mjs profile [--json]               # 只看命中的技术栈画像
node .dockmaster/scripts/init.mjs doctor [--json]                # 配置/host/门禁/锁自检（error 退 1）
node .dockmaster/scripts/init.mjs upgrade --from <引擎源>         # 引擎面替换，项目面不动
node .dockmaster/scripts/run-tests.mjs                                  # 引擎自测（node:test，零依赖）
```

已存在的 `workflow.json` 默认**原样保留**，只补缺失键；红线值只能手工改或 `--force` 重建
（先写 `.bak`）。完整可移植语义见 [portability.md](portability.md)。

## 10.5 船队绩效（metrics，只读分析面）

跑过一段时间后，不要只看单卡 `status`，要看船队账本：

```bash
node .dockmaster/scripts/metrics.mjs ingest                    # 事件 → 事实层（幂等）
node .dockmaster/scripts/metrics.mjs report --window 30d       # 漏斗/角色/成本/SLO/制度台账
node .dockmaster/scripts/metrics.mjs doctor                    # 配置与数据质量自检
node .dockmaster/scripts/metrics.mjs verify --latest           # 报告是否还能从事实复算
```

- **漏斗**回答“哪一段在漏水”（派发/完成/门禁/审查/放行/合并/稳定）。
- **角色记分卡**回答“worker/reviewer/planner/orchestrator 各自靠不靠得住”。
- **SLO** 回答“现在该不该继续放权”；`unknown` 是合法状态，不拿 0 冒充。
- **制度台账**回答“哪条规则在起作用、哪条只是烧 token”；纯 prompt 规则先补 `rule_id` 再统计。
- 设计、口径、实验/审计用法见 [reference/metrics.md](../reference/metrics.md)。

## 11. 与既有文档的分工

同一用法只有一处权威描述，文档矩阵如下：

| 文档 | 层 | 定位 | 什么时候读 |
|---|---|---|---|
| 本文（`.dockmaster/docs/ai-pipeline-guide.md`） | explanation+how-to | 贡献者端到端指南：从给意图到发版提案的全流程；任务卡写法与 gate 选择的权威出处 | 第一次上手、想知道「整条流水线能做什么」 |
| [orchestrator-usage.md](orchestrator-usage.md) | how-to | 使用者手册：状态机、闸门善后、排障 | 命令行为不符预期、任务卡在奇怪的状态 |
| [.dockmaster/workflows/orchestrator.md](../workflows/orchestrator.md) | 入口 | 操作手册入口：一张图 + 速查 + 文档路由 | 给 agent 下指令、找「该读哪份」 |
| [.dockmaster/workflows/orch-*.md](../workflows/orch-loop.md) | how-to | 场景 runbook：loop（核心闭环）/ autonomy（自主模式）/ supply（选船与供给）/ observe（观测对账）/ ecosystem（spec·发版·移植） | 跑对应场景时 |
| `.dockmaster/reference/orch-commands.md` / `orch-config.md` / `orch-events.md` | reference | 命令面 / workflow.json 配置键 / 事件字典与通报契约（查表，不叙述） | 查命令 flag、配置键缺省、事件语义 |
| [.dockmaster/reference/metrics.md](../reference/metrics.md) | reference | 船队绩效办公室：事实 schema、漏斗/指标口径、SLO、实验、审计、制度台账 | 写报表、做实验、审计自动合并、移植指标层 |
| [design-orchestrator.md](design-orchestrator.md) | explanation | 设计原理：架构、子系统与红线的设计依据 | 想改 orchestrator 本身 |

- 会话中的 agent 入口是 `/dockmaster` 技能（体系名 **Dockmaster（坞长）**，原 `/orchestrate`；[SKILL.md](../skills/dockmaster/SKILL.md)），按意图路由到本文描述的各条路径。
- 技能面的分层、frontmatter 契约与新增技能流程见 §12；目录归属见 [repo-layout.md §1.1](repo-layout.md)。
- 排障速查表见 [orchestrator-usage.md §7](orchestrator-usage.md)；中断任务的 worktree 清理见 [worktree-rescue.md](../workflows/worktree-rescue.md)。

## 12. 技能面（skills/，渐进披露）

技能是**按需加载的流程**，不是常驻提示词。宿主只把 `name + description` 放进会话目录（DSH 截断到
500 字符），命中后才加载正文，`references/` 里的细节只在真要动手那一步读——这正是它比把长流程塞进
`AGENTS.md` 省 context 的原因（后者每轮都付全价）。

| 层 | 文件 | 预算 | 读者 |
|---|---|---|---|
| L0 目录 | `SKILL.md` frontmatter | `description` ≤500 字符 | 路由：模型只凭它决定要不要加载 |
| L1 正文 | `SKILL.md` | ≤160 行 / ≤8KB | 命中后的操作骨架 |
| L2 细节 | `references/*.md` | 每篇一个判断点 | 执行到该判断点时读 |
| L3 素材 | `templates/` `assets/` | 零散文 | 成文时取骨架 |

**加一个新技能（三步）**

1. 建 `.dockmaster/skills/<name>/SKILL.md`，`name` 与目录名一致，`description` 写「做什么 + 何时用」，
   用 `>-` 折叠块或引号包裹（**裸标量里出现 `: ` 会让宿主静默丢弃整条技能**）。
2. 在 `engine-manifest.json` 的 `project.docs` 补 `.dockmaster/skills/<name>/`（引擎自带技能才进
   `engine.docs`，并需 `init refresh-lock`）。
3. 跑 `node .dockmaster/scripts/skill-doctor.mjs`（门禁第 7 步也会跑）。

**搬迁已有技能**：正文超预算就按「骨架留 SKILL.md、判断细节进 `references/`、模板进 `templates/`」
拆；客户材料类样例不要入库（脱敏成骨架再放 `templates/`）。
