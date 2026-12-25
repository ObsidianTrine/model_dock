# feature-branch 工作流（多 agent 并行开发规范）

多个 agent 并行开发时，**禁止直接在基准分支（本仓 `develop`）上 Edit/Write 代码文件**（PreToolUse hook 会拦截并给出本提示）。所有代码改动走下面的 worktree 分支流程，由 `.dockmaster/scripts/feature-branch.mjs` 提供支撑。

> 分支不再只有一种：任务卡 frontmatter 的 `kind` 决定**车道**（`feature` 缺省 / `hotfix` / `chore` / `spike`），
> 决定分支前缀、合并队列顺序、以及是否欠一次回合并（见下文「车道」）。

## 流程（每个功能点/问题执行一遍）

### 1. 开任务分支 + 独立工作目录

```bash
node .dockmaster/scripts/feature-branch.mjs start <task-id>
```

- `<task-id>`：小写短横线短词，如 `fix-gate-selftest`、`add-clip-filter`。
- 分支前缀随车道走：`feature/<id>`（缺省）、`hotfix/<id>`、`chore/<id>`、`spike/<id>`——`start` 读队列里的卡决定；没有卡时按 `feature`。
- 成功后输出 worktree 路径（`.dockmaster/worktrees/<task-id>`）和分支名（`feature/<task-id>`，基于基准分支，见 `.dockmaster/workflow.json` 的 `baseBranch`，本仓为 `develop`）。
- start 会在建好 worktree 后自动执行 `.dockmaster/workflow.json` 的 `setupCmd`（本仓**未配置**——无安装步骤，worktree 产出即可直接跑门禁 `node .dockmaster/project/gate/test-gate.mjs`）。若配置后 setup 失败只告警不中断——worktree 本身没问题，按提示手动重跑该命令即可。
- 每个 agent 一个独立 worktree，互不干扰；**主目录必须保持在基准分支**。禁止在主检出
  `git checkout -b` 后直接编辑——那会把共享 HEAD 切走，并行会话/IDE 都会落到错误分支；
  policy 会拦「主检出在特性分支时改仓库文件」。开工自检：`git branch --show-current` +
  `git worktree list`，只有主 worktree 且要改代码就先 `start`。
- **start 即认领（claim-before-execute）**：项目启用了 orchestrator 队列（`.dockmaster/state/queue/` 存在）且队列里有同 id 任务卡在 `pending/` 时，start 自动认领它——抢任务锁并把卡迁到 `running/`、写 `manual_claimed` 事件。卡一离开 `pending/`，orchestrator drain 与其他 agent 都不会再调度它（双 agent 撞同一张卡从机制上收口，2026-10-30 卡 22 实证）。认领后的持久记录就是「卡在 `running/`」；任务锁只守「两个 start 并发认领」的窄窗口（start 进程退出即自动释放）。同一张卡已被认领（锁被存活进程持有，典型是 orchestrator 闭环正在跑它）时 start 明确拒绝并报锁持有者 pid——不提供强夺活锁的开关，确认持有者卡死先终止该进程再重跑（陈锁自动接管）。worktree 建失败时认领自动回滚（卡回 `pending/`、锁释放）。项目没跑 orchestrator（无队列目录）或队列里没有同 id 卡时，start 行为与从前完全一致。

### 2. 在 worktree 内修改

- **所有文件编辑都必须使用 worktree 路径下的绝对路径**（例如 `<仓库根>\.dockmaster\worktrees\<task-id>\<模块>\...`），不要改主目录的同名文件。
- **C/非 Node 改动先格式化**：提交前对**本次改动文件**跑 `clang-format -i <文件...>`（或
  `node .dockmaster/scripts/format-check.mjs --fix`）；只格式化改动文件，禁止全仓重排。校验可用
  `node .dockmaster/scripts/format-check.mjs`（只查 diff，找不到 clang-format 时跳过）。
- 改完在 worktree 内提交：
  ```bash
  git -C .dockmaster/worktrees/<task-id> add -A
  git -C .dockmaster/worktrees/<task-id> commit -m "<清晰的修改说明>"
  ```

### 3. 自测

**本仓验证口径**（Node 引擎母仓；机器门禁 = 引擎自测 + 各层自检，无编译步骤）：

```bash
node .dockmaster/project/gate/test-gate.mjs    # 引擎自测 + host 自检（秒级）
```

- 宿主项目的 `testCmd` 必须全绿才进合并步骤；单脚本/单模块改动先在 worktree 里用真实或构造数据过一遍目标功能再 finish。
- **没有机器门禁的技术栈**：worktree 内做静态自查，finish 后由用户编译验证；任务卡/NOTES.md 写清「用户验证判据」（命令、步骤、预期现象）。
- **纯文档改动**：可 `finish --skip-test`。
- 测试期间遵守宿主红线（`workflow.json` 的 `protectedPorts`/`corePaths`/`releasePaths`；不读写 GB 级数据做破坏性操作）。

### 4. 合并回基准分支（串行、保留完整信息）

```bash
node .dockmaster/scripts/feature-branch.mjs finish <task-id>
```

**禁止手工 `git merge`**：policy 会拦截（绕过 rebase/testCmd/`.finish.lock`/清理）；确需例外用
`AGENTS_ALLOW_MANUAL_MERGE=1` 前缀单条执行并说明理由。

**headless worker 会话不跑 start / finish**：编排器拉起的自治会话里，policy 直接拒绝
`feature-branch.mjs` 的 `start` / `finish` / `queue` / `train` / `backport` 与 `orchestrator.mjs` 的任何
子命令（以及 `init.mjs` 的接入类子命令 init / new / upgrade / migrate、写用户级配置的
`host-sync.mjs --install-machine`）——合并与批准归编排器闭环或人工，worker 给自家改动盖章的路径不存在。
`doctor`、`refresh-lock`、项目级 `host-sync` 照常可用（只写本检出，结果进 diff 受审）。交互式会话
（有人在环）不受影响。自治会话里的 git 子命令是白名单、包装头 / 危险赋值前缀 / 写到检出外的重定向
一律拒，解释器执行的脚本必须先提交——完整口径见 [orch-loop.md](orch-loop.md)『权限红线』。

finish 自动完成（**三段式**，2026-12-12）：① rebase 到最新基准分支 → ② 在 worktree 内跑配置的验证命令 `testCmd`（`.dockmaster/workflow.json`）——这两步**不持整合锁** → ③ 持锁只做落钩：先复查基准分支 tip 与本分支 tip 在验证期间都没被推进（合入的必须是验证过的那棵树；被推进过就放锁重新同步验证，连续 3 次失效则回落持锁全量），再 `git merge --no-ff` 合入基准分支（保留完整合并信息）→ 删除 feature 分支和 worktree。**认领的卡随之归位**：finish 成功后若队列里该任务的卡在 `running/`，自动落 `merged/`（写 `manual_merged` 事件）——工作已合并进主干，与编排器闭环的同一终态；卡在其他状态（如 `awaiting-human/`）则不动，归编排器状态机处理。orchestrator 自己的 approve 路径（带 `ORCHESTRATOR_GATE_HEAD` 标记）不受影响，卡仍由闭环状态机落位。分支相对基准分支**零提交**时 finish 显式失败（非零退出、worktree 与分支原样保留供核对补提交）——多为 worker 漏提交，回 worktree 补提交后重跑即可。唯一的例外是分支已被别的整合合入、只是分支与 worktree 没清干净（基准分支上有一笔合并提交的第二父提交正是它的 tip）：这时没有可合入的东西，补完清理即成功收尾。

- **配置来源是主检出**：finish 读取主仓库检出（而非 worktree）的 `.dockmaster/workflow.json` 来解析 `baseBranch` / `testCmd`——在 worktree 内改这两个键不会影响本次 finish；需要换基准分支或验证命令时，先改主检出并提交。

- **并发安全**：合并在主仓库检出上进行。`.dockmaster/worktrees/.finish.lock` 只罩第 ③ 步「复查 → merge → 清理」（秒级）——rebase 与验证在锁外进行，多个 finish 的验证互不排队；落钩时后到者**有界等待**持锁者（轮询 2.5s，默认上限 1500s，`FINISH_LOCK_WAIT_SECONDS` 可调、设 0 恢复立即失败），等待期间持锁者退出则自动接管；超时才提示重跑并**引导改用合并队列**。陈锁（属主进程已死）同样自动接管，无需手动清理。

- **编排器撞窗防护**（2026-11-22 三连红事故修复）：编排器在 5–9 分钟套件窗口内做卡片流转/worktree 清理，会撞宿主仓 host-guard 哨兵（fail-closed 必红）。两道防线：①**预检等静默**——验证开跑前扫描活跃编排器任务锁（`.dockmaster/state/.run-<task-id>.lock`，按心跳判活），命中则等编排器静默再开跑（每 30s 复扫，上限 10min；等待在锁外进行，不占 `.finish.lock`），超时才退出并给三个出路（等静默后重跑 / 纯文档改动 `--skip-test` / 强行 `AGENTS_ALLOW_COLLISION_WINDOW=1`）；②**marker 等待重试**——host-guard 归因命中时会在 worktree 落 marker（`node_modules/.orch-collision.flag`），finish 门禁红时读到新鲜 marker（15min 内）→ 每 30s 复扫任务锁等编排器静默（上限 10min；轮询间隔 `FINISH_COLLISION_POLL_MS` 可调，仅供测试收缩，生产不必设）→ 自动重跑门禁一次；重跑仍红且 marker 再现则带归因摘要 die、不再重试；无 marker / marker 陈旧则按真失败照常 die。等待静默在锁外进行，不占整合锁；回落到持锁全量路径时，等待结束与 rebase 之后都会复查 finish 锁仍属自己，已被其他 finish 接管则报「锁已易主」退出、不合并（等接管者完成后重跑 finish）。

- rebase 冲突：finish 以**退出码 3** 结束，冲突文件清单落 `.dockmaster/state/merge-conflicts/<task-id>.json`（运行态不入库），worktree 停在 rebase 冲突态。在 worktree 内逐个解决 → `git add <文件>` → `git rebase --continue` → 重新跑 finish。`start` 已为仓库打开 `rerere`（同一处冲突再次出现时自动套用上次解法并续跑 rebase）与 `merge.conflictStyle zdiff3`（冲突标记带共同祖先；需 Git ≥ 2.35）——任何作用域显式设过则不覆盖。编排器路径（`--abort-on-conflict`）不保留冲突态：分支还原后把冲突打回 worker 解决（见 [orch-loop.md](orch-loop.md)「合并冲突自愈」）。
- finish 里的验证失败：**退出码 4**（失败输出尾部随 stderr 返回），分支与 worktree 保留——回 worktree 修复 → 提交 → 重跑 finish。编排器路径（approve / 自动合并）不直接留人：把它打回 worker 回炉（见 [orch-loop.md](orch-loop.md)「合并冲突自愈」）。
- 运行 finish 前先把终端/会话的工作目录退回主仓库（不要停在 worktree 里）：Windows 下被进程占用的目录删不掉，会让清理留下空壳。脚本启动时会自动把自身 cwd 退回主仓库、清理时也会重试扫尾，但提前退出最稳妥。
- 纯文档等不影响行为的改动可用 `--skip-test` 跳过验证步骤。orchestrator 自动合并（approve）会带 `--skip-test` + `ORCHESTRATOR_GATE_HEAD` 走**门禁快捷路径**：仅当**本任务事件账里有对应的门禁记录**（`gate_result`：npm_test 通过且 head 一致）、基准分支未前进、worktree HEAD 与门禁记录一致时才真的跳过（gate 验证的就是当前树），否则 finish 内部自动回落全量验证——门禁强度不降。环境变量与 `--gate` 参数谁都能报一个 sha，账上没有记录就不算验证过。`--abort-on-conflict`（冲突时还原分支）、`--capture-output`（验证输出随失败返回）是编排器调 finish 时用的参数；`--message "…"` 自定义合并提交标题。

### 5. 查看在跑任务

```bash
node .dockmaster/scripts/feature-branch.mjs list
```

- 输出中的 `[NOTES.md]` 表示该任务留有交接文档——**接手前必读**；`[dirty]` 表示有未提交改动；`[claimed]` 表示队列里对应的任务卡在 `running/`（**有 agent 在岗，勿接手**）；`[card:<状态>]` 表示卡处于其他状态（如 `blocked`，走 orchestrator resume/abandon 处理）。

## 车道（kind）：一条分支类型不够用

| 车道 | 起点 | 合并回 | 额外义务 | 典型场景 |
|---|---|---|---|---|
| `feature`（缺省） | 基准分支 | 基准分支 | 无 | 常规功能 / 修复 / 重构 |
| `hotfix` | 基准分支（**主干先行**） | 基准分支 | **必须 backport 到生产分支** | 线上阻塞缺陷的最小修复 |
| `chore` | 基准分支 | 基准分支 | 无 | 文案 / 配置 / 依赖 / 门禁等机械性改动 |
| `spike` | 基准分支 | 基准分支（或放弃） | 无 | 探索 / 试验，产物可丢弃 |

- 卡面 `kind` 与 `type` 正交：`type` 描述改动语义（决定分级与审查口径），`kind` 决定交付路径。
- `hotfix` 刻意**不从生产分支开**：修复先落主干，再由 `backport` 拣选到生产分支。反向回合并（生产分支改了再回合主干）最容易在某天被忘掉，然后变成一次静默回归。
- 车道只看分支前缀：`finish` / `queue` / `list` 从 worktree 的分支名反推，不回头赌卡面（卡可能被人工改过或不在队列里）。

## 合并队列（`queue`）：一次门禁验证一批

`finish` 每张卡各跑一次全量门禁。多张卡同时改完时，用合并队列把它们压成一次：

```bash
node .dockmaster/scripts/feature-branch.mjs queue --dry-run   # 只看候选与顺序
node .dockmaster/scripts/feature-branch.mjs queue --limit 5   # 一批最多 5 张
```

- **顺序**：`hotfix` > `feature` > `chore` > `spike`；同车道按 task-id 排序。
- **做法**：在临时集成分支上按顺序 `--no-ff` 合并全部候选 → 跑**一次** `testCmd`；全绿才按同一顺序回放到基准分支，每张卡走与 `finish` 相同的清理、卡归位与回合并欠条（hotfix 车道）。临时集成分支是光秃的检出，批验前先跑一遍 `setupCmd`（同 `start`，按验证命令同款超时收割）——宿主要装依赖才跑得起门禁；setup 失败或超时则不浪费这一轮门禁，直接退回逐张整合（各卡 worktree 在 `start` 时已装过）。
- **红了怎么办**：**退回逐张整合**——批验红了就把这一批拆开，逐张走与 `finish` 相同的流程（各自同步、验证、落钩），能过的先合入，红的留在原地定位。不再「去掉队尾再验一批」（每减一张就重跑一次门禁，次数线性倍增）。
- **合并冲突**：与基准分支或前序候选冲突的卡当场**隔离**——只隔离它，后面的卡照常入批；被隔离的卡留在原地，单独 `finish <id>` 定位。
- **安全边界**：不碰 orchestrator 的自动合并；主检出必须停在基准分支且干净；有活跃编排器任务锁时**等其静默**再开跑（同 finish 的撞窗防护，上限 10min），不再直接拒绝；卡在 `running/` 的候选**照常入队但标注警示**（任务锁只在认领窗口持有、开发期不持锁，锁检查查不到在岗 agent——跑 queue 前人工确认在岗 agent 确已停工）；**回放前复查基准 tip、各候选分支 tip 与批验现场本身**都与验证时一致，被改动过则重新组批验证（至多 3 次，连续失效退回逐张——逐张在放锁之后才跑，各卡自己走三段式）；回放时逐张比对落到基准分支的树与批验验证过的树，不一致立即停报——绝不合入没验证过的树；候选之间冲突但 `rerere` 有既往解法的，建链与回放都按既往解法续跑；回放失败的先把主检出还原（不留 merge 态）再报错；候选分支在批验期间被别处合并并清理的按 `gone` 跳过（不误判冲突）；被别处合入、只是分支与 worktree 没清干净的，按已合并收尾并补完清理；**等合并列车的卡**（最新裁决 `merge_ready`）不进队列，它们归列车整合；验证在锁外进行，`.finish.lock` 只在回放合并期间持有，worktree 清理在放锁之后做；批验现场（`.dockmaster/worktrees/.merge-queue`）同一时间只给一个批量整合用——另一把锁 `.batch.lock` 罩「建现场 → 验证 → 回放」，撞上的后到者有界等待（上限同 `.finish.lock`）；拿着现场锁期间，建现场、建链、等整合锁之后都会复查它是否还在自己手里（这些同步操作会让锁的心跳停更），被接管就作废重来；批验途中失败退出的，临时集成分支在进程退出时一并撤掉（不留残留检出）。
- **代价**：N 次门禁压成 1 次，但队尾卡要等整批验证；单卡关键路径仍用 `finish`。

## 合并列车（`train`）：编排器的批量整合入口

```bash
node .dockmaster/scripts/feature-branch.mjs train --result <文件> [--gate <id>=<sha>]... [--fast-path-only] [--lock-owner-pid <pid>] <task-id>...
```

并发 drain 的父进程用它整合「已就绪的自动合并卡」（见 [orch-loop.md](orch-loop.md)「合并列车」）；人工场景用 `finish` / `queue` 即可。

- 整合点名的任务，逐卡结果写进 `--result` 指向的 JSON（`merged` / `conflict` / `verification_failed` / `deferred` / `skipped` / `gone` 等），**不动任务卡**——卡的落位归编排器状态机。进程中途失败时已定局的结果不丢。
- 遗留的就绪卡有接续方：drain 父进程崩在半路时，下次 `drain`（串行 / 并发都算）一开始就在静默点整合；`autoapprove` sweep 拿到调度锁时也接续（它不把就绪卡当超时批示），整合不了的留人。
- 多张一批、一次门禁（做法与 `queue` 相同）；单张走与 `finish` 相同的流程。
- `--gate <id>=<sha>`：该卡的门禁已对分支 head `<sha>` 全量跑过——基准未前进且分支未变时免验证落钩（门禁快捷路径），否则回落全量。
- `--fast-path-only`：调用方仍有任务在途（整合测试要求编排器静默）——只做免验证落钩，门禁结论已失效的卡以 `deferred` 原样交回，等静默点再整合。
- `--lock-owner-pid <pid>`：调用方已持有本批各卡的任务锁（编排器自证归属）——这些锁不算「有 agent 在跑」。

## 回合并（`backport`）：hotfix 的收尾

`hotfix` 车道 `finish` 成功后会自动落一张**回合并欠条**（`.dockmaster/state/backports/<task-id>.json`，运行态不入库），记录本次合并的提交清单与目标生产分支。

```bash
node .dockmaster/scripts/feature-branch.mjs backport <task-id> --dry-run   # 看要拣选哪些提交
node .dockmaster/scripts/feature-branch.mjs backport <task-id>             # 实际拣选 + 复跑门禁
```

- 目标分支 = `workflow.json` 的 `productionBranch`（缺省 `main`）。
- 做法：`git cherry-pick -x` 逐个拣选 → 在生产分支上跑 `testCmd` → 欠条置 `done` 并写 `backport_applied` 事件。
- **全程持 `.finish.lock`**（与 finish/queue 同锁）：backport 会切换主检出分支并长跑门禁，不持锁的话并发 finish 存在"分支检查通过后 HEAD 被切走、merge 静默落错分支"的窄窗口——现已串行化收口。
- 冲突或门禁红：**回滚生产分支**到拣选前，不留半截；把修复改小后重走。
- 不 push / 不 tag：发布仍是人工授权动作（见 `release.md`）。
- 幂等：补丁已在生产分支上时（`--empty=drop`）跳过该提交，可安全重跑。

## 任务交接（NOTES.md，未完成任务必留痕）

`start` 会在 worktree 根目录自动生成 `NOTES.md` 交接模板。它是 worktree 本地文档，**永不合并进主干**（finish 时自动清除；若已被 `git add -A` 一起提交进分支，finish 也会自动从分支移除）。

- **动手前**：把「目标 / 计划步骤」填进 NOTES.md。
- **会话结束或任务中断前**：把「已完成 / 剩余步骤 / 如何验证 / 已知坑」写全并提交（至少保存）——下一个 agent 靠它续起，避免半成品无人认领。
- **接手在跑任务**：`feature-branch.mjs list` 找到任务 → 进 worktree 读 NOTES.md → 继续开发或补完测试后 finish。
- **确认任务不再要**：在 worktree 内提交删除全部改动说明后直接让负责人清理（`git worktree remove` + 删分支），NOTES.md 里写明放弃原因。

## 约束与例外

- 主目录（基准分支检出）只做只读浏览和合并落点，不直接改代码文件；合并目标分支（本仓 `develop`）上的非源代码文档可直改，其余受保护分支（含发布侧 `main`）连文档也只接受合入。
- 确实需要直接改基准分支的罕见情况（如本工作流自身的配置文件），设环境变量 `AGENTS_ALLOW_BASE_EDIT=1` 后 hook 放行——必须能向用户说明理由。
- 派发并行任务时，尽量按文件归属划分任务（如一个 agent 只动某几个模块目录），从源头减少 rebase 冲突。

## 分支卫生规则（2026-10-02 起，hook 强制）

1. **受保护分支上代码一律不直改**：hook 拦截 Edit/Write 代码文件；合并目标分支（本仓 `develop`）上的非源代码文档可直改，发布侧分支（`main`）连文档也只接受合入。保护清单由 `workflow.json` 的 `baseBranches` 配置。
2. **基准分支上代码必走 worktree，非源代码类文档可直接改**：`.md` / `.markdown` / `.txt` / `.rst` / `.adoc` 等文档扩展名在基准分支直改放行（hook 按扩展名判定，白名单见 `policy.mjs` 的 `DOC_FILE_RE`）；代码与带执行语义的配置（hook/清单 json、bat 等）仍然拦截。
3. **多机同步用 `git pull --rebase`**（或 fetch + rebase）：默认 merge 式 pull 会留下双向合并节点——提交图谱变乱的主要来源。
4. **NOTES.md 永不入库**：`.dockmaster/worktrees/` 整目录已列入 .gitignore，worktree 里 `git add -A` 不会带上它。
5. **hook 注册**：期望片段钉在 `.dockmaster/hosts/claude.json`（ZCode 为 `zcode.json`），`.claude/settings.json` 是**可再生产物**——改注册先改 `.dockmaster/hosts/`，再跑 `node .dockmaster/scripts/host-sync.mjs` 同步。本仓 Claude Code 已注册（PreToolUse Edit/Write matcher → guard-base；ZCode 通道未启用）。合并式同步：目标文件里其他键（env/model/permissions/自定义 hook）一个都不会丢；**引擎遗留的失效条目会被回收**——命令指向 `.dockmaster/hooks/` 下的脚本却不在当前描述里的条目，同步时移除，宿主自己的 hook 不受影响；「悬空的引擎形态 hook」（命令是 `node <相对路径>/hooks/<名字>.mjs` 而脚本已不在盘上，多为引擎 hook 改名 / 搬家后的遗骸）默认不动，要清用 `node .dockmaster/scripts/host-sync.mjs --prune`（只用于写入模式，逐条打印回收了什么；已有仓库升级后跑一次即可）——它的脚本路径可能要到运行时才解析得出，同步时「找不到」不等于「是遗骸」；`node .dockmaster/scripts/host-sync.mjs --check` 由机器门禁兜底，宿主文件漂移会直接判红。

## 移植到其他项目（Porting）

（1.0.0 引擎面与语言无关：descriptor v2 + 技术栈画像 + `init` 子命令 + 引擎锁 + 引擎自测。本节是宿主移植手册。）

本工作流与项目语言无关，唯一依赖是 **Node.js ≥22**（脚本纯 Node 标准库，零第三方依赖）。非 Node / Rust / Python 等项目照搬即可。

### 引擎面清单（整目录复制 + 一键接入）

工作流的全部内容自包含在 `.dockmaster/` 目录中。新宿主整目录复制后用 `init.mjs new` 一条命令接入：

```bash
# 目标项目根（宿主已有一套自己的 .agents/ 也不冲突——引擎住自有命名空间，只投影技能）
cp -r <Dockmaster 母仓>/.dockmaster .
node .dockmaster/scripts/init.mjs new   # 四步闭环：项目面重置为骨架 / 清运行期 / 重建 workflow.json / 注册+投影
node .dockmaster/scripts/init.mjs doctor # 自检（配置/host 漂移/可移植门禁/引擎锁），按提示补 testCmd/protectedPorts
node .dockmaster/scripts/run-tests.mjs   # 引擎自测（node:test，零依赖）
# 非交互（agent 代跑）：new 加 --defaults；要按问答重建 workflow.json 加 --force（自动备份 *.bak）
```

已有 `.dockmaster/` 的宿主改用 `init upgrade --from <Dockmaster 母仓>`：只覆盖 `engine.*`，项目面永不删除。`.claude/` 不需要单独拷贝，由 `host-sync` 从 `.dockmaster/hosts/claude.json` 生成。

引擎锁的基线规则：`init` / `new` / `upgrade` **只补缺、不重签**——锁文件缺失时才生成，已存在时只校验；漂移会被点名并留给 `doctor` 判红，重签只属于显式的 `refresh-lock`（人工确认引擎面改动之后）。`upgrade` 的基线取自引擎源自己的锁：引擎源改过未重签则拒绝升级，而不是把拷贝结果盖成新基线。

只补 hook、连 `AGENTS.md` 都不想要时：`node .dockmaster/scripts/init.mjs --hooks-only`。

`.claude/` 不在拷贝清单里：它就是由 `.dockmaster/hosts/claude.json` 生成的（合并式，已有配置不覆盖）。
这正是设计意图——**`.dockmaster/` 是唯一真源，`.claude/` 忘拷也能随时补回来**。

可选：本机再做一层兜底，让「忘了拷 `.claude`」彻底不致命（一次安装、全项目生效，**属用户级配置，非必需**）：

```bash
node .dockmaster/scripts/host-sync.mjs --install-machine
# 把 .dockmaster/hooks/claude-dispatch.mjs 拷到 ~/.dockmaster/hooks/ 并合并进 ~/.claude/settings.json
# 之后本机任意项目只要带 .dockmaster/ 就受写类工具守卫保护；项目自己注册了 guard 时自动让位（不双跑）
```

`.dockmaster/` 内的分工：

| 路径 | 作用 |
|------|------|
| `.dockmaster/scripts/feature-branch.mjs` | worktree 编排（start / finish / queue / train / backport / list）。脚本自动向上查找 `.git` 定位仓库根，放其他层级也能跑 |
| `.dockmaster/hooks/guard-base.mjs` | 分支守卫 hook（拦基准分支直改、放行 worktree） |
| `.dockmaster/hosts/claude.json` / `zcode.json` / `dsh.json` | 宿主 hook 注册的**真源**；JSON 配置用合并式，DSH 插件型只校验目录。`claude-machine.json` 是机器级兜底片段 |
| `.dockmaster/scripts/host-sync.mjs` | 真源 → 宿主配置文件的合并式同步（`--check` 供门禁、`--install-machine` 装机器级） |
| `.dockmaster/profiles/` / `.dockmaster/project/profiles/` | 技术栈画像（引擎内置 + 项目自有）；init 据此自动补 `layout`/命令 |
| `.dockmaster/engine-manifest.json` | 引擎/项目边界 + 版本 + 可移植门禁配置；`upgrade`/`doctor` 的对账源 |
| `.dockmaster/tests/` | 引擎自测（node:test，零依赖）：`node .dockmaster/scripts/run-tests.mjs` |
| `.dockmaster/workflows/feature-branch.md` | 规约文档 + 本移植手册 |
| `.dockmaster/workflow.json` | 每项目唯一要做的配置（见下） |

### 每项目唯一要做的配置：`.dockmaster/workflow.json`

```json
{
  "baseBranch": "develop",
  "setupCmd": "cmake -S . -B build",
  "testCmd": "cmake --build build && ctest --test-dir build --output-on-failure"
}
```

（本仓实际取值：无 `setupCmd`；`testCmd = "node .dockmaster/project/gate/test-gate.mjs"`；`baseBranches: ["main"]`——以 `.dockmaster/workflow.json` 为准。）

- `baseBranch`：feature 分支的合并目标，写项目实际的活跃开发分支名（本仓为 `develop`；`main` 只接受发布合入）。**未配置时缺省 `develop`（引擎不变量：集成分支固定叫 develop；生产分支 main/master 由 `productionBranch` 管）**——develop 不存在时自动从生产分支（`productionBranch` → `main` → `master`）创建并把主检出切过去；显式配置的其他分支名一律原样尊重、不代建。
- `setupCmd`：start 建好 worktree 后自动执行的环境准备命令（装依赖等，shell 执行），写法与 `testCmd` 相同（字符串 / 数组 / 平台映射）。配置后每个新 worktree 产出即可直接自测，agent 不必自己发现并补装依赖；缺省 = 跳过 setup。setup 失败仅告警不阻断（worktree 已建好，命令可手动重跑）。
- `testCmd`：finish 时在 worktree 内运行的验证命令（shell 执行），支持三种写法：
  - **字符串**——所有平台同一条命令：
    ```json
    "testCmd": "cargo test --all"
    ```
  - **数组**——多条命令按顺序执行，任一失败即中止：
    ```json
    "testCmd": ["cmake --build build", "ctest --test-dir build --output-on-failure"]
    ```
  - **平台映射**——Windows 与 Unix（linux + macOS）各配各的，值为字符串或数组：
    ```json
    "testCmd": {
      "win32": ["scripts\\run_tests.bat", "scripts\\run_unit_tests.bat"],
      "unix":  ["./scripts/run_tests.sh", "./scripts/run_unit_tests.sh"]
    }
    ```
  - 其他语言单命令示例：Rust `cargo test --all`、Python `pytest`。
- 文件缺失 = 无基准分支配置（缺省集成分支 `develop`，缺失时自动从 main/master 创建）且 finish 跳过验证。**建议始终提交此文件**，团队成员行为才一致。

### 可移植描述符 v2：项目形状写进 workflow.json

引擎代码不再假设 node/npm/src/。以下键全部可选，缺省回落 node-ts 画像（零配置即可用于 Node/TS 项目）：

```json
{
  "layout": {
    "codeRoots": ["src/"],
    "testRoots": ["tests/"],
    "docRoots": ["docs/"],
    "codeExts": [".py"],
    "commentSyntax": ["#"]
  },
  "onboardingDocs": ["AGENTS.md"],
  "knownIssuesDoc": "docs/known-issues.md",
  "productPaths": ["src/"],
  "pushReviewNotes": ["项目专属 push 审查红线"],
  "securityScan": { "cmd": "pip-audit -f json", "format": "pip-audit" },
  "ci": { "workflowName": "gate" },
  "engineGuard": {
    "bannedLiterals": ["old-project-name", "8080"],
    "allowlist": [{ "pattern": "OLD_ENV_[A-Z_]+", "note": "永久兼容承诺" }]
  }
}
```

- 不配 `layout`：分级/巡检/端口扫描回落 `src/`、`test/`、`docs/`、TS/JS 扩展、`//` 注释。
- `onboardingDocs` 指向的文件缺失时，prompt 降级为 `reviewNotes` 摘要，不崩。
- `engineGuard` 是可移植门禁的**项目数据**：旧项目名/旧端口只写这里，不写引擎清单。
- 完整键语义与迁移规则见 [`.dockmaster/docs/portability.md`](../docs/portability.md)。

### 初始化/自检/升级命令

```bash
node .dockmaster/scripts/init.mjs init [--defaults] [--force] [--dry-run]
node .dockmaster/scripts/init.mjs migrate [--dry-run]   # 只补缺失键，不覆盖红线
node .dockmaster/scripts/init.mjs profile [--json]      # 只看探测结果
node .dockmaster/scripts/init.mjs doctor [--json]       # error 退出 1，可接 CI
node .dockmaster/scripts/init.mjs upgrade --from <引擎源> [--dry-run]
node .dockmaster/scripts/portability-lint.mjs                 # 引擎项目字面量棘轮
```

### 拷贝后需要手工调整的内容

1. 按项目实际重写 `.dockmaster/project/` 的项目数据；引擎手册（含 `release.md`）保持通用，不写宿主专属内容。
2. 目标项目 AGENTS.md 增补「多 Agent 并行开发约定」章节，项目专属红线（端口/实例/环境）写在这里。
3. `.gitignore` 的编排运行期目录由 `init init` 自动补（托管段），一般无需手改。

### 团队与多机

- `.claude/settings.json` 属于项目级配置，提交进仓库后所有用 Claude Code 的成员自动生效。
  **它由 `.dockmaster/hosts/claude.json` 生成**：改注册改真源再 `host-sync`，不要只手改这个文件（门禁会因漂移判红）。
- 不使用 Claude Code 的成员也能用脚本本体（start/finish/list 纯 git 编排），只是没有 hook 拦截保护。
- 新克隆仓库缺少 `.claude/` 时，`node .dockmaster/scripts/host-sync.mjs` 一条命令补回，不需要手工重建。
