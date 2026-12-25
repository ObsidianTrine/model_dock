# agents-branch-guard — DSH 分支守卫插件

把 `.claude/settings.json` 里的 PreToolUse hook 语义平移到 DeepSeek Harness：仓库停在
`develop` / `master` 时拦截写类工具调用，逼着改动走 feature worktree（`.dockmaster/workflows/feature-branch.md`）。

- 策略只有一份：仍由 `.dockmaster/hooks/guard-base.mjs`（+ `.dockmaster/scripts/policy.mjs`）裁决，
  本插件只做「DSH 工具调用 → 该脚本的 stdin JSON」与「退出码 → 守卫裁决」的翻译。
- 工具侧对应关系：`write` ↔ `Write`、`edit` ↔ `Edit`、`apply_patch` ↔ 逐文件 `Edit`
  （逐个 `*** Add/Update/Delete File:` / `*** Move to:` 路径送检）。
- **命令类工具与 Claude Code 对齐**：DSH 的 `pwsh`/`bash` 调用送 `.dockmaster/hooks/policy-audit.mjs`
  ——与 Claude Code 项目级 Bash hook 相同的「只审计不拦截」语义：命中红线只写审计账并在宿主
  日志提示一次，命令照常执行；硬拦截仍只在编排器 worker 侧（policy-worker）。

## 安装

在 DSH 里用 Plugins → Add plugin 选本目录，或由会话执行
`plugin_manager install_bundle`（target = 本目录绝对路径）。安装后**新会话**即生效；
重启 DSH 可确保旧的 Host 模块代际被替换。

## 配置（`cordis.patch.yml` 的 config，全部可选）

| 键 | 默认 | 说明 |
|---|---|---|
| `hookScript` | `.dockmaster/hooks/guard-base.mjs` | 相对本仓库根或绝对路径；找不到脚本时守卫放行并告警一次 |
| `tools` | `write, edit, apply_patch, str_replace_editor` | 需要守卫（可拦截）的工具名 |
| `commandTools` | `pwsh, bash` | 需要审计（永不拦截）的命令工具名 |
| `auditScript` | `.dockmaster/hooks/policy-audit.mjs` | 命令审计脚本；找不到时放行并告警一次 |
| `timeoutMs` | `20000` | 单次 hook/审计调用的兜底超时 |

## 逃生口

`guard-base.mjs` 的 `AGENTS_ALLOW_BASE_EDIT=1` 只在
**DSH 宿主进程的环境变量**里才有效——插件里跑的是宿主进程的子进程，不是模型 shell 的环境变量。
所以要么重启 DSH 前设置该变量，要么在 Plugins 里临时禁用本插件。

## 验证

1. 让会话在 `develop` 上写一个 `.py`/`.c++` 文件：调用应以 `[feature-branch guard]` 失败。
2. 写一个 `.md`：`develop` 上放行，`master` 上拦截（与矩阵一致）。
3. 检查 `.dockmaster/state/audit/policy.jsonl`：写类工具记 `guard-base` 的 `blocked/allowed`，
   命令记 `policy-audit` 的 `would-block`（仅命中红线时落账，命令本身仍执行）。
