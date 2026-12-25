# Hotfix 工作流（宿主项目）

> 「生产」出紧急问题时走这条通道。**主干先行**：修复先落活跃开发分支（`baseBranch`），
> 再由 `backport` 拣选到生产分支（`productionBranch`，缺省 `main`）。
>
> **为什么不从生产分支开分支**：从生产分支修、再回合主干的路径（GitFlow 原生 hotfix）
> 把「别忘回合并」压在人的记性上——忘一次，主干就永远缺这个修复，几周后以静默回归的
> 形式回来。反过来（主干先修、只往发布线拣选）忘记的代价只是「补丁没发」，不会制造回归。

## 何时用

- 已发布产物出现阻塞性缺陷，需要最小改动尽快修复；
- 缺陷范围明确、根因可定位，不需要探索性重构；
- 缺陷能在活跃开发分支上复现。**若只在生产分支复现**（主干已重构掉该路径），走文末「例外」。

**不要**用 hotfix 做常规开发（走 `feature-branch.md` 的 `feature` 车道）；也不要在 hotfix 里顺手重构。

## 流程

1. **声明车道**：任务卡写 `kind: hotfix`；手工开工时在 NOTES.md 的「车道」写明 `hotfix`。

2. **开工**（从活跃开发分支起，不是生产分支）：

   ```bash
   node .dockmaster/scripts/feature-branch.mjs start <task-id>
   # 分支为 hotfix/<task-id>（车道来自卡面 kind），worktree 在 .dockmaster/worktrees/<task-id>
   ```

3. **最小改动**：只修根因，不夹带无关格式化/重构；所有编辑走 worktree 纪律。

4. **验证**：跑宿主 `workflow.json` 的 `testCmd`，必须全绿：

   ```bash
   node .dockmaster/project/gate/test-gate.mjs   # 本仓示例；以宿主 testCmd 为准
   ```

5. **审查**：按 `code-review.md` 用全新上下文的审查者看 diff；hotfix 不豁免独立审查
   （紧急 ≠ 免审；只允许缩小改动面，不允许跳过审）。

6. **合回主干**：

   ```bash
   node .dockmaster/scripts/feature-branch.mjs finish <task-id>
   ```

   finish 成功后会打印并落一张**回合并欠条**（`.dockmaster/state/backports/<task-id>.json`）：
   「修复已在主干，生产分支还没有」。

7. **拣选到生产分支**（补丁发布前）：

   ```bash
   node .dockmaster/scripts/feature-branch.mjs backport <task-id> --dry-run   # 先看要拣选哪些提交
   node .dockmaster/scripts/feature-branch.mjs backport <task-id>             # 拣选 + 在生产分支复跑门禁
   ```

   - 目标分支 = `workflow.json` 的 `productionBranch`（缺省 `main`）；
   - 冲突或门禁红会自动回滚生产分支，不留半截；把修复改小后重走；
   - 幂等：已拣选过的提交会跳过，可安全重跑。

8. **发布**：打 tag / push 永远人工授权，按 `release.md` 执行（`backport` 不 push、不打 tag）。

## 红线

- 不监听/不触碰 `workflow.json` 的 `protectedPorts`（未配置 = 不启用）。
- 不自动 push/tag/publish；授权 hatch 只按宿主 runbook 的白名单形态使用。
- 紧急 ≠ 跳过测试；测试失败不得发布。
- 不从生产分支开 hotfix 分支、不做「生产 → 主干」的反向合并（例外见下）。
- 改完引擎面（本仓）必须 `refresh-lock`；宿主项目按自己的锁/门禁流程走。

## 例外：缺陷只在生产分支复现

主干已重构掉该路径、无法在主干复现时，允许在 `productionBranch` 上直接修复，但必须：

1. 在任务卡/事件里写明「无法主干复现」的理由；
2. 修复后**必须**把等价修复回合主干（新开一张 `feature` 卡，或在同一卡注明并人工确认）；
3. 在回合并欠条上注明该例外（`backport` 无法覆盖这种情况，不要假装它覆盖了）。

## 交接

NOTES.md 至少写：现象、根因、改动点、验证判据、回滚方式、回合并目标分支。
