# Orchestrator 使用指南（Dockmaster，坞长）

> **Dockmaster** 是本仓库的 `.dockmaster/` 自治编排体系的名字，命令行名仍是 `orchestrator.mjs`（命名缘由见 `.dockmaster/workflows/orchestrator.md` 开头）。
> 面向使用者（人或 agent）的实操手册：状态机、闸门善后、排障。架构与设计决策见 `.dockmaster/docs/design-orchestrator.md`；命令权威清单见 `.dockmaster/reference/orch-commands.md`；
> 场景 runbook 按「何时读」拆分在 `.dockmaster/workflows/orch-*.md`。本文回答三件事：怎么用、和 feature-branch 是什么关系、agent 会不会自动触发。
> spec 三件套 / nightly 巡检编排 / schedule 定时 / release-propose 发版提案的完整用法见 [AI 自治流水线使用指南](ai-pipeline-guide.md)。

## 1. 一句话模型

**任务卡进、合并出**：写一张任务卡 → orchestrator 起 worker（headless Claude Code）在独立 worktree 里改代码 → 自动跑测试/build/红线门禁 → 失败自动喂回修 → LLM 独立审查 → 达标后按任务卡声明的级别**自动合并或等你点头**。

## 2. 与 feature-branch 工作流的关系：**包含关系，不是并列**

orchestrator **完全复用** feature-branch 工作流，是它的自动化外壳：

| 机制 | 归属 | 说明 |
|---|---|---|
| worktree 创建/清理、分支命名 | feature-branch.mjs | orchestrator 的 `run` 内部调 `feature-branch start`，`approve` 内部调 `feature-branch finish` |
| NOTES.md 交接 | feature-branch 约定 | worker 崩溃恢复时读取它续做；finish 时自动清除 |
| 基准分支直改拦截 | guard-base hook | 对 orchestrator 的 worker 同样生效（编辑被限制在 worktree 内；本仓拦 `develop` / `main` 两个受保护分支直改代码文件，`main` 只接受发布合入，escape hatch `AGENTS_ALLOW_BASE_EDIT=1`） |
| 合并方式 | feature-branch finish | 自动合并与人工 approve 走**同一条** `--no-ff` 合并路径；基准未前进时复用门禁结论免验证落钩，否则重跑 testCmd |

因此：**两者不会打架，也不需要二选一**。你自己开发任务时照常 `feature-branch start → 改 → finish`；把任务交给自治闭环时用 orchestrator。唯一要避免的是**同一个 task-id 混用**两种方式（worktree 会撞）。

## 3. agent 会自动触发吗？——**不会，全部由人显式启动**

orchestrator 没有常驻进程、没有后台 daemon、没有任何自动触入口：

- `run` / `drain` / `scan` 都是你（或你让 agent）在终端里**显式执行**的命令；
- nightly 巡检 = 你自己用 cron / 计划任务定时调 `scan` 命令，orchestrator 本身不装定时器；
- `scan` 只生成任务卡进 `pending/`，**绝不自动 run**——是否执行由人决定；
- 自动合并只发生在"任务已在跑"的闭环内部（L0/L1 改动 + 审查 0 阻塞 + 无降级），不存在"自己冒出来一个任务并合并"的路径；
- 红线：`git push`/`tag`、`npm publish`（本仓不依赖 npm 包，此项为兜底）对 worker 永久拦截；端口红线按 `workflow.json` 的 `protectedPorts` 配置（本仓为空 = 不启用）。任务卡写了也没用。

## 4. 最小上手路径

### 4.1 给意图（一句话）——推荐路径

```bash
# Planner 自动探索仓库、编译任务卡（验收标准可机器检查化），gate 固定 L3（合并前人工审核）
node .dockmaster/scripts/orchestrator.mjs intent "修复导出模块的边界情况"
# 复杂任务先看草稿再提交（确认路径）
node .dockmaster/scripts/orchestrator.mjs intent "重构日志模块" --draft
# 意图歧义：Planner 先反问，按提示补答后续跑（不硬编猜的卡）
node .dockmaster/scripts/orchestrator.mjs intent "重构日志模块" --answers "只动日志层；保留旧接口"
# 长需求文档直接引入（上限 8000 字符）
node .dockmaster/scripts/orchestrator.mjs intent --from-file docs/需求.md
# 巡检出的 high 信号卡（漏洞/测试失败）自动发起闭环（合并仍人工）
node .dockmaster/scripts/orchestrator.mjs scan --tests --run
```

Planner 产出的卡 `created_by: planner`，独立审查会额外检查其验收标准是否空洞；不放心就用 `--draft`（产出 5-8 行计划摘要 + 草稿，审阅后 `submit <id>` 提交）。**手写任务卡仅作专家逃生口**（Planner 不可用或需要精确覆盖系统字段时），不是主路径。

### 4.2 提交草稿 / 专家导入

待审提案：`drafts list` 看清单、`drafts show <id>` 看摘要、`submit <id>` 提交（自动在 drafts/ 解析；也可 `submit <文件路径>` 专家导入）。任务卡 frontmatter 与 gate 选择表（生成物对照）见 [ai-pipeline-guide.md §4](ai-pipeline-guide.md)；字段级设计与默认预算（50 轮 / 500k 可计费 token / 60 分钟 / 调试 5 次 / 审查 3 次）见 [design-orchestrator.md](design-orchestrator.md) §6.1 与 §9。

### 4.3 跑闭环

```bash
node .dockmaster/scripts/orchestrator.mjs submit <task-id>     # 提交草稿（或 submit <file.md> 专家导入）
node .dockmaster/scripts/orchestrator.mjs run <task-id>        # 跑单个（先 --backend mock 可空跑流程）
node .dockmaster/scripts/orchestrator.mjs status               # 任意时刻看队列/事件时间线
node .dockmaster/scripts/orchestrator.mjs logs <task-id>       # 单任务完整事件链
```

真实 worker 的用量可以用 `reconcile` 对账（自报账 vs 宿主网关实测账；宿主未接网关时实测账为空）：

```bash
node .dockmaster/scripts/orchestrator.mjs reconcile [task-id]  # 自报 token vs 网关实测 + 燃油账（USD）
node .dockmaster/scripts/orchestrator.mjs stats --cost           # 运行度量 + 每任务实测成本
```

### 4.4 批量推进（队列自动化）

```bash
node .dockmaster/scripts/orchestrator.mjs run --next           # 跑优先级最高的 pending
node .dockmaster/scripts/orchestrator.mjs drain                # 循环清空队列（单任务熔断不阻塞后续）
node .dockmaster/scripts/orchestrator.mjs drain --workers 3    # 并发 3（按改动面分区互斥，可能重叠的任务自动排队；自动合并卡由合并列车批量整合）
```

### 4.5 巡检与维护

```bash
node .dockmaster/scripts/orchestrator.mjs scan                 # TODO（扫 .dockmaster/scripts/、.dockmaster/hooks/）/npm audit（本仓有 package.json（仅脚本入口，无第三方依赖）跳过）→ 生成任务卡（不 run）
node .dockmaster/scripts/orchestrator.mjs scan --dry-run       # 先看会生成什么
node .dockmaster/scripts/orchestrator.mjs drift                # 自动合并健康度（回溯失败率>20% 自动降级全人工）
node .dockmaster/scripts/orchestrator.mjs drift --clear        # 人工确认后恢复自动合并
```

> spec / nightly / schedule / release-propose 四条路径不在本手册展开，完整用法见 [ai-pipeline-guide.md](ai-pipeline-guide.md)。

### 4.6 人工闸门与善后

```bash
node .dockmaster/scripts/orchestrator.mjs approve <task-id>            # 批准合并（= feature-branch finish）
node .dockmaster/scripts/orchestrator.mjs reject <task-id> --reason "…"# 驳回（worktree 保留现场）
node .dockmaster/scripts/orchestrator.mjs retry <task-id> --note "…"   # 打回重跑（附补充指令）
node .dockmaster/scripts/orchestrator.mjs resume <task-id>             # 崩溃/熔断后续做（带现场）
node .dockmaster/scripts/orchestrator.mjs abandon <task-id>            # 放弃（worktree 按 Rescue 手册人工清）
```

`run` 在交互终端会在闸门处直接问（a 批准 / v 看 diff / r 驳回 / b 打回 / q 搁置）；脚本/CI 非交互时打印提示后退出，用上面的命令异步处理。

**零提交防假合并门**（2026-11-20 起）：`approve` 在合并前先核对 feature 分支相对基准的提交数——零提交（无可验收产出，多半是 worker 漏提交）时拒绝记 merged：任务转 `failed/`、事件留拒绝理由、基准分支不动，worktree 保留供人工核对补提交。人工 approve 与自动合并（autopilot / 双向批示）同享此门。

### 4.7 双向批示（飞书卡片远程审批，可选）

人不在电脑前时，闸门等待只能靠回工位处理。可选开启**双向批示**：闸门落位在飞书群里除文本通知外多发一张带按钮的交互卡片，点按钮即远程执行 approve / reject / retry（第 4.6 节同名命令，走完全相同的门禁）。**缺省完全不启用**——不发卡、不监听、不占端口。

> **Windows 说明（本仓环境）**：本仓为 Windows 专用——darwin 钥匙串通道（下文 `security add-generic-password` / `find-generic-password`）不可用，webhook 与签名密钥一律走 env（`AGENTS_ORCH_WEBHOOK` / `AGENTS_LARK_SIGN_SECRET`）；第 3 步的 frp / ngrok / cloudflared 转发示例源自 darwin 侧文档，Windows 部署用对应平台的二进制/服务方式，要点不变（公网 https → 本机 127.0.0.1 监听端口）；监听器 `notify.listenerPort`（或 `--port`）**必须显式配置**，缺省不监听。

**workflow.json 开启发卡**（`.dockmaster/workflow.json`）：

```json
{ "notify": { "cardWebhook": true } }
```

开启后 `awaiting-human` / `blocked`（含预算熔断、看门狗）落位与风暴滞留（weather hold）在原文本通知之外额外发一张飞书 interactive 卡；按钮点击回调本机监听器。仅飞书机器人端点（`open.feishu.cn` / `open.larksuite.com`）发卡，企业微信 / Slack 自动跳过。

**飞书侧配置**（一次性）：

1. 在目标群添加「自定义机器人」（群设置 → 群机器人 → 添加），拿到的 webhook 地址照旧填 `${envPrefix}_ORCH_WEBHOOK`（darwin 钥匙串 `security add-generic-password -s <scheduleId>.webhook -w <URL>` 为 darwin-only 可选项，Windows 一律走 env）。文本通知与卡片共用这个地址。
2. 到[飞书开放平台](https://open.feishu.cn/)自建一个应用，开通「机器人」能力，在「事件与回调」页选择**使用长连接或回调地址**——本机监听器只能选**回调地址**模式（本机地址无法被飞书直连，需转发方案，见第 3 步），记下页面的 **Verification Token**。
3. 让飞书能打到本机：回调地址必须是公网可达的 https。常用转发方案任选其一——frp / ngrok / cloudflared 隧道把公网域名转发到本机监听端口；或部署在有公网的主机上（监听器只绑 127.0.0.1，公网部署时在其前面加反代并自行加固）。把转发后的地址填进开放平台「卡片请求网址」，保存时飞书会发 `url_verification` 握手，监听器自动回显 challenge。
4. 本机启动监听器：

```bash
export AGENTS_LARK_VERIFICATION_TOKEN=<开放平台的 Verification Token>
export AGENTS_ORCH_WEBHOOK=<第 1 步的机器人 webhook 地址>   # 发卡用（或走钥匙串，darwin-only）
node .dockmaster/scripts/approval-listener.mjs --port 18991      # 缺省端口写进 workflow.json "notify": { "listenerPort": 18991 }
```

监听器**必须显式指定端口**（`--port` 或 `notify.listenerPort`），缺省不监听；只绑 `127.0.0.1`，永不对外网卡。批示结果以 toast 回复群里（✅ 已批准合并 / ❌ 已驳回：原因 / 🔁 已打回重跑），审计逐行落 `.dockmaster/state/logs/approvals.jsonl`。

**安全边界**：

- 验签强制：verification token 与 `AGENTS_LARK_VERIFICATION_TOKEN` 不一致一律 403；env 未配置则拒绝所有动作。token 是密钥，不写日志、不入库。
- 监听器不新增权限：按钮映射的就是 orchestrator 既有 `approve / reject / retry` 命令，approve 仍走 feature-branch finish（基准未前进时复用门禁结论，否则重跑 testCmd；合并不是按钮说了算）。
- 动作白名单 approve / reject / retry；同任务同动作 60 秒内重复点击忽略（防手抖）。
- 转发链路会暴露到公网，token 之外无其他凭据保护——不建议把高权限网络的转发长期开着；用完即关或限制来源 IP。

### 4.8 动态选船（dynamic dispatch，可选）

**本仓 dynamicDispatch 未启用（workflow.json 无该键 / `enabled=false`），本节为启用时的参考。**默认关闭，开了之后派发时按「海况 + 卡难度」在白名单（envelope）内自动选执行船：

```json
"dynamicDispatch": { "enabled": true, "envelope": ["zcode-headless", "claude-headless"] }
```

- envelope 写进配置 = 持久授权：包络内换船不再要求每卡 `--approve-backend-switch`；包络外永不自动切。
- 难度路由：ahead-1/2 轻卡 → zcode（免费船）；ahead-3/4 重卡 / files_hint 命中核心路径 → claude。
- 海况防护：所选船绕开狗粮（dogfood_bypass）/ 未接管 / CLI 不可用 → 换包络内下一个健康船；全港风暴（熔断/限流/重试密集）沿用默认并留痕。
- 显式 `--worker-backend` 与 resume 沿用永远优先，动态选船不越权；所有换船记 `dispatch_selected` 事件。
- 规则全表见 `.dockmaster/workflows/orch-supply.md`「动态选船」。

## 5. 状态地图（任务卡在哪、下一步是什么）

```
pending → running → reviewing → awaiting-human → merged
             │  ↑       │  ↑            │
             │  └返工    │  └审查阻塞回   ├ approve → merged
             │熔断/stuck │              ├ reject  → failed/
             ▼          │              └ retry   → running
          blocked ───────┘ resume → running ／ abandon → failed
```

运行态（`queue/`、`logs/`、`degraded.json`、审计 `audit.jsonl`）都不入 git，崩溃后按 `running/` + 事件日志恢复。

例外：drain 的 run 子进程 spawn 起不来（如 node/引擎无法解析）时，pending 卡直接转 blocked 等人工 resume——`resume <task-id>` 可续。

## 6. 什么时候用 orchestrator、什么时候自己 feature-branch

- **适合交给 orchestrator**：目标明确、验收标准可机器检查、改动范围清晰的任务——bug 修复、小功能、文档同步、测试补充、巡检卡处理。
- **不适合**：探索性/架构级改动（验收标准写不出来）、需要频繁人工决策的任务、要动发布流水线的工作（L3 红线）。
- **混合节奏**：大任务自己 feature-branch 做，顺手把可独立验收的小修小补写成任务卡丢进队列，`drain` 消化。

## 7. 排障速查

| 现象 | 处置 |
|---|---|
| worker 起步就没产出、烧完 turns | 检查任务卡验收标准是否可执行；`status <id>` 看 worker_turn 里工具是否全被拒（权限白名单问题） |
| `blocked: budget:*` | 预算熔断（max_tokens 按可计费口径：剔除缓存读；第三方上游流式 usage 全 0 时 token 熔断不可依赖，靠 wall-clock/turns）。`resume` 续做或调大 budget |
| 反复测试失败转 blocked | 调试迭代超限（默认 5 次）。`logs` 看失败尾部，人工接手或改卡重提 |
| 红线门禁 failed | port_scan/native_scan 不可调试——改设计不改门禁 |
| drain 停住不动 | `status` 看是否解析失败卡/分区互斥排队；执行环境损坏时同任务两次调度会被拉黑转 blocked/ 并通报（可 resume） |
| 自动合并没有发生 | `logs` 查 `change_classification` 与 `awaiting_human` 的 reason（超 gate 上限/scope 越界/drift 降级），确认 `drift` 状态 |
| 审查卡住 | reviewer 是只读会话（Read/Glob/Grep 白名单），若 verdict 解析不到按有阻塞保守处理 |
