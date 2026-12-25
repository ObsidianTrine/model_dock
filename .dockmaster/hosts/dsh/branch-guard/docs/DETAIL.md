# 分支守卫（agents-branch-guard）

## 它做什么

DSH 会话里执行写类工具（`write` / `edit` / `apply_patch`）之前，先向仓库既有的
`guard-base.mjs` 询问一次裁决；被拒绝时该工具调用直接以失败返回，模型看到的是同一段
`[feature-branch guard]` 提示。

这正是 Claude Code 里由 `.claude/settings.json` 的 `PreToolUse` 完成的事：

```json
{ "matcher": "Edit|Write|MultiEdit|NotebookEdit",
  "hooks": [{ "type": "command", "command": "node .dockmaster/hooks/guard-base.mjs" }] }
```

DSH 没有 hook 脚本协议，等价扩展点是工具注册表的守卫：

| | Claude Code | DSH |
|---|---|---|
| 触发点 | `PreToolUse` hook | `ctx.tools.guard()`（参数解析、审批、`tools/pre-execute` 之后，工具体之前） |
| 入参 | stdin JSON `{tool_name, tool_input}` | `ToolExecution`（`name` / `arguments` / `agent`） |
| 拒绝方式 | 退出码 2 + stderr | 返回 `{ reason, info }` |
| 放行 | 退出码 0 | 返回 `undefined` |
| 同一调用内多次检查 | — | `apply_patch` 的每个文件各查一次 |

## 分支矩阵（由 policy.mjs 决定，本插件不复制）

| 分支 | 代码文件 | 文档（`.md`/`.txt`/`.rst` 等） |
|---|---|---|
| `develop` | 拦截 | 放行 |
| `master` | 拦截 | 拦截（只接受合并） |
| feature 分支 / worktree | 放行 | 放行 |

## 运行时事实

- **找脚本**：先按包内相对位置找 `<repo>/.dockmaster/hooks/guard-base.mjs`，找不到再按会话
  工作目录找 `hookScript`；两处都不存在（例如在别的项目里用 DSH）时放行并只告警一次。
- **相对路径**：用 DSH 的 `workingDirectory` 服务还原绝对路径，与工具自身的解析口径一致。
- **子进程**：优先用宿主自身运行时（Desktop 下即 `DeepSeek Harness.exe` + `ELECTRON_RUN_AS_NODE=1`），
  失败再退回 `PATH` 里的 `node`；单次约 0.15–0.5s（含 2–3 次 `git` 取证）。
- **失败放行**：脚本缺失、超时、被信号杀死等无法判定的情况一律放行并 `logger.warn`，
  与 `guard-base.mjs` 自身「git 失败即放行」的口径一致——守卫是流程约束，不是安全边界。

## 边界（重要）

1. **写类工具可拦截，shell 命令只审计**：`write`/`edit`/`apply_patch` 走 guard-base 拦截；
   `pwsh`/`bash` 送 policy-audit，命中红线只落账、不阻断（与 Claude Code 项目级 Bash hook 一致）。
   因此 shell 里的重定向、`sed -i`、`git checkout` 仍然**不会被拦截**——这是与 Claude Code
   对齐后的既定边界：切分支/改文件由命令完成时，两边都只能审计或事后发现。
2. **逃生口 `AGENTS_ALLOW_BASE_EDIT=1` 属于宿主进程**。模型 shell 里设置该变量不会影响插件，
   因为插件在自己进程的子环境里跑脚本。需要临时绕过时：重启 DSH 前设置该变量，
   或在 Plugins 页禁用本插件。
3. **审计日志**写 `.dockmaster/state/audit/policy.jsonl`（由 hook/审计脚本自己写）：写类工具一次
   一条（blocked/allowed），命令仅在命中红线时记 `would-block`；DSH 侧的告警只进 DSH 日志，
   不额外落盘。
4. 守卫对**所有会话**生效（Host 级插件），包括子代理；子代理的写操作同样会被拦截。
