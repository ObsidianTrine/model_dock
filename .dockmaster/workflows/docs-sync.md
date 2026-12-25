# 文档同步工作流（Dockmaster 引擎母仓）

> 触发：改完引擎代码/命令/配置/宿主注册后。目标：让「代码事实」与「文档事实」同一次交付对齐。
> 原则：**权威源在代码**；文档负责让人快速找到事实，不复制大段实现。

## 1. 先判断改动落在哪个面

| 改动面 | 必须同步 |
|---|---|
| 引擎命令 / 子命令 / 参数 | `orchestrator.mjs` 的 `usage()`、`.dockmaster/workflows/orchestrator.md` 速查、`.dockmaster/reference/orch-commands.md` |
| `workflow.json` 键 / 缺省语义 | `workflow.schema.json`、`scripts/workflow-config.mjs` 的 `KNOWN_TOP_LEVEL_KEYS`、`reference/orch-config.md` |
| 事件类型 / 队列状态 | `reference/orch-events.md`、`reference/orch-commands.md` |
| 布局 / engine-project 边界 / 升级 | `engine-manifest.json`、`docs/repo-layout.md`、`docs/portability.md`、`docs/releasing.md` |
| 宿主 hook 注册 | `.dockmaster/hosts/*.json` → `host-sync` → 提交 `.claude/settings.json`；`docs/ai-pipeline-guide.md` 对应节 |
| 技能面 | `skills/dockmaster/SKILL.md`（≤160 行 / ≤8KB；细节下沉 `references/`） |
| 项目面（自举） | `project/goals.md`、`project/metrics.json`、`project/rules.json`、`workflow.json` |
| 版本 | `engine-manifest.version`、`package.json.version`、`CHANGELOG.md`、`refresh-lock` |
| 文档式样 | `templates/docs/*.tmpl`（五模板：README/CHANGELOG/概要设计/详细设计/调研报告）、`conventions/docs-style.md`（导览+lint 清单）、`scripts/docs-lint.mjs`（校验口径改动时同步） |

## 2. 检查清单

### README / AGENTS

- [ ] 新增/删除了命令或约束？→ `README.md` 的命令表、`AGENTS.md` 的硬性约定同步。
- [ ] 改变了 engine/project 边界？→ `README.md`「目录地图」与 `docs/repo-layout.md` 同步。

### `.dockmaster/docs/`

- [ ] 改了设计承诺/边界？→ `design-orchestrator.md` 对应子系统。
- [ ] 改了安装/升级/发版流程？→ `portability.md`、`releasing.md`。
- [ ] 改了状态面/项目面路径？→ `repo-layout.md` + `engine-manifest.json` 的 `layout`。

### `.dockmaster/reference/`

- [ ] 改了命令面？→ `orch-commands.md`。
- [ ] 改了配置键？→ `orch-config.md` + `workflow.schema.json`。
- [ ] 改了事件/状态？→ `orch-events.md`。

### `.dockmaster/workflows/` 与 `conventions/`

- [ ] 改了操作步骤？→ 对应 runbook；旧宿主案例不要写回引擎 runbook（留在宿主项目或仓库外归档，不入引擎面）。
- [ ] 改了审查/写作纪律？→ `conventions/` 与 `code-review.md` 同步。

### 项目数据与示例

- [ ] 是否把具体项目名、端口、客户路径写进了引擎文档？→ 改成中性示例（`demo-project`、`app/`、`8080`）。
- [ ] 旧宿主专属内容是否进了引擎面？→ 不要进 `manifest.engine.*`，放宿主项目或仓库外归档。

### 版本与锁

- [ ] 改完引擎面跑 `node .dockmaster/scripts/init.mjs refresh-lock`。
- [ ] 版本三处一致（有 `version-sync.test.mjs` 兜底）。
- [ ] `CHANGELOG.md` 补条目。

## 3. 常见遗漏

| 改了什么 | 容易忘了同步什么 |
|---|---|
| 新增/删除命令 | `usage()` / 操作手册速查 / `orch-commands.md` |
| 新增配置键 | schema / `KNOWN_TOP_LEVEL_KEYS` / `orch-config.md` / `workflow.json` 示例 |
| 改宿主注册 | `.dockmaster/hosts/*.json` 与 `.claude/settings.json` 两端 |
| 改引擎文件 | `engine.lock.json`（否则 doctor 判红） |
| 改技能 | frontmatter、描述长度、正文预算、manifest 登记 |
| 改版本 | `package.json`、`engine.lock.json`、`CHANGELOG.md` |

## 4. 验证

```bash
node .dockmaster/scripts/init.mjs doctor
node .dockmaster/scripts/skill-doctor.mjs
node .dockmaster/scripts/host-sync.mjs --check
node .dockmaster/scripts/run-tests.mjs
```
