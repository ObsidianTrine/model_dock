# 可移植性（Portability）权威说明

> 面向「把 `.dockmaster/` 拷到另一个项目」与「从模板升级引擎」的唯一权威文档。
> 命令清单见 [../reference/orch-commands.md](../reference/orch-commands.md)，配置键见
> [../reference/orch-config.md](../reference/orch-config.md)。

## 1. 边界：engine vs project

`.dockmaster/engine-manifest.json` 是唯一边界声明：

| 段 | 含义 | 升级行为 |
|---|---|---|
| `engine.code` / `templates` / `tests` / `docs` | 随引擎分发的通用工具链 | `init upgrade` 覆盖 |
| `project.config` | `.dockmaster/workflow.json`、项目画像 | 只做增量迁移，永不覆盖红线值 |
| `project.code` / `docs` / `evals` | 项目自有门禁、领域手册、评测集 | 永不覆盖、永不删除 |

**layout v4 起，边界同时是目录边界，而且升级为命名空间边界**（完整地图见 [`repo-layout.md`](repo-layout.md)）：

- 引擎整体住在 `.dockmaster/`（产品自有命名空间，与 `.claude/`、`.zcode/` 同构）——宿主已有一整套自己的 `.agents/` 时互不侵犯；
- `.dockmaster/` 根目录 = 契约（5 个 JSON）；
- 顶层引擎目录（`scripts/ hooks/ hosts/ profiles/ templates/ tests/ docs/ reference/ conventions/ workflows/ skills/`）= 只读；
- `project/` = 项目面，`init new` 整体重置；
- `state/` = 状态面，唯一可写运行期，永远不入库；
- `worktrees/` 是 git 拥有的例外；
- 宿主的 `.agents/` 引擎零主权：唯一写入是技能投影 `.agents/skills/dockmaster/`（外加 `.claude/skills/dockmaster/`），按 marker 判归属，用户自有同名技能永不覆盖。

物理位置由 `engine-manifest.json` 的 `layout` 键声明，引擎代码只经
`scripts/orchestrator/paths.mjs` 读取；清单仍负责升级对账。

## 2. 描述符 v2：项目形状全部归配置

`workflow.json` 里与语言/目录/网关形态有关的键（全部可选，缺省回落 node-ts 画像）：

| 键 | 作用 | 缺省 |
|---|---|---|
| `layout` | `{codeRoots,testRoots,docRoots,codeExts,commentSyntax}`：分级白名单、端口扫描、TODO 巡检、验收锚点共用 | `src/`、`test/`、`docs/`、TS/JS 族、`//` |
| `onboardingDocs` | prompt 系统层注入的约定文档；文件缺失降级为 `reviewNotes` 摘要，不崩 | `["AGENTS.md"]` |
| `knownIssuesDoc` | 已知问题账本路径；planner/propose 禁出卡红线 + 巡检信号 | 未配 = 关闭 |
| `productPaths` | 发版提案的产品面路径前缀；区分产品/基建提交、定 semver | `[]` = 全部按产品面计 |
| `pushReviewNotes` | push 审查项目专属纪律；配置后整组替换通用纪律 | `[]` |
| `securityScan` | `{cmd,format:"npm-audit"\|"pip-audit"}` | `npm audit --json`（pip-audit：包数组或 2.x `{dependencies}` 对象；工具 error JSON 判不可用，不冒充当 clean） |
| `ci` | `{workflowName}`：scan 匹配主干失败 run | `"test"` |
| `obs` | 网关观测适配器 `{apiPrefix,adminHeader,homeDir,homeEnvs,displayName}`；键缺失 = 观测全关 | 全关 |
| `release` | `{sectionLang}`：CHANGELOG「未发布」段头词 | 中文「未发布」 |
| `engineGuard` | 可移植门禁的项目字面量清单 `{bannedLiterals,allowlist}` | 空 |

JSON Schema 在 `.dockmaster/workflow.schema.json`（编辑器补全/校验）；`init doctor` 另做轻量
类型检查（不引入第三方 schema 校验器）。

`engineGuard` 是**项目数据**：旧项目名、旧端口、兼容承诺写在 `workflow.json`，不写进引擎清单。
`portability-lint` 还会从 `projectName`、`protectedPorts`、`obs.homeDir`、`knownIssuesDoc`
自动派生模式，避免重复登记。

### 2.1 模板落盘（format）

画像可声明格式/配置模板：

```json
"format": [{ "template": "clang-format/clang-format", "to": ".clang-format" }]
```

- `template` 相对 `.dockmaster/templates/`，`to` 是项目根相对路径；
- `init init` 逐项 `ensureTemplateFile`：缺失才复制（字节级、原子写），已有副本保持不动；
- `--dry-run` 只打印；`--skip-templates` 整体跳过；`doctor` 对缺失项给 warn；
- 内置 `cmake` / `qt-构建配置` / `meson` 画像已声明 clang-format；项目画像可按 `id` 覆盖。

模板文件**不得以点开头**（`upgrade` 的 `copyRecursive` 与引擎锁 `walk()` 都跳过点条目）。
`upgrade --from` 只更新 `.dockmaster/templates/`，不回写项目根已落盘副本——是否同步由项目人工决定。

## 3. 初始化：一条命令自动适配

```bash
node .dockmaster/scripts/init.mjs new            # **新项目接入**（拷贝 .dockmaster/ 后跑这个）
node .dockmaster/scripts/init.mjs init           # 幂等初始化（默认子命令；已有配置原样保留）
node .dockmaster/scripts/init.mjs init --defaults # 非交互
node .dockmaster/scripts/init.mjs profile         # 只看探测结果，不写盘
node .dockmaster/scripts/init.mjs migrate         # 只补缺失的可移植键
node .dockmaster/scripts/init.mjs doctor          # 自检（CI 可跑，error 退出 1）
node .dockmaster/scripts/init.mjs upgrade --from <引擎源> [--dry-run]
```

`new`（新项目接入）四步闭环：① `project/` 重置为骨架（`templates/project-skeleton/`，
替换拷贝带来的母仓项目面）→ ② 清空运行期（`state/`、`worktrees/`，消除母仓队列残留）→
③ 按探测链/问答重建 `workflow.json` → ④ 宿主 hook 注册 + 技能投影。交互模式先确认；
母仓目录里跑会被拒（保护自举项目面）。

`init` 对**已存在**的 `workflow.json` 原样保留；若检测到外来配置（`projectName` ≠ 目录名，
即整目录拷贝带来的母仓配置）会提示改用 `new`。

首个发行版起只认 layout v4（`.dockmaster/state/` + `.dockmaster/project/`），没有旧布局迁移
命令，也不读取旧状态面回退；layout v3（引擎住共享 `.agents/`）只存在于未发行的开发史。

### 探测链

`.dockmaster/profiles/*.json` 内置画像：`node / python / cmake / meson / qt-构建配置 / rust / go`。
项目可在 `.dockmaster/project/profiles/*.json` 增加/覆盖画像（按 `id` 覆盖）。

探测只看 marker（`any` / `all` / `anyGlobs` / `none`），命中多个画像时：

- `layout`：数组并集；
- 命令：多个画像给出不同值时**留空并标 ambiguous**，不臆造；交互模式追问，
  `--defaults` 下留空并提示手补；
- `package.json` 的 `scripts.test/build` 优先于画像缺省（更接近项目真实入口）。

### 幂等语义

- `workflow.json` 已存在：**原样保留**，只补缺失的 `layout/onboardingDocs/productPaths/
  securityScan/ci/knownIssuesDoc/engineGuard`；不自动改命令与红线。
- `--force`：按问答重建，覆盖前写 `.bak`。
- 宿主 hook：真源 `.dockmaster/hosts/*.json`，合并式写入，不覆盖用户其他配置。
- `.gitignore`：只补缺失行，放进托管段，已覆盖则不动。托管清单含运行期目录与 `.zcode/`
  （`.zcode/config.json` 由宿主 ZCode 应用接管改写，默认不入库；想跟踪的团队删除对应行即可，
  注意下次 `init` 会按「只补缺」再补回；去重口径覆盖托管段外手写的同内容行，不会重复添加）。
- `AGENTS.md`：缺失才写。
- `engine.lock.json`：初始化/升级后写引擎文件哈希。

## 4. 门禁与自检

```bash
node .dockmaster/scripts/portability-lint.mjs           # 引擎代码项目字面量棘轮
node .dockmaster/scripts/host-sync.mjs --check          # 宿主注册漂移
node .dockmaster/scripts/init.mjs doctor          # 上述 + 配置/分支/layout/lock/gitignore
node .dockmaster/scripts/run-tests.mjs                  # 引擎自测（node:test，零依赖）
```

`portability-lint` 的基线在 `.dockmaster/portability-baseline.json`，**双向棘轮**：
新增违规即红；存量降至基线以下同样红——基线高于实况时，≤ 基线的新增违规会静默
通过（棘轮悄悄松掉），修复存量后必须 `--update-baseline` 下调。除棘轮模式外，manifest 的
`portabilityLint.hardPatterns` 是**不可豁免的结构不变量**（如旧状态面路径回潮），
命中即红、基线管不到；豁免只能写进 pattern 的 `except` 并附理由。

**存量仓库接 `lintCmd` / `typecheckCmd`：基线棘轮配方。** 老仓库存量 lint/type 错误
动辄上千，验证命令直接接门禁必然全红。做法是把门禁写成项目侧的**棘轮脚本**：跑真实
工具 → 按规则名/错误码计数 → 与入库的 `*-baseline.json` 比对——超基线红（新增回归）、
**低于基线也红**（修好了必须下调基线）、等于基线绿。基线文件随仓库提交、只降不升；
脚本登记进 `workflow.json` 的 `lintCmd` / `typecheckCmd` 即接入门禁链（lint 失败走
调试子循环）。本仓 portability-lint 的基线就是这个口径，可直接当样板读。

`engine.lock.json` 漂移默认是 **error**（引擎面只读的机器门禁）：确认 diff 属有意改动后跑
`node .dockmaster/scripts/init.mjs refresh-lock` 重签；开发期临时放行用
`AGENTS_ALLOW_LOCK_DRIFT=1`（doctor 降级为 warn）。

## 5. 移植到新项目

```bash
# 目标项目根（无论有没有自己的 .agents/ 都不冲突——引擎住 .dockmaster/，零接触）
cp -r <Dockmaster 母仓>/.dockmaster .
node .dockmaster/scripts/init.mjs new          # 四步闭环：项目面重置 / 清运行期 / 重建配置 / 注册+投影
node .dockmaster/scripts/init.mjs doctor       # 按提示补 testCmd / protectedPorts
node .dockmaster/scripts/run-tests.mjs         # 引擎自测应全绿
```

不要用普通 `init` 代替 `new`：整目录拷贝会带来母仓的 `workflow.json`（项目名、分支红线、
testCmd）与 `project/`，而 `init` 对已有配置原样保留——母仓红线就这样继承进新项目。
`new` 的交互确认会列出全部将被替换的内容；被替换的母仓项目面以 git 历史为备份。

分支模型：活跃开发/集成分支固定为 `develop`（引擎不变量），生产/发布分支名字不限
（`main` 或 `master`，`workflow.json` 的 `productionBranch`，缺省 `main`）。宿主只有
`main`/`master` 也能直接接入：`new` 重建配置时缺省基准写 `develop`，并自动从生产分支
（`productionBranch` → `main` → `master` → 当前检出）创建它、把主检出切过去；空仓库则把
unborn HEAD 指向 `develop`，首次提交即落集成分支。显式配置了其他 `baseBranch` 的仓库
原样尊重、不代建（`doctor` 会对缺失的基准分支告警）。

手工收尾：

1. 检查 `workflow.json` 的 `testCmd`（探测不出来时为空——不臆造）；
2. `protectedPorts` 必须人工确认；
3. 项目物一律放 `.dockmaster/project/`（门禁、目标罗盘、画像、评测集、宿主插件），并在
   `engine-manifest.json` 的 `project.*` 登记——`doctor` 会反向校验是否有漏登记；
4. `.claude/settings.json` 与技能投影（`.agents/skills/dockmaster/`、`.claude/skills/dockmaster/`）
   随仓库提交；ZCode/DSH 项目按 `hosts/*.json` 同步/安装；
5. 若项目用网关观测，补 `obs`；不用网关则保持缺失（观测全关）；
6. 确认画像声明的格式模板已落盘（如根 `.clang-format`）——`init` 会自动补，缺失时 `doctor` 给 warn。

## 6. 升级：当前项目 → 模板 / 模板 → 当前项目

宿主项目以 Dockmaster 母仓为源升级引擎面：

```bash
# 在宿主项目根
node .dockmaster/scripts/init.mjs upgrade --from <Dockmaster 母仓路径> --dry-run
node .dockmaster/scripts/init.mjs upgrade --from <Dockmaster 母仓路径>
node .dockmaster/scripts/init.mjs doctor
```

`upgrade` 只覆盖源清单的 `engine.*` 路径；目标的 `project.*` 路径一律跳过。`workflow.json`
只做增量迁移。升级是**加法**：源清单里已删除的引擎文件不会从目标仓删除——需要清理时按
`doctor` 的锁漂移报告人工处理。

> 注意：`upgrade` 会复制源项目的引擎文档/测试。跨项目升级前先确认源仓的
> `engine-manifest.json` 已把项目专属手册放进 `project.docs`，否则会把领域手册带过去。

## 7. 本仓当前画像（Dockmaster 自举）

- 项目画像：内置 `node` 画像 + `workflow.json` 显式布局（无项目自定义画像）；
- `testCmd`：`node .dockmaster/project/gate/test-gate.mjs`（引擎自测 + doctor + host 漂移 + 可移植/技能/指标自检）；
- `layout`：代码根 `.dockmaster/scripts/`、`.dockmaster/hooks/`，测试根 `.dockmaster/tests/`，文档根 `.dockmaster/docs/` 等；
- `obs`：未配置——观测面全关（本仓不使用外部网关）；
- `engineGuard.bannedLiterals`：源项目历史字面量（见 `workflow.json` 的 `engineGuard`，文档不重复列举），用于防止引擎再次被具体项目语境污染。

> 这是“引擎母仓”的画像，不是模板值。新宿主跑 `init.mjs new` 后会得到中性的骨架项目面，
> 按自己的技术栈补 `workflow.json` 与 `project/` 即可——不要复制母仓的项目名、路径或端口。
