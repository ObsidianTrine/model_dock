# workflow.json 配置键参考（orch-config）

> Dockmaster 编排器的全部配置键（`.dockmaster/workflow.json`，version=1）。**权威源 = 各模块读取代码**（`orchestrator.mjs` 与 `orchestrator/*.mjs`）；本表按域分组并标注缺省语义——改键面前后同步本表。
> 未列出的键不存在；新增键先过设计公理五问（design-orchestrator.md §5），缺省值遵循「危险自动化缺省关」先例。

## 项目与门禁

| 键 | 类型 | 本仓取值 | 语义 |
|---|---|---|---|
| `version` | number | 1 | 配置 schema 版本 |
| `projectName` | string | `dockmaster` | 项目名（提案/报告/通知标题用） |
| `baseBranch` | string | `develop` | 基准分支（feature-branch 起点=活跃开发分支；直改保护对象，合并目标分支的 .md 直改放行；未配置缺省 `develop`——集成分支不变量，缺失时自动自 main/master 创建并切换主检出；显式配置的其他名字一律尊重不代建） |
| `baseBranches` | string[] | `["main"]` | guard 显式保护清单；实际保护集 = 显式清单 ∪ `baseBranch`（本仓 `main` 发布分支与 `develop` 集成分支都受保护） |
| `productionBranch` | string | `main` | 生产/发布分支：hotfix 车道 `finish` 后由 `feature-branch.mjs backport` 拣选到这里（缺省 `main`；与 `baseBranch` 相同则视为无需回合并） |
| `testCmd` | string | `node .dockmaster/project/gate/test-gate.mjs` | finish/门禁跑的验证命令（引擎自测 + host 自检，秒级） |
| `testCmdL0` | string | 未配置（回落 testCmd） | 纯文档改动的 L0 轻量门禁；本仓 testCmd 本身秒级，无需单独配 |
| `setupCmd` | string | 未配置（跳过） | worktree start 后的初始化命令（失败仅告警）；本仓无安装步骤 |
| `buildCmd` / `lintCmd` / `typecheckCmd` | string | 未配置（跳过） | 构建/lint/类型门禁；引擎本体是 Node，无编译步骤。`lintCmd` 可配 `node .dockmaster/scripts/format-check.mjs`（diff 级格式检查；`lintCmd/buildCmd/typecheckCmd/uiCheckCmd` 均进 worker 命令白名单） |
| `packageManager` | string | 未配置 | 有 `package.json` 仅作脚本入口，无第三方依赖（npm 系 native addon 扫描不启用） |
| `protectedPorts` | string[] | `[]` | 端口红线；空 = 不启用（引擎母仓不监听任何固定端口） |
| `corePaths` | string[] | engine-manifest / workflow.schema / hosts / hooks / policy.mjs | 改动分级 L2 核心路径（永人工闸）：边界声明、宿主注册与红线本体 |
| `releasePaths` | string[] | `[]` | 改动分级 L3 发布流水线（永人工闸）；引擎发版走 tag，不设路径白名单 |
| `reviewNotes` | string | 引擎边界/零依赖/契约/锁/state 不入库 | 注入 reviewer/spec planner/push 审查的红线提醒文本 |
| `uiCheckCmd` | string | 未配置 | UI 冒烟命令；未配置时任务卡声明 ui_check 直接报错 |

## 可移植描述符（descriptor v2）

> 全部可选；缺省回落通用 Node/TS 形态（零配置即可运行）。完整语义见 `.dockmaster/docs/portability.md`。

| 键 | 类型 | 本仓取值 | 语义 |
|---|---|---|---|
| `layout` | object | `.dockmaster/scripts/` + `.dockmaster/hooks/` 等，`.mjs`，`//` | `{codeRoots,testRoots,docRoots,codeExts,commentSyntax}`：分级白名单、端口扫描、TODO 巡检、验收锚点共用 |
| `onboardingDocs` | string[] | `["AGENTS.md"]` | prompt 系统层注入的约定文档；文件缺失降级为 reviewNotes 摘要，不崩 |
| `knownIssuesDoc` | string\|null | 未配置 | 已知问题账本路径；planner/propose 禁出卡红线 + 巡检信号 |
| `productPaths` | string[] | `.dockmaster/scripts/`、`.dockmaster/docs/`、`.dockmaster/reference/` | 发版提案的产品面路径前缀；区分产品/基建提交、定 semver |
| `pushReviewNotes` | string[] | 未配置 | push 审查项目专属纪律；配置后整组替换通用纪律 |
| `securityScan` | object\|string\|null | 未配置（回退 npm audit；工具 error JSON 判不可用并告警） | `{cmd,format:"npm-audit"\|"pip-audit"}` 巡检安全审计信号源；pip-audit 支持包数组与 2.x `{dependencies}` 两种 JSON |
| `ci` | object | `{"workflowName":"gate"}` | `{workflowName}`：scan 匹配主干失败 run |
| `obs` | object | 未配置 | `{apiPrefix,adminHeader,homeDir,homeEnvs,displayName}` 网关观测适配器；键缺失 = 观测全关 |
| `release` | object | 未配置（中文「未发布」） | `{sectionLang}`：CHANGELOG 段头词 |
| `engineGuard` | object | 本仓禁用字面量清单（见 `workflow.json`） | 可移植门禁的项目字面量清单 `{bannedLiterals,allowlist}`（项目数据，不写引擎清单） |

## 后端与模型

| 键 | 类型 | 本仓取值 | 语义 |
|---|---|---|---|
| `worker.{backend,model}` | string | claude-headless / 未配置（引擎默认模型） | 执行船引擎与模型 |
| `review.{backend,model}` | string | claude-headless / 未配置（引擎默认模型） | 审查船（未配时缺省自动异构互审防同底座共因盲区） |
| `scan.{smartFilter,smartModel}` | bool,string | 未配置（缺省 true / 引擎默认模型） | 巡检提案语义过滤（LLM 去噪） |
| `research.{model,snapshotMax,maxDims,arbitration}` | — | 未配置（缺省 16 / 4 / 开） | 调研船模型、引用快照上限、多维调研维度上限、联网仲裁轮开关 |
| `propose.{feedback,model}` | bool,string | 未配置（缺省 true / 引擎默认模型） | planner 提案反馈回路 |
| `watchdog.{mode,model}` | string | 未配置（缺省 observe / 引擎默认模型） | 看门狗模式（actuate=可代收尾）与模型 |
| `escalation.{enabled,fallbackBackend}` | bool,string | 未配置（缺省关 / 无回退） | 故障处置升级链（主引擎不可用降级） |
| `dynamicDispatch.{enabled,envelope}` | bool,string[] | 未配置（缺省关） | 动态选船；启用需显式预授权包络 |
| `tiers.<id>.tokenEnv` / `tiers.<id>.workerModel` | string | 未配置 | 任务等级档位：独立 token 环境变量（如 `DM_TIER_AHEAD1_TOKEN`）与可选模型覆盖（env 未设不生效，按卡点名才用） |

## 预算与供给

| 键 | 类型 | 本仓取值 | 语义 |
|---|---|---|---|
| `budgetProfiles.<backend>.max_tokens` | number | 未配置（引擎内置缺省） | 该引擎的默认 token 预算（**可计费口径**，剔除缓存读；任务卡 budget 可逐卡覆盖） |
| `budgetProfiles.<backend>.max_wall_minutes` | number | 未配置（引擎内置缺省） | 该引擎默认 wall-clock 上限（分钟） |
| `scheduling.maxWorkers` | number | 2（代码缺省 1） | drain 并发 worker 数（上限受并发上限约束；调高需实证稳定性） |
| `gatewayAdmin` | bool | false | 编排器可用网关管理面（燃油账价目、metrics 海况、一次性凭据签发） |
| `gatewayProvision` | bool | false | 每任务一次性凭据（ephemeral harness，限时限额、用量独立台账；需 gatewayAdmin 同开） |
| `gatewayLogDir` | string | 未配置 | 网关日志目录（风暴闸日志扫描兜底数据源） |
| `listenCommandNames` | string[] | `[]` | 端口红线识别的项目自备监听命令名 |

## 授权与自动化开关（危险自动化缺省关先例）

| 键 | 类型 | 本仓取值 | 语义 |
|---|---|---|---|
| `autopilot.enabled` | bool | false | 自动舵本仓关闭（保守起步：提案落 drafts/ 等人工）；跑顺后可逐档放开 |
| `autopilot.autoSubmitTypes` | string[] | 缺省 ["docs"]（未生效——enabled=false） | 自动提交白名单卡型（deps/feature/核心·发布路径永不自动） |
| `autopilot.autoDrainPerCycle` | number | 0（缺省） | 每周期自动 drain 数 |
| `autopilot.maxProposalsPerCycle` | number | 3（缺省） | 每周期提案上限（防连环烧钱） |
| `autoApprove.{enabled,timeoutMinutes,maxAutoRetry}` | — | false（缺省）/ 3（缺省）/ 1（缺省） | 分层审核超时委托：**缺省关**，启用须显式写 `enabled: true`（危险自动化只 opt-in；本仓关闭，L2/L3 全等人工拍板） |
| `autoApprove.specBuild.enabled` | bool | 未配置（缺省关） | spec 审查超时自动拆卡（拆卡人工闸的 opt-in 委托） |
| `upstream.specAutoBuild.enabled` / `upstream.autoPipeline.enabled` | bool | 未配置（缺省关） | 上游管线自动段（spec 自动 build / 调研→spec 流水线）；本仓未启用 |
| `autoResume.enabled` | bool | true | 崩溃任务自动带恢复上下文续做 |
| `configGuard.enabled` | bool | true | workflow.json 自改防护（外部改写期间跳过派发与规划） |
| `draftsGc.{autoSupersede,maxAgeDays,archiveDays}` | — | true / 14（缺省）/ 30 | 提案清退：重叠自动让位 / 零痕迹清退天数 / 归档天数 |
| `scanAutoFix.enabled` | bool | true | 巡检卡自动转修复卡（断链自愈） |
| `weatherHold.enabled` | bool | 未配整键=关；配了缺省 true | 风暴闸：窗口内 worker_retry 合计达 threshold 停派发 |
| `weatherHold.{threshold,windowMinutes}` | number | 3 / 60 | 风暴闸阈值与窗口（分钟） |
| `weatherHold.upstream.{source,threshold,windowMinutes}` | — | metrics / 5 / 60 | 上游海况数据面：metrics 优先（`sea_state.storm` 直通 + 429+quota 计数），admin 不可得自动落回网关日志扫描（fail-open）；`source:"log"` 显式降级仅日志 |

## 观测与通知

| 键 | 类型 | 本仓取值 | 语义 |
|---|---|---|---|
| `notify.keychainService` | string | 未配置（darwin-only 通道） | webhook 钥匙串服务名（macOS）；Windows 走 env `AGENTS_NIGHTLY_WEBHOOK` / `AGENTS_ORCH_WEBHOOK`（飞书自定义机器人须选「自定义关键词」） |
| `notify.digest.{enabled,quietWindowSec}` | bool,number | true / 60 | 聚合通报：静默窗内事件合并成一条扁平事件流（标题 emoji 计数分诊，标题名随 projectName） |
| `testCmd` 家族（上表） | — | — | 门禁命令集中在此文件，编排器零项目专属假设 |

> 移植到其他项目：复制 `.dockmaster/` 后跑 `node .dockmaster/scripts/init.mjs init`（`--defaults` 非交互；已存在的配置只补缺失键）；随后 `node .dockmaster/scripts/init.mjs doctor` 自检。键语义与本表一致，完整迁移规则见 `.dockmaster/docs/portability.md`。
