# release（Dockmaster 发版手册）

版本与发行流程的权威说明。发布是**人工授权动作**：默认拦截 `git push` / `git tag`，
只有用户明确说「发布 vX.Y.Z」时，agent 才能按本手册代为执行白名单内的单条命令。

## 版本号怎么定

- 版本权威源：`.dockmaster/engine-manifest.json` 的 `version`。
- 三处必须一致：`engine-manifest.version`、根 `package.json` 的 `version`、`.dockmaster/engine.lock.json` 的 `engine.version`（有测试锁死）。
- semver：破坏性变更 → major；新增能力 → minor；修复/文档/内部整理 → patch。版本只增不减，已发布版本号永不复用。

## 发布前检查（缺一不可）

1. 发布候选已在开发基准分支（本仓 `develop`）且工作树干净。发布提交只从 `develop` 合入 `main`；`main` 是只接受发布合入的发布分支，不直接接受功能改动。
2. 全量门禁全绿：
   ```bash
   node .dockmaster/project/gate/test-gate.mjs
   ```
3. `CHANGELOG.md` 的「未发布」段已按本次变更写好；发版时把段头改成 `## vX.Y.Z — YYYY-MM-DD`。
4. 引擎面有意改动已人工确认并 `refresh-lock`；`engine.lock.json` 的 diff 已审阅。
5. 宿主注册同步：`node .dockmaster/scripts/host-sync.mjs --check` 绿。

## 发版步骤

### 1. 生成提案

```bash
node .dockmaster/scripts/orchestrator.mjs release-propose          # 自动盘点上个 tag..基准分支，建议版本
node .dockmaster/scripts/orchestrator.mjs release-propose 1.2.0    # 指定版本（校验 semver 与只增不减）
```

提案是建议，版本决定权在人。确认后由人明确授权。

### 2. 落版本与 CHANGELOG（在 `develop` 上）

- 版本与 CHANGELOG 变更按常规 feature-branch 流程合入 `develop`，不在 `main` 直改；
- 改 `.dockmaster/engine-manifest.json` 的 `version`；
- 改根 `package.json` 的 `version`；
- `CHANGELOG.md`：新增 `## vX.Y.Z — YYYY-MM-DD` 段，保留 `## 未发布` 段头；
- 重签锁：
  ```bash
  node .dockmaster/scripts/init.mjs refresh-lock
  ```

### 3. 在 `develop` 上复跑门禁

```bash
node .dockmaster/project/gate/test-gate.mjs
```

### 4. 合入 main、打 tag、推送（代理发布）

**只有用户明确授权「发布 vX.Y.Z」后**才执行。发布合入与推送/打 tag 是两类不同授权：

- 发布合入用 `<envPrefix>_ALLOW_MANUAL_MERGE=1`（`envPrefix` 见 `.dockmaster/workflow.json`，缺省 `AGENTS`）；
- push / tag 用 `<envPrefix>_ALLOW_RELEASE=1`。

命令必须是单条、白名单形态，`cd <项目根>` 后逐条执行：

```bash
# 示例（envPrefix=AGENTS；主检出在 main，工作树干净）
AGENTS_ALLOW_MANUAL_MERGE=1 git merge --no-ff develop -m "release: vX.Y.Z"
node .dockmaster/project/gate/test-gate.mjs
AGENTS_ALLOW_RELEASE=1 git push origin main
AGENTS_ALLOW_RELEASE=1 git tag -a vX.Y.Z -m "vX.Y.Z"
AGENTS_ALLOW_RELEASE=1 git push origin vX.Y.Z
```

规则：

- hatch 只覆盖**单条**命令；复合命令（`&&`、`;`、管道）一律拦截。
- 只放行白名单形态（保护分支 push、annotated `v<semver>` tag）；force push、`--tags`、其他分支、`npm publish` 永远拦截。
- 发布合入必须在 `main` 检出上执行；`develop` 保持原样，后续开发继续从 `develop` 起步。
- 合入 `main` 后必须先复跑门禁再 push；门禁红则停手，回 `develop` 修复后重新走发布。
- `npm publish` 不在本仓发布链中（引擎随 `.dockmaster/` 分发，不发 npm 包）。

### 5. 通知

宿主配置了 `${envPrefix}_ORCH_WEBHOOK` / `${envPrefix}_NIGHTLY_WEBHOOK` 时，发版摘要按 notify 通道发送；未配置则跳过。

## 补丁发布（已发布版本的热修）

热修不走「从生产分支开分支再回合」的旧路径（那条路径的回合并义务靠人记）。本仓纪律是**主干先行**：

1. 任务卡 `kind: hotfix` → `feature-branch.mjs start`（分支 `hotfix/<id>`，从 `baseBranch` 起）；
2. 修复、审查、`finish` 合回 `baseBranch`（自动落回合并欠条）；
3. `feature-branch.mjs backport <task-id>` 拣选到 `productionBranch`（缺省 `main`）并复跑门禁；
4. 人工授权打 patch tag / push（同下节「代理发布」）。

详见 `.dockmaster/workflows/hotfix.md`。`productionBranch` 与 `baseBranch` 相同 = 本项目无独立发布线，`backport` 会拒绝执行。

## 回滚

- 版本号错误：不要复用已发布版本，发新 patch 修正。
- 代码问题：按 `.dockmaster/workflows/hotfix.md` 走热修分支；回滚 tag 不能让已发布版本消失。
- 锁漂移：确认 diff 无误后 `refresh-lock`；不确定就停下来问人。

## 不该做什么

- 不要让 agent 自行决定版本号或自行 push/tag。
- 不要跳过门禁直接发布。
- 不要手改 `.claude/settings.json`；改 `.dockmaster/hosts/*.json` 后跑 `host-sync`。
- 不要把 `.dockmaster/state/`、`.dockmaster/worktrees/`、`NOTES.md` 或评测跑分产物提交进发布。
