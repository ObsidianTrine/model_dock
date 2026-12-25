# code-review（合并前独立审查工作流）

`feature-branch.mjs finish` 只跑门禁 testCmd（本仓 = `node .dockmaster/project/gate/test-gate.mjs`）——它验证"门禁通过"，但不验证"改动本身合理"。本工作流补上这一环：**合并前用一个全新上下文的审查者看 diff**。

> **何时用**：任何 `finish` 之前（非 `--skip-test` 的代码改动必做；纯文档改动建议做）。
> **核心原理**：审查者在全新上下文里只看 diff 和验收标准，看不到实现过程中的中间推理——这让它能发现实现者"想当然"跳过的问题。

## 流程

### 1. 生成 diff 供审查

在 worktree 内：

```bash
# 在 worktree 根目录（develop 是本仓基准分支，见 workflow.json baseBranch）
git diff develop...HEAD > /tmp/review.diff   # Unix
git diff develop...HEAD > $env:TEMP\review.diff  # Windows PowerShell
```

### 2. 启动独立审查（新会话 / 子 agent）

新开一个 agent 会话（或用当前会话的"假设你是审查者"提示），把 diff 文件和任务目标喂给它，要求只读审查：

```
请审查这个 diff。任务目标是：<从 NOTES.md 复制"目标"字段>。
请检查：
1. 改动是否完整实现了目标？
2. 有没有引入明显 bug、安全问题、或破坏项目红线（见下方红线清单）？
3. 测试是否覆盖了改动路径？
4. 有没有不必要的改动混入（顺手重构、无关格式化）？
5. 新增/修改的代码是否符合项目格式约定（只要求本次改动行，不要求存量重排）？
只报告问题，不修改代码。每个问题给出严重级别（阻塞/建议/提示）。
```

### 3. 审查红线清单（审查者必查）

把以下项目红线贴给审查者，作为重点检查项（完整口径见 `.dockmaster/workflow.json` 的 `reviewNotes`，审查前让审查者原文读一遍）：

- **边界**：有没有把具体宿主项目名、端口、客户路径写进引擎面？（项目数据只住 `.dockmaster/workflow.json` / `.dockmaster/project/`）
- **契约**：`engine-manifest.json`、`workflow.schema.json`、`hosts/`、`hooks/`、`policy.mjs` 的改动是否同步了锁与文档？
- **依赖**：有没有引入第三方依赖？（引擎面必须保持零依赖，Node ≥ 22）
- **状态**：有没有把 `.dockmaster/state/`、`.dockmaster/worktrees/`、`NOTES.md`、评测跑分产物带进提交？
- **兼容层**：有没有新增旧布局/旧配置键/旧环境变量别名的回退？（1.0.0 不兼容旧版）
- **文档**：用户可见行为变化是否同步了对应 README / 文档（见 `docs-sync.md`）？

### 4. 处理审查结果

| 级别 | 动作 |
|---|---|
| **阻塞** | 必须修复后重新审查（回到步骤 1） |
| **建议** | 与任务负责人确认后决定修或不修，不修要在 commit message 里说明理由 |
| **提示** | 记录即可，可不处理 |

### 5. 审查通过后才能 finish

```bash
node .dockmaster/scripts/feature-branch.mjs finish <task-id>
```

## 实现者自查 ≠ 独立审查

- 实现者自己再检查一遍，**不能替代**独立审查——实现者对自己刚写的代码有盲区。
- 如果条件限制只能自查（如单人项目无第二个 agent），至少做到：隔一段时间再回头看 diff，假装自己是第一次看这段代码的人。

## 何时可以省略

- 纯文档改动（`.md` 文件、注释）且不影响行为——可自查后 finish。
- 机械性改动（重命名、格式化）且有测试兜底——可自查后 finish。
- 除此之外，**不要省**。

---

## 可直接复制的审查 Prompt 模板

把下面这段完整复制给审查 agent（新会话或子 agent），替换尖括号内容：

```
请审查这个 diff。任务目标是：<从 NOTES.md 复制"目标"字段，如"修复 scripts 最小间隔过滤器静默丢片段的问题">。

审查纪律：先读仓库根 REVIEW.md（各区域「失败长什么样」/红线/报告纪律——每条发现给文件+行号，风格/清理类不报，非本 PR 引入标 [存量]）。

项目背景：
- Dockmaster 引擎母仓：纯 Node 标准库（Node ≥22），零第三方依赖
- `.dockmaster/scripts/` + `.dockmaster/hooks/` 是引擎面；`.dockmaster/project/` 是自举项目面
- 重点检查：engine/project 边界、引擎锁、状态不入库、文档示例中性化

请检查以下 5 个维度：

1. **目标完整性**：改动是否完整实现了任务目标？有没有遗漏的场景？
2. **明显问题**：有没有引入 bug、安全问题、或破坏项目红线？
3. **测试覆盖**：测试是否覆盖了改动的代码路径？有没有该写测试但没写的地方？
4. **改动纯度**：有没有不必要的改动混入（顺手重构、无关格式化、scope creep）？
5. **格式一致性**：新增/修改的代码是否符合项目格式约定（只要求本次改动，不要求存量重排）。

项目红线（重点检查；完整口径见仓库根 REVIEW.md 与 .dockmaster/workflow.json 的 reviewNotes）：
- 边界：引擎代码/文档不得出现具体宿主项目名、端口、客户路径；项目数据只住 workflow.json / project/
- 契约：改 engine-manifest/engine.lock/hosts/hooks/policy.mjs 必须同步 refresh-lock 与文档
- 结构：.dockmaster/ 物理位置、orchestrator.mjs 命令名、hosts 注册前缀不得改名
- 状态：state/、worktrees/、NOTES.md、评测跑分产物不得入库
- 兼容：1.0.0 不读旧布局、旧键、旧 env 别名；新增 legacy 回退须有明确迁移设计
- 依赖：引擎面零第三方依赖，保持 Node ≥ 22 与三平台兼容
- 文档：用户可见行为变化必须同步对应 README / 文档

只报告问题，不修改代码。每个问题给出严重级别：
- 🔴 阻塞：必须修复才能合并
- 🟡 建议：建议修复，但不阻塞
- 🔵 提示：记录即可，可不处理

diff 文件：<贴上 diff 内容或文件路径>
```

## 审查结果示例

假设任务目标是「给 state 清理命令增加保留天数参数」，审查者可能返回：

```markdown
## 审查结果

### 🔴 阻塞（1 个）

1. **新参数默认值改变了既有行为**
   - 位置：`.dockmaster/scripts/orchestrator/gc.mjs` 第 88 行
   - 问题：`--keep-days` 默认取了 0，未带参数的老调用会立刻清空全部归档，而不是保持原行为
   - 建议：默认值保持既有语义（如 30 天），需要立即清理由调用方显式传 `--keep-days 0`

### 🟡 建议（2 个）

1. **边界场景没有测试**
   - 位置：`.dockmaster/tests/gc.test.mjs`
   - 问题：只测了常规日期，没有覆盖「保留天数跨月/跨年」与「归档目录不存在」两条路径
   - 建议：补两个 node:test 用例，用临时目录夹具，不碰真实 `.dockmaster/state/`

2. **命令参考未同步**
   - 位置：`.dockmaster/reference/orch-commands.md`
   - 问题：新参数没有进命令表（见 `docs-sync.md`）
   - 建议：同一交付里补上

### 🔵 提示（1 个）

1. **日志可带实际保留天数**
   `keep_days=30` 比裸数字更利于现场排查（不阻塞）

## 总结

发现 1 个阻塞问题（默认值静默改行为），必须修复后才能合并。建议处理 2 个建议项。
```

实现者根据审查结果修复阻塞问题后，重新生成 diff 让审查者复查，通过后执行 `finish`。
