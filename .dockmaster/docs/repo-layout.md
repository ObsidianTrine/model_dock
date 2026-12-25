# 目录布局（Dockmaster，layout v4）

> 本文件是 `.dockmaster/` 目录结构的唯一权威地图。改目录先改这里，再改
> `engine-manifest.json` 的 `layout` 键与路径清单；不变量由
> `.dockmaster/tests/repo-layout.test.mjs` 与 `init doctor` 机械校验。

## 0. 一句话规则

**引擎整体住在 `.dockmaster/`（产品自有命名空间）；`.dockmaster/` 根目录只放契约；
顶层引擎目录只读；写只发生在 `project/` 与 `state/`；`state/` 永远不进 git；
宿主自己的 `.agents/` 引擎零主权——唯一的写入是技能投影（`.agents/skills/dockmaster/`）。**

为什么是自有命名空间：`.agents/` 是多工具共享的通用约定，第三方宿主可能已有自己的
`.agents/` 内容（技能、脚本、约定）。DockMaster 独占它会撞用户资产，也会被用户内容
破坏布局不变量。`.dockmaster/` 与 `.claude/`、`.cursor/`、`.zcode/` 同构——产品目录
归产品，互不侵犯。宿主对技能只认 `.agents/skills/<name>/SKILL.md` 一层扫描，所以引擎
技能由 `host-sync` / `init` **投影**（复制）过去，真源仍在 `.dockmaster/skills/`。

## 1. 目标结构

```
<宿主项目根>/
├── .dockmaster/                   ← 引擎自有命名空间（layout v4，整目录拷贝即安装）
│   ├── workflow.json                  ┐
│   ├── workflow.schema.json           │ 契约面：引擎与项目之间的接口
│   ├── engine-manifest.json           │ （唯一允许出现在 .dockmaster/ 根的文件）
│   ├── engine.lock.json               │
│   ├── portability-baseline.json      ┘
│   │
│   ├── scripts/                   ← 引擎入口 + 内核 + 基建库
│   │   ├── orchestrator.mjs           （CLI 路由）
│   │   ├── orchestrator/              （内核模块；paths.mjs 是路径唯一出口）
│   │   ├── lib/                       （引擎维护工具共享库）
│   │   └── init.mjs / host-sync.mjs / feature-branch.mjs / …
│   ├── hooks/                     ← 宿主调用的短命进程（PreToolUse 等）
│   ├── hosts/                     ← 宿主注册真源（claude/zcode/dsh JSON 描述符；dsh/branch-guard/ 随引擎分发）
│   ├── profiles/                  ← 内置技术栈画像（node/python/cmake/…）
│   ├── templates/                 ← 引擎模板面（format 声明 → 项目根落盘；project-skeleton/ 供 init new 重置项目面）
│   ├── tests/                     ← 引擎自测（node:test，零依赖）
│   ├── docs/                      ← 设计与权威说明（读者：人，读一次）
│   ├── reference/                 ← 命令/配置/事件字典（读者：人，随时查）
│   ├── conventions/               ← 写作与 spec 评审规约（人 + prompt 注入）
│   ├── workflows/                 ← 操作手册 + 固化 prompt 模板（人 + 机器）
│   ├── skills/                    ← 技能真源（投影到宿主扫描位，见 1.1）
│   │   └── dockmaster/SKILL.md        （引擎：manifest engine.docs）
│   │
│   ├── project/                   ← 项目面：init new 整体重置为 templates/project-skeleton/
│   │   ├── gate/test-gate.mjs         （testCmd 的落点；引擎健康门禁，项目可改）
│   │   ├── goals.md                   （人工维护的目标罗盘）
│   │   ├── profiles/<项目>.json       （项目自定义画像）
│   │   └── evals/                     （考题集）
│   │
│   ├── state/                     ← 状态面：唯一可写运行期，全 gitignore
│   │   ├── queue/  logs/  specs/  drafts/  research/
│   │   ├── release-proposals/  push-review/  notify-digest/
│   │   ├── audit/policy.jsonl  degraded.json
│   │   └── .scheduler-lock.json  .run-*.lock
│   │
│   └── worktrees/                 ← 例外：git 拥有绝对路径，不随 state 迁移
│
├── .agents/                       ← 宿主的共享 agent 命名空间（DockMaster 零主权）
│   └── skills/
│       ├── dockmaster/                （引擎技能投影：host-sync/init 生成，含 marker，随仓库提交）
│       └── <用户自有技能>/            （宿主自有物，引擎永不触碰）
│
└── .claude/skills/dockmaster/     ← Claude Code 扫描位的技能投影（同上）
```

### 1.1 技能面（`skills/` 与投影）

宿主对技能只做**一层扫描**：`<root>/<name>/SKILL.md`（嵌套目录不认）。引擎技能真源在
`.dockmaster/skills/dockmaster/`；`host-sync` / `init` 把它投影到两个扫描位：
`.agents/skills/dockmaster/`（DSH `project-agents` 等）与 `.claude/skills/dockmaster/`
（Claude Code）。投影目录带 `.dockmaster-projection.json` marker：

| 归属 | 位置 | 升级行为 |
|---|---|---|
| 引擎路由技能 `dockmaster/` | 真源 `.dockmaster/skills/`（`engine.docs`） | `init upgrade` 覆盖真源；投影由 host-sync 刷新 |
| 投影副本 | `.agents/skills/dockmaster/`、`.claude/skills/dockmaster/` | marker 在 = 引擎产物，引擎升级后整体刷新；无 marker 且 SKILL.md 不同 = 用户自有同名技能，**永不覆盖**（`--check` 报漂移） |
| 项目技能 `<name>/` | `.agents/skills/<name>/`（宿主自有命名空间） | 登记进 `manifest.project.docs` 后受项目面保护，引擎永不触碰 |

- frontmatter 契约：`name` 必须等于目录名；`description` ≤500 字符（宿主 catalog 上限），且
  **不得用裸标量写 `: `**——YAML 会当嵌套映射，整条 frontmatter 解析失败，宿主静默跳过该技能。
- 由 `skill-doctor.mjs` 机器校验（frontmatter/描述长度/资源引用/清单登记），已进
  `project/gate/test-gate.mjs`。
- 正文预算 ≤160 行 / ≤8KB：超出就把细节下沉 `references/`，模板放 `templates/`，样例放 `assets/`。
- **改动走 feature-branch**：技能面与 `AGENTS.md`/`CLAUDE.md` 虽以 `.md` 落盘，但改它们等于改
  agent 行为（等价 prompt 代码），`policy.mjs` 的 `isCodeBearingDoc` 会在合并目标分支上拦截直改。

### 1.2 模板面（`templates/`）

`templates/` 存放**随引擎分发**的两类模板：

- **项目根配置模板**（如 `.clang-format`）：画像用
  `format: [{ "template": "clang-format/clang-format", "to": ".clang-format" }]` 声明，
  `init` 按「只补缺、不覆盖」落盘到项目根；`doctor` 对缺失项给 warn（不阻断存量项目）。
- **项目骨架**（`project-skeleton/`）：`init.mjs new` 把它整体落到 `project/`（新项目接入
  的起点：中性 gate、目标罗盘与评测集占位）。

模板文件**不得以点开头**：`init` 的 `copyRecursive`（upgrade / new）与引擎锁的 `walk()`
都会跳过 `.` 开头的条目，点文件模板会静默缺席升级与漂移检查。模板本体命名为
`clang-format`，由声明的 `to` 映射到项目根 `.clang-format`。

## 2. 四条不变量

| 编号 | 不变量 | 校验点 |
|---|---|---|
| I1 | `.dockmaster/` 根目录只有 5 个契约 JSON + 白名单目录 | `tests/repo-layout.test.mjs` |
| I2 | 引擎面无项目字面量、无旧布局（`.agents/` 引擎面）路径回潮 | `portability-lint`（棘轮 + hardPatterns） |
| I3 | `state/` 下任何文件不得被 git 跟踪 | `doctor` / `repo-layout.test.mjs` |
| I4 | `project/` 下每个文件都被 `manifest.project.*` 覆盖 | `doctor` / `repo-layout.test.mjs` |

## 3. 为什么这样分

1. **可变性分离**：源码可回滚，状态不回滚；`state/` 一条 gitignore 规则即可清空。
2. **归属可见**：`project/` 是唯一需要新项目重写的目录；`.dockmaster/` 是引擎独占命名空间，
   与宿主自有 `.agents/` 的边界一眼可判，不依赖 manifest 才能判断。
3. **写面收敛**：所有路径经 `scripts/orchestrator/paths.mjs` 解析，布局本身由 manifest 声明；
   搬目录只改声明，不改字面量。
4. **升级可控**：`init upgrade` 只覆盖 `engine.*`，项目面永不删除；投影按 marker 判归属，
   用户技能永不覆盖。
5. **零冲突分发**：宿主已有一整套自己的 `.agents/` 时，DockMaster 安装不覆盖、不删除、
   不重排任何既有条目（唯一的交集是 `.agents/skills/dockmaster/` 这一个子目录）。

## 4. 刻意的例外

| 例外 | 位置 | 理由 |
|---|---|---|
| `worktrees/` 不在 `state/` 下 | `.dockmaster/worktrees/` | git worktree 元数据存绝对路径，迁移须 `git worktree repair`，风险远大于收益 |
| 撞窗 marker | `.dockmaster/orchestrator/.orch-collision.flag` | writer 是仓库外的机器级 host-guard，路径是跨组件契约（manifest `layout.externalContracts`） |
| 技能投影写宿主命名空间 | `.agents/skills/dockmaster/`、`.claude/skills/dockmaster/` | 宿主只认这两个物理位置做技能扫描；子目录模型 + marker 判归属，是引擎对宿主 `.agents/` 的**唯一**写入 |

## 5. 迁移与演进

首个发行版即 layout v4（引擎住 `.dockmaster/`）；layout v3（引擎住共享 `.agents/`）只存在于
未发行的开发史，不做迁移命令，也不读取旧路径。

- 新项目：整目录拷贝 `.dockmaster/` 后跑 `node .dockmaster/scripts/init.mjs new`。
- 存量宿主升级：`init upgrade --from <引擎源>` 只覆盖 `engine.*`，`project/` 永不覆盖。
- 机器级 hook 安装位：`~/.dockmaster/hooks/`（旧 `~/.agents/hooks/` 安装需重跑
  `host-sync --install-machine` 迁移）。

## 6. 未来（非本次范围）

`orchestrator.mjs` 仍有约 5.7k 行：CLI 路由与命令实现混在一个文件。独立立项的下沉标准是
「入口只留 `case` 路由，每个 `cmdXxx` 落 `<cmd>.mjs`，单文件 ≤800 行」，与目录布局解耦。
文档四目录（`docs/ reference/ conventions/ workflows/`）按读者场景保留，不合并。
