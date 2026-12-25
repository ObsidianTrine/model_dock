# 任务卡翻译与模板

本文件收纳 dockmaster 技能第 1 步的完整说明与卡模板。


**档位 = 船 + 油，一张表定死**（用户说「前进N」按此绑定；中文数字「前进四」与口语「慢车/全速/旗舰」同义）：

| 档位 | 船（--worker-backend） | 油 | 适用 |
|---|---|---|---|
| 前进1 | claude-headless | 计费 | 纯文档/测试小改 |
| 前进2 | claude-headless | 计费 | 常规轻活 |
| 前进3 | claude-headless + tier ahead-3 | 计费 | 常规重活 |
| 前进4 | claude-headless + tier ahead-4 | 计费 | 核心/发布路径、复杂特性 |

> claude-headless是全档位主力船（`workflow.json worker.backend: claude-headless`）。codex-headless / dsh-headless / zcode-headless：备选引擎**本仓未启用**（接口键保留：`--worker-backend` 显式点名须批准；自动异构审查候选环 claude→zcode→codex→dsh 同理仅在引擎可用时生效）。

- **没说档位就自动选**：文档/测试→前进1，代码小改→前进3，核心路径/复杂→前进4；**卡里写明所选档位，汇报第一句告知**，用户说「换前进N」即重派。
- 船 ≠ workflow.json 默认（claude-headless）时附 `--approve-backend-switch`——**用户口头指定档位/引擎即人工批准**，汇报注明「引擎切换已获你本次口头批准」（自动跑中永远禁止自行切换，红线见下）。全档位同船后，只有显式点名其他引擎（如 zcode）才带批准标志。
- **自动升档不请示**：档位内自动决策做完，汇报里说明「已自动升档」即可；只有高成本选项（旗舰档/加大预算）才停下来问用户。（显式点名备选引擎的 prompt 超限自动切 fallback 船升档链，备选引擎本仓未启用、不生效。）
- 用户另指定模型/服务商：`--worker-model <模型名>`（网关按模型名路由服务商）；「审查用 zcode / 某模型」→ `--review-backend zcode-headless` / `--review-model <m>`（异构互审防共因盲区——全 claude 编队下互审同源，zcode 修复后可点回）。档位与显式模型可叠加，显式优先。
- 适用判定（不合适就拒绝并说理由）：验收标准写得出**可机器检查的断言**才收单；feature 级/探索性/架构级改动 → 走**上游管线**：research 调研 → spec 三件套 → 用户审设计 → spec build 拆卡 → 照常闭环（见文末「其他路径」前两条）。**同一个 task-id 不得与手动 feature-branch 混用**（worktree 会撞）。

**卡由 Planner 生成**（默认 `intent "<一句话>"` 代写）；Planner 不可用或需精确覆盖时，你才按下述模板代写（放 `.dockmaster/state/drafts/<id>.md`，不入库；多任务拆多卡按文件分区）：

```markdown
---
id: <小写短横线，即 feature 分支名，全局唯一>
type: docs                        # bugfix | feature | docs | deps | refactor
priority: normal                  # high 先跑
files_hint:                       # 预期改动范围——必须写准，越界挡自动合并
  - docs/**
workflows:
  - feature-branch
gate: L1                          # 审查 0 阻塞且实际改动 L0/L1 → 自动合并；核心路径自动被 L2 挡回人工
tier: ahead-1                     # 第 1 步翻译出的档位；自动选档也显式写（观测与重派有据）
---

# 目标
一句话：改什么、为什么。

# 验收标准
- `node .dockmaster/project/gate/test-gate.mjs` 全绿；<再加具体行为/内容断言——可机器检查，这是 worker 自查靶子、验船师评判基准、船东验收清单>

# 航次计划（可选；复杂卡填写：3-6 检查点 + 备选路线）
# 背景（可选）
```

`gate` 固定 L1（不要写 L2——声明即拒；L3 会让每卡停等人，违背自动约定）。`budget` 省略即默认（50 轮/500k tokens/60 分钟）。**默认用 Planner 代写**：`node .dockmaster/scripts/orchestrator.mjs intent "<一句话>" --draft`——产出草稿（gate=L3）；本技能要自动合并时，把草稿里的 gate 改 L1 后 `submit <id>`（你代改，不要求用户写卡）。



用户的一句话就是输入；卡由 Planner 代写，多任务按文件归属分区（减少互相阻塞）。Planner 不可用或需要精确覆盖时，才由你按下述模板代写（放任意临时路径如 `.dockmaster/state/drafts/<id>.md`，该目录不入库）：

```markdown
---
id: fix-clip-gap-filter         # 小写短横线，即 feature 分支名，全局唯一
type: bugfix                    # bugfix | feature | docs | deps | refactor
priority: normal                # high 先跑
files_hint:                     # 预期改动范围——必须写准！
  - scripts/**         # 越界会挡住自动合并、回人工闸门（例：改 app 则写 app/**）
workflows:
  - feature-branch
gate: L1                        # 固定写 L1（见下）
tier: ahead-2                   # 可选：用户说「前进N」才写 ahead-N；没提就整行省略（全局默认路由）
---

# 目标
一句话说清改什么、为什么。

# 验收标准
- `node .dockmaster/project/gate/test-gate.mjs` 全绿
- 新增用例覆盖：……（必须可机器检查）

# 航次计划（可选；建议复杂卡填写）
- 检查点 1：先做什么 + 怎么验证
- 备选路线：若 X 不通则 Y

# 背景（可选）
现象 / 复现步骤 / 相关文件。
```

**gate: L1 的语义**：审查 0 阻塞且实际改动分级为 L0/L1 时，orchestrator **自动合并到本地 main**（含最终测试验证），全程不需用户审核；改动落在核心路径（workflow.json `corePaths`）或发布路径（`releasePaths`）会被 L2 分级挡回 awaiting-human，由你在闸门处理（第 3 步）。不要写 L2（声明即被拒）；也不要写 L3——那会让每张卡都停下来等 approve，违背本技能的自动约定。

`budget` 可整体省略（默认 50 轮 / 500k tokens / 60 分钟 / 调试 5 次 / 审查 3 次 / 合并回炉 2 次）。

**默认路径是 Planner 代写**：`node .dockmaster/scripts/orchestrator.mjs intent "<一句话>" --draft`——产出草稿并打印 5-8 行摘要；本技能要自动合并时，把草稿 gate 改成 L1 后 `submit <id>` 再进闭环。手写模板只作 Planner 不可用时的逃生口。

