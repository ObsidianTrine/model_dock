# ModelDock 使用指南

**简体中文** ｜ [English](../en/guide/usage.md)
<!-- i18n-slot：新增语言时在上一行末尾追加链接（如 ｜ [日本語](ja/usage.md)），约定见 .dockmaster/conventions/docs-writing.md -->

> 一句话：把所有 AI harness（Claude Code / ZCode / dsh / Codex / …）的 base_url + key 收进 ModelDock 统一保管，harness 只需指向本地网关一次，此后换供应商、换模型映射都是一条命令、即时生效。

**目录**：[核心概念](#1-三分钟理解核心概念) · [安装与构建](#2-安装与构建) · [首次上手](#3-首次上手推荐路径) · [接管各 harness](#4-接管各-harness-的具体行为) · [日常使用](#5-日常使用) · [Web 控制台](#6-web-控制台) · [还原与卸载](#7-还原与卸载全部可逆) · [元数据自进化](#8-元数据自进化实验特性) · [配置文件速查](#9-配置文件速查modeldock) · [网关与端口](#10-网关与端口) · [故障排查](#11-故障排查)

## 1. 三分钟理解核心概念

```
provider（上游凭据：base_url + key + 模型目录）
   ↓
profile（一条路由：用哪个 provider + 默认模型 + 模型别名映射）
   ↓
harness（每个客户端怎么接入：claude-code / zcode / dsh / codex / opencode / mimo-code / mimo-desktop / workbuddy / generic-env）
```

- **网关模式（默认）**：harness 的配置里只写 `http://127.0.0.1:8687` + 一个本地 token，真实 key 永不出 ModelDock。切换 provider 改的是 ModelDock 的路由，harness 配置零改动。
- **非侵入**：不执行 `attach` 之前，ModelDock 对你现有的 harness 配置**只读不写**；接入/切换等对客户端配置的写盘前自动快照（`config.toml` 自身由锁 + 原子写保护），`detach` / `restore` 随时还原。

## 2. 安装与构建

### 下载独立安装包（无需 Node.js）

从 [Releases](https://github.com/ObsidianTrine/model_dock/releases) 下载对应平台的安装包，各平台形态：

- **Windows**：`modeldock-<版本>-win32-x64-setup.exe` 安装向导（可选路径、自动写入 PATH 和快捷方式、卸载自动还原清理）；免安装用 `modeldock-<版本>-win32-x64.zip` 解压即用。
- **macOS**：`modeldock-<版本>-darwin-<架构>.dmg` 拖拽安装（见下节）；命令行用户用 `.tar.gz` 解压 `chmod +x modeldock && sudo mv modeldock /usr/local/bin/`。
- **Linux**：`modeldock-<版本>-linux-<架构>.tar.gz`，解压后移入 PATH 目录。

所有发布物的 SHA256 见 Release 附带的 `SHA256SUMS`。

### macOS 图形化安装（DMG，要求 macOS 13.0+）

从 [Releases](https://github.com/ObsidianTrine/model_dock/releases) 下载 `modeldock-<版本>-darwin-x64.dmg`（Intel）或 `modeldock-<版本>-darwin-arm64.dmg`（Apple Silicon），双击打开后把 **ModelDock** 拖入 **Applications** 文件夹即完成安装。

- **首次打开**：在「应用程序」中右键 → 打开 → 打开（未公证应用的常规放行方式，只需一次）。若提示「已损坏」，执行一次 `xattr -dr com.apple.quarantine /Applications/ModelDock.app`。
- **日常使用**：双击 ModelDock 自动后台启动网关、以独立应用窗口打开 Web 控制台，并自动安装 `modeldock` 命令行到 `/usr/local/bin`（需要权限时弹一次管理员授权；拒绝过一次不再打扰）。之后在终端可直接使用完整 CLI。关闭控制台窗口后菜单栏托盘常驻，随时从托盘回到控制台；托盘「退出」停止网关。
- **卸载**：把 ModelDock 拖入废纸篓，再执行 `modeldock uninstall`——停止网关并移除命令行入口，**配置与密钥保留**，重装后自动接回；要连配置、密钥一起彻底清除并还原所有客户端，执行 `modeldock uninstall --purge`。

### 从源码构建

```bash
git clone https://github.com/ObsidianTrine/model_dock.git
cd model_dock
npm ci                 # 按 lockfile 安装依赖（与 README 一致）
npm run build          # TypeScript 编译，产物在 dist/
npm link               # 全局注册 modeldock 命令
modeldock --help

# 构建独立可执行文件（当前平台）
npm run build:sea

# 交叉编译指定平台
npm run build:sea -- --target linux-x64
npm run build:sea -- --target darwin-arm64
```

开发模式：`npm run dev -- <命令>`（等价于 tsx 跑源码）。

## 3. 首次上手（推荐路径）

> 想先看完整走一遍？[上手路径走查记录](../archive/onboarding-walkthrough.md)是 2026-10-29 在全新隔离沙箱里按本节（配合 README 快速开始）逐步实测的实录——含每步预期输出与三条易踩的运行态注意事项。

### 方式 A：一条命令向导

```bash
modeldock init
```

向导会依次：检测本机 harness → 列出从 cc-switch / Claude Code / Codex / dsh / ZCode / OpenCode / MiMo Code / WorkBuddy / claude-code-router / Crush / Gemini CLI 发现的现有 provider（勾选导入，key 一并入库）→ 没有可导入的就走预设库添加 → 设默认路由 → 后台启动网关 → 逐个 attach（每步先展示 diff）。`--yes` 跳过所有确认与勾选（导入全部发现项、attach 全部已安装客户端）；**预设库选择与粘贴 key 仍需交互**——非交互环境可先 `modeldock provider add <预设id> --key <key> --yes` 完成这一步再 init。

### 方式 B：从 cc-switch 迁移（本机已有 cc-switch 配置时推荐）

```bash
modeldock import --from cc-switch   # 收编火山/DeepSeek/小米 MiMo 等档案（原库只读）
modeldock profile list              # 看导入结果
modeldock profile use <名字>        # 设默认路由
modeldock gateway start --daemon    # 启动网关（127.0.0.1:8687）
modeldock attach claude-code        # 接管 Claude Code：展示 diff → 确认 → 自动快照
modeldock test                      # 端到端连通性自测
```

迁移完成后**退出 cc-switch（或关掉它的本地代理）**，避免两边同时改 `~/.claude/settings.json`。

`import` 不只认 cc-switch：`--from` 可选 all / cc-switch / claude / dsh / zcode / codex / opencode / mimocode / workbuddy / ccr / crush / gemini——Codex、OpenCode、MiMo Code（与桌面端共用配置）、WorkBuddy、claude-code-router、Crush、Gemini CLI 中转里的上游一并只读收编。one-api / new-api 自建站点的渠道走管理 API 拉取：

```bash
modeldock import --from oneapi --url https://你的站点 --token <系统访问令牌>
```

令牌在 one-api「个人设置 → 系统访问令牌」生成（new-api 同入口）；只导入 OpenAI 兼容 / Anthropic 类型的渠道，Azure、Gemini 原生等 ModelDock 无法直连的渠道会注明原因跳过。

### 方式 C：手动逐个配置

```bash
modeldock provider add                       # 预设库模糊搜索 → 选一个 → 粘贴 key，url 自动填好
modeldock provider add deepseek-anthropic    # 或直接指定预设 id
modeldock profile add my-route --provider deepseek-anthropic --model deepseek-chat \
  --aliases "claude-sonnet-*=deepseek-chat,claude-opus-*=deepseek-reasoner"
modeldock profile use my-route
modeldock gateway start --daemon
modeldock attach claude-code
```

## 4. 接管各 harness 的具体行为

| harness | 命令 | attach 做了什么 | 之后你要做的 |
|---|---|---|---|
| Claude Code | `modeldock attach claude-code [--takeover-models]` | 改 `~/.claude/settings.json` 的 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` 两个值，其余字段不动；`--takeover-models` 可选：把 `DEFAULT_*_MODEL` 映射迁进 profile 并从文件删除 | 重启 Claude Code |
| ZCode | `modeldock attach zcode` | 在 `~/.zcode/v2/provider_config.json` **新增** modeldock provider 条目（热加载，立即生效），不动既有条目；旧版写入 `config.json` 的 `builtin:modeldock` 条目会在接入时自动清理 | 在 ZCode 设置里手动选择一次 ModelDock provider |
| dsh | `modeldock attach dsh [--set-default]` | `~/.dsh/settings.yaml` 新增 modeldock provider（apiKeyEnv 间接引用），token 写进 `.credentials.yaml`；`--set-default` 顺带切 agent-default-model | 重启 dsh |
| Codex | `modeldock attach codex [--set-default]` | 创建/修改 `~/.codex/config.toml` 注册 modeldock provider（wire_api=responses，令牌内联请求头、无需环境变量），并为每条 ModelDock 路由写一份 `[profiles.<id>]` | 加 `--set-default` 切默认 provider（或在 Codex 配置里选 modeldock）；也可用 `codex -p <profile>` 免控制台切换路由 |
| OpenCode | `modeldock attach opencode` | 在 `~/.config/opencode/opencode.json` 新增 `provider.modeldock`（OpenAI 兼容 `/v1`） | 重启 OpenCode |
| MiMo Code | `modeldock attach mimo-code` | 在 `~/.config/mimocode/mimocode.jsonc`（或 `.json`，`MIMOCODE_HOME` 可覆盖）注册 modeldock provider 并按当前路由写入模型声明；支持自动安装（npm `@mimo-ai/cli`） | 重启 MiMo Code，`mimo models` 可验证 |
| WorkBuddy | `modeldock attach workbuddy` | 在 `~/.workbuddy-ai/models.json`（多候选探测）写入当前路由的模型条目数组（UI「添加模型」同款格式），你已有的自定义条目原样保留 | WorkBuddy 运行中会热加载；模型列表未刷新就重启 |
| 任意其他 | `modeldock attach generic-env` 然后 `eval "$(modeldock env)"` | 不写任何文件 | 把 env 输出 source 进 shell |

attach 可重复执行（幂等更新）。查看某个 harness 的 token：`modeldock token <harness>`。

## 5. 日常使用

```bash
modeldock ui                      # ★ 打开本地 Web 控制台（浏览器自动登录）
modeldock profile use <name>      # ★ 切换供应商：网关模式下新请求立即走新路由，harness 不用动
modeldock gateway start --daemon  # 后台启动网关（前台 gateway start 直接跑；--debug 开排障日志）
modeldock gateway stop            # 只停网关进程：托盘图标保留；装过自启则下次登录自动再拉起
modeldock gateway status          # 网关运行与自启服务状态（能检出服务里登记的失效启动路径）
modeldock gateway install         # ★ 开机自启（常驻）：注册系统服务，登录自动拉起、崩溃自动重启
modeldock status                  # 总览：网关 / active profile / 各 harness 指向
modeldock test [profile]          # 连通性自测：key、模型名、流式、延迟一次说清
modeldock doctor                  # 全面体检；--deep 真实请求深检，--fix 自动修复并复核（敏感项逐项确认），--json 机器可读（有异常退出码 1）
modeldock mcp list                # MCP 服务器盘点：各客户端本机配置聚合一览（只读，--json 机器可读）
modeldock gateway log -f          # 实时请求日志（只有元数据，不落 prompt）
modeldock gateway log --harness claude-code
modeldock config export           # 换电脑搬家：导出口令加密配置包（服务/路由/预设/定时，连同 Key）；默认写到 modeldock-config-<日期>-<时间>.msync，用 -o 指定路径
modeldock config import <file>    # 新电脑导入：预览将替换的内容 → 确认 → 自动备份后应用
modeldock sync setup              # 多台电脑自动同步：目标=WebDAV 网盘/本地同步盘，改动自动双向收敛
modeldock sync status             # 同步状态：目标/最近推拉/冲突（sync pause / resume 暂停恢复）
modeldock sync assets             # 文本资产白名单：自建 skills / 全局记忆等目录随同步收敛（assets add <目录> / rm 管理清单）
modeldock update                  # 一键升级：下载 → SHA256 校验 → 替换 → 自动重启网关
```

> 界面语言：输出与报错默认中文，任意命令加 `--lang en` 切英文；也可设环境变量 `MODELRDOCK_LANG=en`，或在 config.toml 写 `language = "en"` 持久生效（后台网关沿用同一语言）。

### 版本更新（一键升级）

```bash
modeldock update --check          # 只看有没有新版（摘要 + 发布页链接），不安装
modeldock update                  # 检查 → 确认 → 下载校验 → 替换 → 自动重启网关（公开仓库匿名即可，无需令牌）
modeldock update --token <令牌>   # 可选：保存 GitHub 访问令牌（fine-grained、Contents 只读；存系统安全存储）——仅更新源为私有仓库时必需，配置后可把匿名限流 60 次/时提到 5000 次/时
modeldock update --clean          # 清理上一版残留（ModelDock.app.old / *.old）
```

发新版后不用再手动下载重装：`modeldock update` 一条命令完成，安装前会校验下载包的 SHA256 完整性（校验名单永走 GitHub 官方，下载大文件可经镜像加速），替换时网关短暂中断、完成后按原状态自动拉起（macOS 从 ModelDock.app 启动的会自动重开应用与托盘）。检查与下载会自动走本机代理：按「环境变量（`HTTPS_PROXY` 等）→ macOS 系统代理设置 → Windows 注册表」动态检测、不写死地址，检测到时命令行会明说代理来源，设 `MODELRDOCK_NO_SYS_PROXY=1` 可禁用。更新源/令牌/镜像记录在 `~/.modeldock/`（config.toml `[update]` 段 + 密钥安全存储；`mirror` 缺省走 gh-proxy → ghfast → 官方直连回退链，置空数组可关闭），详见 `docs/design/design-auto-update.md`。

> 不想敲命令也可以：网关运行中发现新版本时，控制台右下角会弹一条可复制的提醒，顶栏出现琥珀色「可更新 vX.Y.Z」徽标——点开居中更新卡片（版本 / 安装包大小 / 更新说明正文，底部给「在 GitHub 查看完整说明」链接）并一键升级，更新后页面自动重连；升级失败会立即提示原因；不想升级可选「此版本不再提醒」；没有新版本时界面零打扰（手动检查可用 `modeldock update --check` 或 macOS 菜单栏 / Windows 托盘的「检查更新…」——托盘弹窗里是收口后的摘要（首段 + 几条要点 + 共 N 项改动），可直接点「立即更新」就地升级，或点「打开发布页」逐条细看）。网关启动时会自动静默检查一次（24 小时内不重复，失败不打扰）。

### 模型级容灾（同服务商备用模型）

**主力模型额度耗尽，改发同服务商的备用模型**：主模型额度用完时，网关自动改发同服务里你指定的备用模型重试，把额度耗尽兜在同服务内解决。

- **触发时机**：仅额度耗尽类错误（HTTP 402，或 429 且错误体带额度特征）且该服务的备用服务链都走完才触发；**未映射的模型永不触发**——审查、规划等质量敏感角色的模型不会被静默替换。
- **价格保护**：备用模型与主模型单价差双向超过 5%（或查不到单价）时会弹出提醒——确认后仍可保存（CLI 加 `--force`）；不确认则不落盘。config.toml 手编只做形状校验。
- **半开恢复**：熔断 15 分钟到期后不立刻全量切回主力模型——每分钟只放行一个请求试探主力模型，成功即全量恢复，仍缺额度则立即重新熔断 15 分钟；期间其余流量继续走备用模型，不再反复空撞耗尽的上游。

配置（改完热加载即时生效）：`modeldock model fallback <服务id> <主力模型> <备用模型>`（`--list` 查看现有映射，`--rm <主力模型>` 移除）；控制台在「编辑服务」弹层的「模型容灾」块操作。模型 ID 以服务目录为准：`modeldock model list <服务id>` 查看。也可在 config.toml 手写：

```toml
[providers.<服务id>]
model_fallback = { "glm-5.3-flash" = "glm-5.2" }   # 主力模型 → 同服务备用模型
```

字段说明见[配置参考](../reference/config-reference.md)。

## 6. Web 控制台

浏览器打开 `http://127.0.0.1:8687/_modeldock/ui`，或直接：

```bash
modeldock ui
```

![ModelDock Web 控制台](../images/console.png)

**打开页面会自动探测旧配置**：如果本机的 cc-switch / Claude Code / Codex / dsh / ZCode / OpenCode / MiMo Code / WorkBuddy / claude-code-router / Crush / Gemini CLI 里已有 provider 配置，顶部会出现「🧲 检测到旧配置，一键搬进来」横幅——点一下即全部导入（Key 一并安全搬入、原软件不受影响、已导入的自动去重不再提示；点「暂不导入」可隐藏）。

**今日用量徽标**：状态行网关状态旁实时显示「今日 X.XM · $X.XX」——今天经网关消耗的 tokens（输入含缓存 + 输出）与按模型单价折算的估算成本（美元），悬停看请求数与输入 / 输出 / 缓存读 token 明细；当天没有流量就不显示。**点击徽标（或服务卡上的用量徽标）打开用量弹层**：今日 / 7 天 / 30 天窗口切换；全部服务视图按服务列出 tokens / 花费 / 请求数（点服务行可下钻到该服务按模型的明细），服务卡徽标则直达该服务的按模型视图。已删除的服务在历史窗口仍会以原 ID 灰字列出；窗口范围受请求日志保留期限制（默认 30 天）。成本按公开牌价估算：`~/.modeldock/pricing.json` 覆盖优先，其次 models.dev 目录精确命中；私有别名模型名（如 `hs-deepseek-flash-latest`）经家族匹配落同名家族的官方牌价、弹层底部标注「按 X 牌价估算」（私有部署实际计价不同就在 pricing.json 补真实价）；全链查不到才按 $0 计并列名提醒。实际以服务商账单为准。服务卡上的「健康」徽标旁会显示该服务今日的 tokens + 花费（无流量不显示），点击看该服务每个模型的消耗明细。

界面就是三步，**没有任何需要理解的新概念**：

- **① 添加模型服务**：点服务商卡片（DeepSeek / 智谱 GLM / Kimi / 火山方舟 / 小米 MiMo / OpenAI / 更多…），粘贴 API Key，完成。接口地址自动填好、模型列表自动拉取、Key 只保存在本机；附官方文档链接。模型多了可「清空模型」一键清空（两段式确认防误碰）；超长列表先渲染前 200 行，点「显示全部」放开。
- **② 我的服务**：点「应用」即全局切换——所有已接入的客户端立刻用新服务，不用改它们任何配置。每个服务可「测速」「编辑」（改名/改接口地址/换 Key）。
- **③ 接入你的 AI 客户端**：对 Claude Code / ZCode / dsh / Codex / OpenCode / MiMo Code 点「一键接入」——客户端还没装？面板里可直接「安装」（本机没有 Node.js 也能装——自动下载托管运行时并接入，大陆镜像加速；自动执行官方安装命令，或给出手动指引），装完接着接入。弹窗用大白话说明改什么、可还原，确认后自动写入并备份；重启客户端生效。随时可「断开并还原」。其他客户端选「通用环境变量」接入，接入后行内一键复制标准 `ANTHROPIC_*` / `OPENAI_*` 变量，粘贴进任何支持自定义接口地址的客户端即可经网关调用。

页面顶部显示当前使用的服务和模型——「我的服务」列表上方的「正在使用」状态卡是唯一口径（大字服务名 + 模型 + 来源彩徽，右缘写明「下一个切换：服务名」——在用谁、挂了去哪一眼分层），服务卡徽标、手机页与模型列表都跟它一致（人工钉定 > 定时时段 > 默认路由）；定时时段命中但没生效（被钉定、目标下线或熔断）时，定时 pill 会写明原因。第一行是「当前」与「下一个切换」两个下拉：「当前」手动选定即钉定（与服务卡「应用」同效，优先于定时切换的程序自动）；「下一个切换」钉定主服务不可达时切到哪个服务，选「自动 · 服务名」交还程序自动——既没配备用链、也没开「自动备用链」时这里显示「自动 · 无备用服务」，意思就是主服务出问题不会切到任何服务，去服务编辑页的「故障切换顺序」里添加即可。手动钉定的服务故障时仍自动顺延备用服务；**最近请求日志常驻在页面底部**——客户端报错时先来这里看原因；面板按「错误 / 控制台操作 / 全部 / 成功请求」分页签筛选（默认看错误），错误行直接给出改发链摘要与修复建议（上游原始报错收进悬浮提示），每行可复制、整页可一键复制。已添加服务后，「添加模型服务」收起为右下角的悬浮 ＋ 号，点击弹出浮层。顶栏可在「自动 / 暗色 / 亮色」主题间切换（默认暗色，记住选择）；「中文 | EN」一键切换中英文，报错与客户端卡片等服务端提示同步跟随。

两个提效开关：

- **定时切换（⏰）**：按时段自动在服务间切换——比如 DeepSeek 低谷半价时段（00:30–08:30）自动走 DeepSeek、其余时间走主力服务；法定节假日 DeepSeek 全天谷价，加一条「法定节假日」时段全天优先走它。生效日支持每天 / 工作日（周一至五与调休补班日）/ 周末 / 法定节假日，日历按国务院公告自动获取与更新，不用手动维护；支持跨午夜窗口。自动路由整体是一键开关（打开即启用）；设置即改即存，每次请求实时求值，改了时段立即生效，面板还会显示最近的法定节假日。
- **开机自启**：设置页一键注册系统服务（macOS LaunchAgent / Linux systemd 崩溃自动拉起；Windows 注册表 Run 键登录自启），登录自动拉起网关——网关常驻，客户端永不掉线。

自动路由一行的开关里还有两枚与「切备用」有关：「临时故障切备用」=主服务返回 429 限流或 503 不可用时自动改发备用（默认开）——429 触发时网关会**先在原服务原地等一拍重试**（带 `Retry-After` 按其指示等，无头按 1 秒 / 2 秒退避，整条备用链合计最多重试 2 次，`[gateway] rate_limit_retries` 可调，设 0 关闭），重试不过才切备用：瞬时限流就地吸收，运行中任务不再被一次 429 打断；额度耗尽类 429（错误体带额度 / 配额 / 余额 / 欠费特征）不重试、直接切。**连接被对端重置（如请求中途断开报 connection reset）默认也照常切备用**——这类错误偶尔发生在请求已送达之后，存在重复计费的尾部可能；计费敏感可配 `[gateway] failover_on_reset = false` 严格不重放（reset 不再切备用，请求日志留「连接重置(可能已送达)」痕迹可审计），详见配置参考。**「自动备用链」（默认开）=没手动配备用链也能自动切**——主服务连不上、限流或额度耗尽（如 DeepSeek 返回 402 余额不足）时，自动把其他已启用的服务补进切换候选，按定时时段、优先级、实测耗时排序（最多 3 个）；模型名原样透传，换模型请在客户端里换，且自动补入的候选会先按请求模型与服务模型目录对账——已拉取过目录、但目录里没有该模型的服务不再白试（避免切换过去必然报「模型不存在」）。手动配的「故障切换顺序」永远排在自动补尾前面，同样不做切换前的目录预筛；但有一道兜底闸门：触发切换时若**剩余所有候选**的目录都不含当前模型（显式「服务：模型」映射除外），网关不再把请求改发过去吃「模型不存在」，而是把原始 429（含 `Retry-After`）原样交还客户端——多数客户端对 429 自带退避重试，任务得以自愈。另有模型类豁免：上游对请求模型明确回 404 点名不支持（如 `UnsupportedModel`）时，备用链中段也会自动切下一可用服务，无需配置。

**菜单栏 / 托盘常驻**：macOS 菜单栏与 Windows 系统托盘有 ModelDock 常驻图标——打开控制台、在浏览器打开、切服务/模型、接入断开客户端、开关开机自启、打开日志目录；关闭控制台窗口网关照常运行，「退出」停止网关并退出托盘。菜单里的**「轻量模式」**点一下即收起全部 ModelDock 窗口、只留托盘常驻；重新打开控制台（托盘菜单、双击程序或浏览器）会自动退出该状态，菜单勾选实时跟随——有窗口开着就不勾，全部关掉就勾上。

**手机简版控制台（局域网）**：默认关闭。控制台顶部「手机远程」一键开关——主体点一下直接开 / 关，右侧箭头展开 / 收起二维码面板（关闭走面板内「关闭手机远程」按钮）。手机连同一局域网扫码即可打开简版页，查看当前服务与状态、切换服务、调整自动路由（与桌面控制台同款同值，并显示现在实际走哪个服务）；「配置同步」卡片可把口令加密配置包导出到手机存着、再到另一台电脑上传导入，跨网段搬配置不用 U 盘（页面只做密文搬运与预览确认，不显示 Key）；页脚有「常驻到手机桌面」引导——添加到主屏幕后以 ModelDock 图标的独立全屏窗口打开（微信内打开会先提示换到浏览器）。也可手机浏览器直接访问 `http://<本机IP>:8787`。Windows 上安装/更新会自动写入防火墙放行规则（只放行同网段入站，已有规则不打扰）；若仍未放行（附近电脑搜不到本机、手机打不开），卡片会出现**「一键放行」**按钮，点一下、确认一次系统弹窗即可。**仅限可信网络**：手机页走明文 HTTP，同一网络里的其他人可能嗅探到访问内容与令牌，请只在家庭 Wi-Fi、个人热点等可信网络开启，公共 Wi-Fi 等不可信网络请勿使用。也可以在 config.toml 直接开启：

```toml
[lan]
enabled = true
# port = 8787   # 默认 8787，被占用自动顺延
```

简版页只开放状态查看、切换服务、路由调整与配置同步，管理凭据不下发；主网关仍只监听 `127.0.0.1`，不对外开放。

安全：控制台仅本机可访问，**不需要记任何密码**——管理令牌由程序自动生成与保管（`gateway.json`）。`modeldock ui` 打开时自动携带令牌登录（种 7 天 HttpOnly cookie；页面锁定后用「重新登录」凭设备记忆一键恢复）。管理接口（读取与修改，健康检查除外）都校验该凭据——其他网页无法暗中驱动本机网关；`modeldock gateway rotate-token` 可随时轮换令牌、使旧登录全部失效。

### 模型目录（自动获取 + 默认填好 + 随手改）

```bash
modeldock model list                     # 每个模型的输入上下文/最大输出/能力/来源
modeldock model refresh <id>             # 从上游 /v1/models 自动拉取
modeldock model set <provider> <model> --ctx 262144 --max-out 32768   # 手动改元数据
modeldock model set <provider> <model> --cap reasoning,vision         # 手动改能力标记
```

- **视觉**是模型的可选能力：控制台「编辑服务 → 模型表」里上下文 / 最大输出后面有一列勾选，勾上即表示该模型能吃图片；已知的常见视觉模型（GPT / Claude / Gemini / Kimi-K3 / GLM-5.3-Flash 等）会自动勾好，带日期后缀的 id（如 `kimi-k3-260701`）按基名识别。接入 dsh 时会据此声明图片输入模态。
- **上下文 / 最大输出支持单位与常用值快填**：模型表的数字框可直接带单位（`1M`、`128k`、`0.5M`、`8万` 均可，K/M/G 按 1024 进制、万按 1 万），千分位逗号照旧容忍；添加行正下方有一条常用值快捷条（1M / 512K / 256K / 128K / 64K / 32K / 16K / 8K 降序排列，不分上下文与最大输出），光标在哪个数值框，点击就填进哪个。保存落盘仍是纯数字 tokens；整除 1K / 1M 的值在框里以紧凑形式回显（1048576 显示为 `1M`），不整除的保持原数字。
- **显示名**：模型有独立于 ID 的展示名时（厂商返回或预设自带，如「DeepSeek V4 Pro」），编辑 / 添加服务的模型表在模型 ID 下方以小字显示；与 ID 同名或没有时不显示。拉取模型时厂商回了名字的会随「填入所选」一并保存，接入的客户端（dsh / workbuddy 等）模型列表里显示的也是它。
- **推理等级不用配置**：接入 dsh 时按其官方四档（关闭 / 低 / 中 / 高）声明为可用，你在 dsh 里选的思考等级不会再被拒（此前手写模型一律被判「不支持该思考等级」）。

### key 轮换

```bash
modeldock provider set-key <id>          # 隐藏输入；或 --key-env MY_VAR
```

### MCP 服务器盘点（只读）

各 AI 客户端的 MCP（Model Context Protocol）服务器配置散在各自的配置文件里，ModelDock 聚合成一份清单——回答「我到底配了哪些 MCP、各客户端之间是否一致」：

```bash
modeldock mcp list                       # 名称 / 来源客户端 / 类型 / 命令或地址 / 范围
modeldock mcp list --json                # 机器可读
```

- 同一个名字在多个客户端重复出现会**点名提醒**——换命令或换 token 时最容易漏一处。
- 覆盖用户级配置：Claude Code（`~/.claude.json`）、Codex（`~/.codex/config.toml`）、ZCode（`~/.zcode/cli/config.json`，缺省回退 `~/.agents/mcp.json`）、OpenCode（`~/.config/opencode/opencode.json`）；**各仓库工作区配置**（`<repo>/.mcp.json`、`<repo>/.zcode/config.json`）不在盘点范围。
- **环境变量只记名字、绝不收集值**——清单可以放心贴出去排查；配置文件损坏的来源会在清单开头点名提示（不影响其他来源）。

### 多机同步与云端管理（进阶）

多台电脑保持同一份配置：

```bash
modeldock sync setup             # 目标=WebDAV 网盘（坚果云等）或本地同步盘（Google Drive 等），设同步口令
modeldock sync status            # 目标 / 版本 / 最近推拉 / 错误与冲突；sync pause / resume 暂停恢复本机同步
```

- 改动自动双向收敛：新加服务、换 Key、改路由，别的电脑自动跟上；冲突自动保留双方快照，不丢数据。目标已有配置时，新入网的电脑自动收敛到最新；同步状态显示为控制台顶栏的小徽标（正常为「配置同步 · 已开启」，冲突 / 错误 / 暂停会变色提醒，冲突提醒在本机改动成功推送回去后自动消失，鼠标悬浮可看同步目标、版本与最近推拉详情；配置与管理在电脑端命令行）。
- **文本资产同步（可选）**：把自建 skills、全局记忆、AGENTS.md 这类「一个目录」加入白名单，目录内的**文本文件**随同步包跨机收敛——远端有则写入、内容相同则跳过、本机多出的**绝不删除**（改动前自动快照）。`modeldock sync assets add <目录>` 加入（目录须在 home 内）、`sync assets` 查看清单、`sync assets rm <目录>` 移出（不动磁盘文件）。安全边界：`~/.modeldock`（含密钥）与 `node_modules` 永不入包，二进制自动跳过，单文件 ≤512KB、总量 ≤4MB、最多 200 个文件；白名单是每台机器自己的选择，不随包同步。
- 同步口令请妥善保管——遗忘则密文不可恢复。
- **换新电脑**：网盘客户端把文件同步过来只是"运输"，新电脑还需手动跑一次 `modeldock sync setup`（选同一目标、输同一口令）才会接入并自动收敛。完整步骤（前置检查与排错对照表）见 [multi-machine-sync.md](multi-machine-sync.md)。

**同一局域网内换电脑，不用网盘也不用传文件**：旧电脑控制台展开「手机远程」二维码面板，点**「分享配置到附近电脑…」**生成一条链接（10 分钟内有效、被拉取一次即作废）；新电脑控制台在「我的服务」空状态点**「从其他电脑导入…」**粘贴链接，点**「预览」**出服务清单、勾选要导入的服务后应用即完成——默认**追加**（本机现有服务不动，同名/同源服务会标注出来由你决定是否覆盖），也可切「整体替换（迁移）」整包取代；应用前自动快照。链接自带一次性口令，视同密钥、只发给对方本人。

不想用链接也可以走配置包：旧电脑服务卡片点**「导出配置包」**，生成口令保护的加密文件（与 `config export` 命令同一能力），微信 / U 盘传到新电脑，在其「从其他电脑导入…」里选文件、输口令、点**「预览」**勾选要导入的服务后应用（多包可一次多选、逐包输口令合并预览）；新电脑零配置时也能开启「手机远程」——手机扫新电脑的码进手机控制台，把存在手机里的配置包导进去（建议用系统浏览器打开，微信内置浏览器选不了文件；iPhone 上导出的包存在「文件」App →「下载项」）。

**免复制粘贴：附近电脑点选**：新电脑「从其他电脑导入」弹层里点**「搜索附近的电脑…」**，同网络中开启「手机远程」的 ModelDock 电脑自动列出，点选即发起拉取；旧电脑会弹出确认卡（显示对方主机名），点**「允许拉取」**后配置自动送达、在预览里勾选要导入的服务再应用即完成。每张卡片下方标着「端口 · 版本 · 本机」——同一台电脑跑多个实例（生产与开发沙箱）也能一眼分清是谁。发现走本地网络（UDP 广播，不经任何外部服务器）；若路由器开了客户端隔离搜不到，改用上方链接或文件方式；Windows 上若对方机器装了防火墙拦入站，装一次新版（安装/更新会自动放行）或在那台机器的「手机远程」卡点**「一键放行」**即可。

也可以自建云端中枢统一管理多台设备（进阶）：在一台云服务器上部署控制面（一页 runbook 见 [deploy-cloud.md](deploy-cloud.md)），电脑 `modeldock sync enroll --server http://<IP>:18443 --code <配对码>` 入网；浏览器（手机最佳）打开云端地址、粘贴 consoleToken 登录，即可查看所有设备、单台 / 批量切换服务（1 分钟内生效）、生成新设备配对码。入网设备心跳上报各自的服务目录，切换下拉自动列出目标机可用的全部服务。

## 7. 还原与卸载（全部可逆）

```bash
modeldock harness restore claude-code --list   # 列出该 harness 的所有快照
modeldock harness restore claude-code <id>     # 还原到任意快照（还原前也会先快照，可撤销）
modeldock detach claude-code             # 分离 = 还原到 attach 前
modeldock uninstall                      # 卸载程序：停网关 → 移除自启/命令行入口；配置与密钥保留，重装自动接回
modeldock uninstall --purge              # 彻底清除：还原客户端 → 停网关 → 删 ~/.modeldock 与已存密钥
modeldock reset                          # 重置配置：还原客户端 → 停网关 → 删配置与密钥（快照、日志保留）
modeldock reset --deep                   # 清理数据：上面全部 + 删日志、同步状态与本机缓存（快照仍保留）
```

> 菜单栏 / 托盘图标也有「清理数据…」：确认弹窗后等价于执行 `modeldock reset --deep`，清理逻辑与命令行完全同一套。

## 8. 元数据自进化（实验特性）

缺省为确认模式的可选能力：让模型元数据（上下文窗口、能力标签）随实测越用越准——读类对账/沉淀/提案自动跑，花钱的上下文实测转待确认单等人工放行（`true` 全自动、`false` 彻底关）；探针实测过了保鲜期不再静默塌回内置旧值，内置目录过期也能自动发现。一切变更走「提案 → 你批准 → 才固化」，且软件本体行为永不自改（见下方红线）。

### 开关与预算

config.toml 可调档位（整段不写 = 缺省确认模式，读类活动自动跑；显式 `false` 才全关零后台活动）：

```toml
[evolve]
enabled = true                    # 总闸（三态，缺省 confirm）：true=全自动；false=彻底关（ctx 探针零请求跳过留痕、差异检测不跑）
budget_tokens = 200000            # 进化活动独立月预算（tokens，自然月），与探针预算 [probe].budget_tokens 完全分开、互不挤占
ctx_probe_max_runs_per_model = 4  # ctx 探针每模型每月最多调用次数（按上游调用计次，降档重试逐次计）
ctx_probe_max_pad_tokens = 200000 # ctx 探钢单次垫包硬钳：首档垫包超过即不发请求、跳过留痕
```

三道成本闸独立生效：总闸关 = 零请求；月预算耗尽 = 当月停发、次月自动重置；单次垫包超硬钳 = 该次跳过。每次跳过与花费都记入账本、可审计。

### ctx 探针：实证模型真实上下文长度

厂商声明的上下文窗口不一定准。ctx 探针按声明档位发一次 ≈声明值 90% 的大输入（纯填充内容）做实证：通过 → 确认「≥ 声明值」；被拒 → 自动降档重试（1/2 → 1/4 → 1/8 → 1/16，8k 封底）找出实测上界，最多 4 档。

```bash
modeldock provider test <服务id> --probe ctx   # 实证该服务代表模型的上下文档位
```

费用提示：超限请求部分上游可能照常计费，预估花销在运行前确认时回显，不确认就不发。

### 差异提案：内置目录过期自动浮出

开启后每日维护时自动对账「内置表+预设 vs models.dev 目录 vs 本机实测/沉淀」三方元数据，发现冲突或过期即产出结构化提案（字段、旧值、新值、出处、时间）。不重复不骚扰：同一字段已有未决提案、距上次同字段提案不满 14 天、你拒绝过的同类提案、已固化的值——都不再提。

### 审阅与固化：你批准才生效

```bash
modeldock evolve list             # 待审提案一览（空态/沉淀层异常也在这里可见）
modeldock evolve show <提案id>    # 单条详情：diff + 出处
modeldock evolve approve <提案id> # 批准固化
modeldock evolve reject <提案id>  # 拒绝（同类提案不再骚扰）
modeldock evolve prune            # 清理超龄未决提案文件（>90 天）
```

- **批准元数据类**提案 → 写入沉淀层 `~/.modeldock/model-meta.json`（带出处与时间戳；此后探针实测过保鲜期不再塌回内置旧值）。**批准预设修正类**提案（如厂商改了接口地址）→ 经校验写入你的 `presets.json` 覆盖。机器永不直改这两处，一切以你的批准为准。
- 批准随时可回滚：删掉对应条目即塌回内置表；沉淀层文件缺失或损坏按空沉淀处理、零故障降级。
- 控制台「元数据进化」入口当前版本暂隐（如需可视裁决可在 page.ts 恢复），请用 CLI：`modeldock evolve list/approve/reject`，与提案队列同语义同权限。

### 红线：固定核永不自进化

转发、鉴权、容灾判定、熔断阈值、探针判定规则与安全边界属于**固定核**，只随版本发布演进——本引擎没有任何写路径能碰它们，只产出模型元数据与建议。真实流量内容（请求体/响应正文）与密钥**永不出户**：不进采集、不进沉淀层、不进任何 LLM 管道；错误文本入库前一律脱敏。

各键的类型与默认值详见[配置参考](../reference/config-reference.md)的「元数据自进化（evolve）」节。

## 9. 配置文件速查（~/.modeldock/）

每个配置键的类型、默认值与语义，见 **[config.toml 配置参考](../reference/config-reference.md)**（本节只列常用形态）。

```
config.toml    主配置：providers / profiles / harness / adapter_packs / gateway
secrets.json   key 存储（macOS 用系统 Keychain、Windows 用 DPAPI 加密、Linux 用 Secret Service；仅无钥匙环时回退 0600 明文；存量明文启动自动迁移）
sync.json      多机同步状态（同步目标 / 口令缓存 / 云端入网信息，sync 自动维护）
gateway.json   网关运行状态（pid / 实际端口 / admin token，网关自动维护）
backups/       每次写操作的快照（<harness>/<时间戳>-<操作>/，默认滚动保留 20 份，config 的 backup.keep 可调，最小 1）
logs/          网关请求日志（按天 JSONL，只有元数据）
```

`config.toml` 示例（可直接手编，`modeldock config edit` 起编辑器并校验）：

```toml
version = 1
active_profile = "ark-coding"

[providers.ark_coding]
base_url = "https://ark.cn-beijing.volces.com/api/coding"
protocol = "anthropic"            # anthropic | openai
auth_style = "bearer"             # bearer | x-api-key
key_ref = "file:ark_coding"       # 也支持 keychain: <id> / env:<VAR>
proxy = "direct"                  # direct | env | http://127.0.0.1:7890（clash）
model_fallback = { "glm-5.3-flash" = "glm-5.2" }  # 模型级容灾（可选）：主力模型 → 同服务备用模型

[providers.ark_coding.models.deepseek-v4-flash]
display_name = "DeepSeek V4 Flash"
context_window = 131072           # 输入上下文
max_output = 8192                 # 最大输出
capabilities = ["tools", "reasoning"]
source = "preset"                 # preset | fetched | manual

[profiles.ark-coding]
provider = "ark_coding"
default_model = "deepseek-v4-flash"
aliases = { "claude-sonnet-*" = "deepseek-v4-flash", "claude-opus-*" = "glm-5-3" }

[harness.claude-code]
mode = "gateway"
route = "default"                 # 跟随 active_profile；也可钉死为某 profile 名
token = "mdk_..."

# 接入新 harness 的零代码方式（L2 声明式 pack）
[adapter_packs.opencode]
format = "json"                   # json | toml | yaml
config_file = "~/.config/opencode/opencode.json"
upsert = { "$.provider.modeldock.baseURL" = "{base_url}", "$.provider.modeldock.apiKey" = "{token}" }
```

变量模板：`{token}` `{port}` `{base_url}` `{base_url_openai}`。之后 `modeldock attach opencode` 即可接管。

## 10. 网关与端口

- 默认 `127.0.0.1:8687`，仅本机可访问；端口被占用会自动 +1 并打印实际端口（attach 以实际端口写入）。
- 常驻：`modeldock gateway install` 注册开机自启（登录自动拉起 + macOS/Linux 崩溃自动重启；`gateway uninstall` 移除）；`gateway status` 显示自启状态，能检出服务里登记的启动路径已失效（如 nvm 升级后）。
- 国外上游（OpenAI / Anthropic / Gemini…）的预设默认 `proxy = "env"`，读 `HTTPS_PROXY` 环境变量，兼容 clash；国内上游直连。
- 管理端点：`/_modeldock/health` 与数据面 `GET /v1/health` 免鉴权（探活用）；其余管理接口**读写均要求 admin 凭据**（`x-modeldock-admin` 头或 `?token=` 登录种的 cookie，CLI 与 `modeldock ui` 自动携带；令牌存于 gateway.json，`modeldock gateway rotate-token` 可轮换）。浏览器直接访问 `http://127.0.0.1:8687` 会自动跳转到 Web 控制台。

## 11. 故障排查

| 现象 | 处理 |
|---|---|
| harness 报 401 | token 不对：`modeldock status` 核对，重跑 attach；codex 检查 `MODELRDOCK_CODEX_TOKEN` |
| 上游 401/403 | key 失效：`modeldock provider set-key <id>` |
| 上游 404 model | 备用链中段网关已自动切下一可用服务（错误体点名模型不支持时）；链尾仍报错才需处理：`modeldock model refresh <id>` 拉模型，或换 profile |
| 疑似上下文超限 | `modeldock model list` 看该模型 ctx；换长上下文模型 |
| 网关挂了 harness 全断 | 已装自启服务（`gateway install`）会自动拉起；否则 `modeldock gateway start --daemon`，应急 `modeldock detach <harness>` 立即回到直连 |
| ZCode 没走网关 | attach 只注册了 provider，还需在 ZCode 设置里选择它（一次性） |
| 配置改坏了 | `modeldock config edit` 或 `modeldock harness restore <harness>` |
| 升级后客户端全部连不上 | 网关多半没起来：`modeldock gateway status` 确认，未运行就 `modeldock gateway start --daemon`；仍失败排查杀毒软件是否隔离了 modeldock 程序（恢复或加白名单后重试） |
| 改了 key / 切了服务，请求还是旧行为 | 改动热加载即时生效；经系统钥匙环改的 key 最长约 1 分钟自动跟上；急用可重启网关（`gateway stop` → `gateway start --daemon`） |
| 钉定某服务后客户端报 404 | 多半是该服务接口地址缺对应协议端点（如只填了 OpenAI 地址，Anthropic 类请求无落点）：「编辑服务」补全接口地址后重试，`modeldock doctor` 可辅助检查 |
| 开机自启失效（升级 Node / nvm 换版本后） | `modeldock gateway status` 会点名失效的启动路径，重跑 `modeldock gateway install` 即修复 |
| 接入后客户端行为没变 | 多数客户端要重启才重读配置（各客户端见 §4 表末列）；ZCode 还需在其设置里选一次 ModelDock |

`modeldock doctor` 体检覆盖：配置解析、网关与端口（被占时点名占用进程）、上游可达、各客户端指向、密钥库（钥匙环故障与未配密钥分开提示、跨机密文引用点名）、开机自启有效性、日志体积与磁盘余量、网关版本漂移（升级后忘重启）等，异常项给可操作修复建议。`--deep` 对当前服务发真实请求深检（认证与模型名核对）；`--fix` 分级修复（安全项自动、敏感项确认、决策项只报告）并在执行后自动复核，存在异常项时退出码为 1——脚本与 CI 可直接判断。

体检里另含 **Agent 配置安检**（只读、不自动改动，是否调整由你决定）：

- MCP 启动命令是「下载内容管道进 shell/解释器」（`curl … | bash`、`irm … | iex`、`bash -c "$(curl …)"`）→ **警告点名**——这类命令每次启动都在执行远端内容，源头被篡改就会直接进本机；建议固定版本安装。
- MCP 环境变量带**明文凭据**、客户端以**独立直连**运行（上游 key 明文写在其配置文件）→ 提示泄漏面：只点名服务器与变量名，**值绝不显示**；泄露或换机时先 `modeldock provider set-key` 轮换。
- 同名 MCP 服务器在多处重复配置 → 提醒换 key / 改命令时容易漏一处（对照 `modeldock mcp list`）。

以上照做仍无解？欢迎到 [Discussions](https://github.com/ObsidianTrine/model_dock/discussions) 提问交流——附上 `modeldock status`、`modeldock doctor` 与请求日志（`modeldock gateway log`，只记元数据不含对话内容）的输出，定位更快。
