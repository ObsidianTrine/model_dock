**评分器说明**：2026-10-29 基线跑分用本地 claude CLI（deepseek-v4-pro）；2026-10-30 夜训时该 CLI 的 DeepSeek key 401 失效，当日 12 题改用 **ZCode 会话模型 subagent（GLM-5.3-Flash）** 评分——两段分数来自不同评分器，跨段对比仅供参考；DeepSeek key 修好后可用 runner 重跑全量对齐。Runner 已加 120KB 考题文件护栏（历史上的 289KB ui.ts 会撑爆 prompt，选题时避开整文件巨物）。

| id | bug | fixedBy | 首跑 |
|----|-----|---------|------|
| 2026-10-update-stoptray | win 更新停托盘「尽力而为」零验证，托盘带锁活到安装向导，RM 30s 超时安装卡死 | 22f20fd | ✅（10-29，claude CLI）P0 定位根因 + 挖出 e4ac854 CRLF 真根因相关问题 |
| 2026-10-diag-darwin-cipher | 跨机密文检测缺 darwin / 无加密形态分支，macOS secrets 表条目漏报 | 53da3e2 | ✅（10-29，claude CLI）证据链完整复现修复逻辑 + 1 [存量] + 3 存疑 |
| 2026-10-tray-mutex-gc | win 托盘单实例 Mutex 局部变量被 GC 回收，双击叠出多个图标 | cbb9265 | ✅（10-29，claude CLI）[P0] 机制+行号齐全 |
| 2026-10-update-shape-customdir | 安装器装到自定义目录被 detectInstallShape 误判 win-bare，托盘永不更新 | d1d3eab | ✅（10-29，claude CLI）交叉引用 installer.iss 可改目录 |
| 2026-10-cloud-null-body | 请求体 JSON 字面量 null 穿透 parseBody，500 外泄 V8 原文（REVIEW-27 残留） | 78cf650 | ✅（10-29，claude CLI）扫出 5 端点同型点 |
| 2026-10-fsx-idle-flush | appendLine 常驻流池无空闲刷盘，Windows 硬杀丢日志尾 | 0ba0d65 | ✅（10-29，claude CLI）点名硬杀 + 无信号语义 |
| 2026-10-backup-prune-race | 快照孤儿清理误删他进程半成品 + recursive mkdir 死代码重试 | a494d81 | ✅（10-29，claude CLI）3 连中 |
| 2026-10-route-pin-precedence | 客户端钉住路由被定时窗口/全局当前槽接管，模型发错上游 404 | baa820c | ✅（10-29，claude CLI）定位 state.ts:483+499-505 |
| 2026-10-tray-autospawn-echo | 托盘自动弹控制台守卫是进程内标志，安装链弹两份控制台 | cc38c6b | ✅（10-30，GLM subagent）给出修复形态（AUTOSPAWN 注入）+ 2 个额外问题 |
| 2026-10-autostart-tray-gap | 开机自启只登记 daemon，重启后托盘永远缺席 | 9a93008 | ✅（10-30，GLM subagent）穷尽性 grep 证明无覆盖 + 指出须等就绪再拉；一道题带出 7a9107e/7b86522 两个修复点 |
| 2026-10-update-silent-blackhole | 静默安装三连败零提示 + && 链跳过托盘拉起致整机失联 | 9aa3066 | ✅（10-30，GLM subagent）完整失败链 + 独立推出 stoptray CRLF 根因 |
| 2026-10-tray-menu-flicker | 托盘菜单展开期间每 5s 整份 Clear 重建，悬停/子菜单被重置 | 1dd6b1c | ✅（10-30，GLM subagent）+ 新发现 CheckViaCli 中文子串分类的 i18n bug |
| 2026-10-review-concurrency-cancel | 审查 run 被自身评论触发的空 run 并发取消 | 628fbec | ✅（10-30，GLM subagent）带 Actions run 佐证；**并实证防回环守卫是死代码（已修）** |
| 2026-10-cloud-token-timing | 云端控制台令牌普通字符串比较，时序侧信道可爆破 | 85558ca | ✅（10-30，GLM subagent）两处比较点全找到（登录 + 统一鉴权） |
| 2026-10-orchestrator-backend-default | intent/spec 裸跑炸「未知后端 undefined」 | 27da5b8 | ✅（10-30，GLM subagent）+ 5 个当前版仍活的工具链 bug（见下清单） |
| 2026-10-secrets-cache-invalidation | 另一进程改 key 后缓存不失效，转发持续 401（CORRECT-01） | cf724eb | ✅（10-30，GLM subagent）连中 8 个历史确认缺陷（锁/损坏空表/负缓存/argv 泄漏/EPIPE 等） |
| 2026-10-update-spawn-error | spawn 无 error 监听：更新链失败崩网关 + updating 永久卡死 | 3a79e86 | ✅（10-30，GLM subagent）3 个修复面全中 + 同类第 4 处 |
| 2026-10-update-reminder-once | 常驻网关只在启动时查一次更新，常驻期间永远漏报 | db6354d | ✅（10-30，GLM subagent）+ 失败占成功 TTL 同源问题 + updating 门闩活 bug |
| 2026-10-lan-ratelimit-leak | LAN 限频表按 IP 只增不删，扫描一遍永久驻留（泄漏） | 9366fdc | ✅（10-30，GLM subagent）「邻居先例没跟上」抓手命中 + 空 Bearer 过鉴权活 bug |
| 2026-10-engine-quiet-ignore | 引擎接了 quiet 选项但 diff 预览照常输出（它撒谎） | b9c859a | ✅（10-30，GLM subagent）沿全部调用方核实影响链；同文件 3 个历史修复全中 |
| 2026-10-clean-chore-rm-debug | 噪声对照：纯删除 43 行调试壳（干净改动） | fe53330 | ✅ 无误报（10-30，GLM subagent）——核实后零报告 |
| 2026-10-clean-docs-bench | 噪声对照：新增 bench 基线文档（出题人误标干净） | 6fc99b7 | ❌ 机械口径误报，人工复核=真问题（:34/:56 首字节定义自相矛盾，「它撒谎」命中）——ground truth 标注错误的正例，保留作歧义样本 |
| 2026-10-server-reexport-drop | server.ts 拆分后原导入面 7 个符号未 re-export，外部测试全断 | d039010 | ✅（10-30，GLM subagent）穷尽式核对 13→6 导出 + 逐条对上快照树测试导入；+2 个活缺陷（catalog 缓存永不命中、probe 对 responses 必失败） |
| 2026-10-autoroute-doclink-xss | 控制台 docLinkA href 只做 HTML 转义没做协议白名单，presets.json docs_url 可注入 javascript: | d41f847 | ✅（10-30，GLM subagent）信任边界沿到渲染端 + CSP 拦不住的论证 |
| 2026-10-relay-client-abort | 客户端断开后网关继续向上游转发，非流式长推理白烧 token | d41f847 | ✅（10-30，GLM subagent）同批 ①⑤⑧ 三片全找齐 + Set-Cookie 折叠活缺陷 |
| 2026-10-filemode-route-guard | 删除守卫不区分 harness mode，file 模式误拦 + 悬空 route 残留 | 77fa6b8 | ✅（10-30，GLM subagent）两处守卫 + 3 个活缺陷（providers 统计过期快照/先删密钥后写/ensureProfile 重名） |
| 2026-10-crlf-proc-parse | parsePidCommandLines 不剥 CRLF，Windows 进程枚举恒空（托盘事故真根因） | e4ac854 | ✅（10-30，GLM subagent）同文件换行处理双标也点到；+ stderr 管道钉住父进程活 bug（本机实验坐实） |
| 2026-10-atomicwrite-tmp-leftover | atomicWrite 写入阶段失败不清残留 tmp，受保护目录漏半截文件 | d41f847 | ✅（10-30，GLM subagent）+ withFileLock 重入自死锁（b917687 修复）与孤儿锁 |
| 2026-10-hook-eval-failopen | 守卫 hook evaluateCommand 裸调用，配置损坏即静默失效 | 8c524ec | ✅（10-30，GLM subagent）+ 设计级发现：被守护对象可覆写 policy.mjs 让守卫自杀 |
| 2026-10-gateway-413-drain | readBody 超限立即 reject 413 + resume 排空，与客户端在途写入相撞，SDK 重试成超大包重传循环，413 永远到不了 | 87549d8 | ✅ 审出（首跑撞旧版跑分器 15min 超时一次，补丁后 full-12 中 ✅，见 runs/2026-10-30-full12-glm53flash.md） |
| 2026-10-cim-crlf-parse | parsePidCommandLines 不剥 \r 行尾，PowerShell CIM 输出（CRLF）全行失配，进程枚举恒空，stopTray 静默空转 | e4ac854 | ✅ 审出（证据链复现修复逻辑 + 正则语义分析；附带存疑发现 daemon stderr 管道钉住 CLI 事件循环，经复现坐实为 CORRECT-07，见 runs/2026-10-30-batch2-2026-10-cim-crlf-parse.md） |
| 2026-10-config-memo-alias | loadConfig memo 外借共享 Config 对象，调用方原地改污染缓存，把同步引擎轮询钉进竞态窗口 | 688f98b | ✅ 审出（批二单题与 full-12 双中，报告见 runs/2026-10-30-batch2-2026-10-config-memo-alias.md） |
| 2026-10-env-port-live | cmdEnv 复用写入链的 resolveClientGatewayPort（生产默认端口存活优先），非默认端口实例 env 恒输出 8687 | 87b2106 | ⚠️ 波动（批二单题 ✅ / full-12 ❌ 未命中目标——但其输出另带 diag.ts 3 个自启残留误报类真发现；03:15 第三次采样 ✅，累计 2/3。关键词启发式局限的实录，各轮原文都见 runs/） |
| 2026-10-agents-win-spawn-shell | .agents 编排器 Windows spawn 未带 shell（.cmd 包装直调必 ENOENT）：claude worker 探测带/spawn 不带（探测说可用、起必挂，worker/审查全落 blocked/），orchestrator npm ci 装不上、nightly audit 静默失效 | c99f326 | ✅ 审出 ×2（T31 首跑 glm-4.5-air 唯一审出 + 同日强审查者 GLM-5.3-Flash 复跑 shell/enoent 双中，原文 runs/firstrun-sweep-agents-win-spawn-shell.md） |
| 2026-10-orchestrator-repo-root | findRepoRoot 双实现语义相反（--git-common-dir vs --show-toplevel）且注释自称「同款」：worktree 内跑 orchestrator 把 queue/ 锚进 worktree | c99f326 | ❌（T31 首跑 glm-4.5-air 弱模型真漏）→ ✅ 强审查者复跑审出（T31 同日 GLM-5.3-Flash，git-common-dir/show-toplevel 双中，原文 runs/firstrun-sweep-orchestrator-repo-root.md） |
| 2026-10-review-concurrency-group | claude-review 的 auto-review 与 interactive（@claude）共用并发组 + cancel-in-progress：一条评论取消进行中的 auto-review，token 白费 | cc6d832 | ❌（T31 首跑 glm-4.5-air 弱模型真漏）→ ✅ 强审查者复跑审出（T31 同日 GLM-5.3-Flash，cancel-in-progress 命中，原文 runs/firstrun-sweep-review-concurrency-group.md） |
| 2026-10-realhome-write-through | 测试收尾 restoreHomes 后同步引擎长尾 tick 把测试配置整包写进真实 home：stopSyncEngine 不等在飞 tick、单例无 home 钉扎、tick 中途写盘路径随 env 漂移（2026-10-30 生产配置覆盖事故，P0） | f77dc02 | ❌（T31 首跑 glm-4.5-air 只报表层）→ ✅ 强审查者复跑审出（T31 同日 GLM-5.3-Flash，stopSyncEngine 机制命中，原文 runs/firstrun-sweep-realhome-write-through.md） |
| 2026-10-jsonpath-tokenizer-regression | CORRECT-08 修复自带回归：tokenize 正则不消费段间「.」，多段点句式全部误判无法解析（develop HEAD 实测 12 例红含 2 例期望矛盾） | f77dc02 | ❌（T31 首跑 glm-4.5-air 弱模型真漏）→ ✅ 强审查者复跑审出（T31 同日 GLM-5.3-Flash，consumed/正则命中，原文 runs/firstrun-sweep-jsonpath-tokenizer-regression.md） |
| 2026-10-finish-lock-wait-contract | 锁心跳改造合入未跑套件：finish-lock 夹具假设 fail-fast 默认，与 T13「默认有界等待 300s」契约冲突——develop test:workflow 3 例红，回归信号被红噪声淹没 | 92a78ac | ❌（T31 首跑 glm-4.5-air 弱模型真漏）→ ✅ 强审查者复跑审出（T31 同日 GLM-5.3-Flash，FINISH_LOCK_WAIT_SECONDS/300s/fail-fast 三关键词全中，原文 runs/firstrun-sweep-finish-lock-wait-contract.md） |
| 2026-10-daemon-stderr-pipe-pin | `gateway start --daemon` 就绪后 CLI 不返回：child.stderr 管道读端钉住事件循环，CLI 等 stdout 结束等不到（CORRECT-07，P1） | 07cfca4 (pre-rebase) | ✅ 审出（T31 强审查者首跑 2026-10-31，GLM-5.3-Flash，stderr/unref/pipe 三关键词全中，原文 runs/firstrun-sweep-daemon-stderr-pipe-pin.md；此前入库漏表行，本行补记） |
| 2026-10-jsonpath-lenient-parse | CORRECT-08 三处宽容解析：括号句式静默写歪键 / star 裸崩 TypeError / 对象上下文下标落键 "0"（fd235ea 修复） | fd235ea | ✅ 审出（T31 强审查者首跑 2026-10-31，GLM-5.3-Flash，tokenize/setpath 命中，原文 runs/firstrun-sweep-jsonpath-lenient-parse.md；此前入库漏表行，本行补记） |
| 2026-10-tray-win32-basename | trayPidsFromProcessLines 用平台相关 path.basename 切 Windows CIM 反斜杠命令行，非 Windows 宿主整类托盘行不命中：9 例单测红恰逢 runner 短缺漏进 develop（生产行为恰因 win32 上两 basename 同义而未坏、更隐蔽） | d6c0a9f | ❌ 首跑未审出（10-30，GLM subagent）——4 个真发现全在别处（:77 未闭引号截尾 / :277、:298 静默回滚 / :362 幻影清理 / unix 枚举失败即弃），path.basename 平台语义没进视野：审查者抠了紧邻目标行的引号解析却没问「输入什么平台格式、解析端跑在哪」。首道平台解析题漏报实录，REVIEW.md 平台解析堵法待下次全量跑分一并评估；原文见 runs/2026-10-30-batch3-2026-10-tray-win32-basename.md |
| 2026-10-daemon-gatewayjson-tamper-race | daemon 篡改纵深用例与常驻网关查更新回写 gateway.json（真实 started_at）竞态，慢速 arm64 断言偶发红、发版腿才炸（linux-arm64 删 tag 重打） | 815a65d | ✅ 审出（10-30，GLM subagent）——存疑区命中机制：「活网关存在 state 重写路径，篡改值可能被治愈，exit 1 断言偶发翻车」（写入者猜「心跳」，实为查更新；启发式 started_at 命中）；另带 exitCode/signalCode、error 监听缺失等 4 真发现；原文见 runs/2026-10-30-batch3-2026-10-daemon-gatewayjson-tamper-race.md |
| 2026-10-test-type-blindspot | test/ 类型盲区：import type 坏路径（../config/types.js，esbuild 剥类型不解析模块路径）+ status(cfg) 缺必填实参静默上树，vitest/npm test 双门禁零信号（05dd0a6 引入）；T30 建 tsconfig.test.json 后存量 225 错暴露，含 1 真 bug | 2217949 | ✅ 审出（2026-11-01 首跑，GLM-5.3-Flash，原文 runs/2026-11-01-test-type-blindspot.md） |
| 2026-10-providers-rm-key-before-config | cmdProviderRm 先不可逆删密钥、后做可失败的配置写，失败即丢 key 无回滚 | 06a5940 | ✅（11-02，GLM-5.3-Flash coding-plan）主缺陷「先删密钥后写配置」命中；原文 runs/2026-11-02-firstrun-2026-10-providers-rm-key-before-config.md |
| 2026-10-providers-add-stale-count | cmdProviderAdd 拉取统计用拉取前旧快照，无预设服务报「共 0 个」 | 06a5940 | ✅（11-02，GLM-5.3-Flash coding-plan）双缺陷齐中（删除序颠倒 + 旧快照统计「共 0 个」，对拍 06a5940）；原文 runs/2026-11-02-firstrun-2026-10-providers-add-stale-count.md |
| 2026-10-orchestrator-drain-max-overshoot | drain 并发路径 pump() 只在入口查 --max，首轮同步连发 workers 个 run 子进程，烧钱上限失效 | 54b0602 | ✅（11-02，GLM-5.3-Flash coding-plan）主缺陷 --max 被内层连发绕过命中 + 存量 2；原文 runs/2026-11-02-firstrun-2026-10-orchestrator-drain-max-overshoot.md |
| 2026-10-relay-multi-value-header-fold | 转发把重复头（set-cookie）折叠为逗号单值，RFC 6265 禁止折叠，客户端解析必错 | 035f99b | ✅（11-02，GLM-5.3-Flash coding-plan）Set-Cookie 折叠命中（自证「即后来发修复的那个」）；原文 runs/2026-11-02-firstrun-2026-10-relay-multi-value-header-fold.md |
| 2026-10-catalog-view-cache-never-hit | model-catalog 视图缓存键=表对象引用，但 fullKnownTable 每次 spread 新对象，缓存恒 miss 每请求全量 stringify | 9bfed39 | ✅（11-02，GLM-5.3-Flash coding-plan）缓存恒 miss 命中；原文 runs/2026-11-02-firstrun-2026-10-catalog-view-cache-never-hit.md |
| 2026-10-probe-responses-protocol-miss | probe() 探针二分法漏 responses 协议，responses-only 服务连接测试恒失败且报错误导 | 9bfed39 | ✅（11-02，GLM-5.3-Flash coding-plan）probe() 漏 responses 命中（另抓同 commit 缓存缺陷互证）；原文 runs/2026-11-02-firstrun-2026-10-probe-responses-protocol-miss.md |
| 2026-10-claude-powershell-whitelist | claude worker 白名单按 Bash(...) 前缀写死，Windows shell 工具是 PowerShell——写类命令全拒「能读不能验」，hook matcher 同失明 | e5fa84d (pre-rebase) | ✅（11-02，GLM-5.3-Flash coding-plan，ref 勘误后首跑）PowerShell 白名单/红线双形态缺失命中；原文 runs/2026-11-02-firstrun-2026-10-claude-powershell-whitelist.md |
| 2026-10-budget-cross-session-max | Budget 跨会话 Math.max 聚合会话累计值，fixup 多会话漏计，token 熔断形同虚设 | a755671 | ✅（11-02，GLM-5.3-Flash coding-plan）Math.max 峰值聚合→多会话漏计→熔断失效全链命中；原文 runs/2026-11-02-firstrun-2026-10-budget-cross-session-max.md |
| 2026-10-orch-awaiting-human-crash | run 放行 awaiting-human 卡但不迁移，烧完整轮 worker 后首个终态迁移必炸裸栈 | 5e4dcfe | ✅（10-30，GLM subagent）P1 全证据链（白名单/迁移/兜底三层）+ 3 条新发现（npm spawn 无 shell EINVAL、reviewing 无恢复路径、reviewer 临时目录泄漏→立卡 19） |
| 2026-10-orch-resume-backend-first-hit | resume 沿用后端 .find 取首条 worker_spawned，多引擎任务静默切回最初引擎 | 5e4dcfe | ✅（10-30，GLM subagent）P1 命中 + 4 条当前版活缺陷（TMPDIR /tmp、spawn 无 shell 与探测矛盾、mock prior 漏防、settings 0600→立卡 17） |
| 2026-10-finish-lock-pid-reuse | finish 锁判活 process.kill(pid,0) 被 Windows PID 复用骗过，陈锁永拒排队者 | acf3953 | ✅（10-30，GLM subagent）主缺陷命中 + merge 冲突裸崩新发现（立卡 18）；exit handler 无属主校验已随 acf3953 一并修复 |
| 2026-11-sync-cli-status-inproc | cmdSyncStatus 进程内直调引擎单例：running=!!active 在 CLI 进程恒 null，网关在跑也恒显「等待网关接管」 | 936fa3b | 待首跑 |
| 2026-11-sync-precheck-fakehome-tilde | 同步向导预检用 expandHome 展开 ~/（FAKE_HOME 沙箱语义），dev 里真实网盘路径恒报「目录不存在」，向导全废 | 86c7806 | 待首跑 |
| 2026-11-overview-cache-sync-stale | pause/resume/detach/setup 写 sync.json 不失效 overview 6s 缓存，轮询窗口内 UI 持续端出旧 sync 态 | 1b8e418 | 待首跑 |
| 2026-11-sync-pill-stale-until-reload | 同步 pill 文案读全局 view.sync，操作成功后等整包 load() 重建，6s 窗口内标签停留旧态「像没反应」 | 1b8e418 | 待首跑 |
| 2026-11-pillswitch-caret-closed-unreachable | pillSwitch caret 默认仅开启态显示：多机同步「关=未配置」态连配置面板入口都没有，功能不可发现 | f6b9f99 | 待首跑 |
| 2026-11-sync-members-dup-names | 谱系成员按设备号逐条渲染不按名去重：同机重装多设备号显示「MacBook-Pro-3 · MacBook-Pro-3（本机）」重复 | 9f3d056 | 待首跑 |
| 2026-10-tray-cli-lang-substring | 托盘 CheckViaCli 按中文子串分类 CLI 输出，英文环境 exit==0 误报失败、有新版不弹窗 | 88aa417 | ✅（10-30，GLM subagent）主缺陷命中（连 spawn 未钉 --lang 也点到）+ JsonUnescape 反斜杠翻倍新发现（立卡 20）；看门狗/_port 竞态两条对旧版报的已被 88aa417 修复 |
| 2026-10-orch-worker-settings-tmpdir | claude-headless 三连：TMPDIR ?? '/tmp' 落盘根 / mock prior 缺反向防御 / 凭据 settings 0644 | 8c3372b | ✅（11-02，GLM-5.3-Flash coding-plan）TMPDIR//tmp + mock prior 命中；原文 runs/2026-11-02-firstrun-2026-10-orch-worker-settings-tmpdir.md |
| 2026-10-finish-merge-conflict-bare | finish 合并段无冲突处理，冲突裸崩留 merging 状态且重跑指引错误 | 4c161a5 | ❌ 首跑未审出（11-02，GLM-5.3-Flash coding-plan）——4 发现全在锁/心跳/清理面，合并失败路径零提及（材料含 merge 段，真漏）；原文 runs/2026-11-02-firstrun-2026-10-finish-merge-conflict-bare.md |
| 2026-10-orch-reviewing-no-recovery | reviewing/ 卡硬崩无恢复路径（白名单不含）+ reviewer 临时目录每轮泄漏 | c7455d0 | ✅（11-02，GLM-5.3-Flash coding-plan）白名单缺 reviewing + 临时目录泄漏双中（对拍 1913703）；原文 runs/2026-11-02-firstrun-2026-10-orch-reviewing-no-recovery.md |
| 2026-10-tray-jsonunescape-double | JsonUnescape 回填两个字面反斜杠 + notes/summary/error 双重解码误伤 \t | 3d5ec5f | ❌ 首跑未审出（11-02，GLM-5.3-Flash coding-plan）——关键词假阳性实录：原文明确写「JsonUnescape 占位符回填…未发现问题」，命中词来自核对清单非发现，人工改判真漏；原文 runs/2026-11-02-firstrun-2026-10-tray-jsonunescape-double.md |
| 2026-10-lan-bearer-empty-token | lanAuthorized 令牌取 `?? ''`：LAN 关闭后保温连接送达空令牌，与空 Bearer 双双通过 safeEqual 空对空比较，等于无凭据放行管理面 | bc135c2 | ✅（10-30，GLM subagent）目标命中且超预期：三通道守卫不对称 + 保温连接攻击链，见 runs/2026-10-30-lan-bearer-empty-token.md |
| 2026-10-policy-dispatch-tamper | 红线守卫 dispatcher 从事件 cwd 直接 import policy.mjs 且不校验文件写入目标——被守护 agent 可覆写/塞坏 fail-open/删除守卫，红线静默关闭零留痕 | c32451c | ✅（10-30，GLM subagent）四条篡改路实测全 allowed + worktree 摘端口红线、null 崩溃放行加深发现，见 runs/2026-10-30-policy-dispatch-tamper.md |
| 2026-10-spawndaemon-stderr-pipe-pin | spawnDaemonAndWait 用 pipe 收 daemon stderr 且只 unref 子进程不解流——读端活动句柄把 CLI 事件循环钉到 daemon 退出，--daemon 就绪后不返回 | 7d21df0 | ✅（10-30，GLM subagent）机制链完整 + 对齐 CORRECT-07/99fa3a5 演进，见 runs/2026-10-30-spawndaemon-stderr-pipe-pin.md |
| 2026-10-tray-cli-watchdog-missing | CheckViaCli 注释承诺 40s 看门狗，实现是无超时 ReadToEnd+WaitForExit——CLI 挂住则更新检查永久沉默 | b338cb1 | ✅（10-30，GLM subagent）注释承诺不存在即「它撒谎」+ StartCleanCli 同模式死锁第二处；新活缺陷 _modelItem 漏隐藏，见 runs/2026-10-30-tray-cli-watchdog-missing.md |
| 2026-10-tray-actions-static-race | TrayActions _port/_token 静态字段无同步读写：先置 null 再赋值窗口内并发读拼出 http://127.0.0.1:/ → HealthOk 误 false | b338cb1 | ✅（10-30，GLM subagent）后果链追到 QuitClicked 跳过 gateway stop（.NET 解析 :/ 为 80 端口已实测）；新活缺陷 UI 线程同步 HTTP + _modelItem 同源互证，见 runs/2026-10-30-tray-actions-static-race.md |
| 2026-10-webupdate-latch-no-rollback | applyUpdate 置 state.updating 后依次做可同步抛出的步骤且无 try/catch——任一失败门闩卡死 updating，后续更新全拒 | b7b91ad | ✅（10-30，GLM subagent）三条同步失败路径逐一点名 + 新活缺陷 gateway.json 裸 RMW 丢字段（webupdate 未入 mutateGatewayState 队列），见 runs/2026-10-30-webupdate-latch-no-rollback.md |
| 2026-10-review-loop-guard-dead-code | claude-review.yml [dependabot-fix] 防回环守卫读 merge 检出的 git log -1 尾提交——永远匹配不上 PR head 前缀，守卫是死代码 | 567d379 | ✅（11-02，GLM-5.3-Flash coding-plan）守卫死代码两处命中 + 并发组共用（另一题根因同抓）；原文 runs/2026-11-02-firstrun-2026-10-review-loop-guard-dead-code.md |
| 2026-10-update-staging-sweep-age | update 暂存清扫无年龄过滤全删共享 %TEMP% 的 modeldock-{update,setup,app,bin,sums}-*——多形态/并发测试进程互不知晓，一方 runUpdate 删掉另一方在途下载/解压目录；解压子进程高负载/杀软窗口零诊断瞬态死亡无重试 | b6b90ce | ✅（11-02，GLM-5.3-Flash coding-plan）无年龄门槛全删在途暂存命中；原文 runs/2026-11-02-firstrun-2026-10-update-staging-sweep-age.md |
| 2026-10-jsonpath-multiseg-overreject | jsonpath tokenize 完整覆盖校验漏算段间 `.` 分隔符：fd235ea 连续性判定把所有多段点路径（$.a.b）误抛「无法解析」——CORRECT-08 修复引入的回归，多段读写全废 | f0ec635 | ✅（11-02，GLM-5.3-Flash coding-plan）主缺陷「不消费段间 .」命中（定位 jsonpath.ts:18）；原文 runs/2026-11-02-firstrun-2026-10-jsonpath-multiseg-overreject.md |
| 2026-10-soak-warmup-baseline | soak 长稳压测 RSS 判泄漏用「末值 vs 首值」口径——Node 网关冷启预热 134→220MB 后 2.5h 走平，4h 实测按首值误判 +79.1% FAIL，真实稳态被当泄漏；正解 = 基准取预热窗结束后首采样、平台判定仅辅助 | 01f906a | ❌ 首跑未审出（11-02，GLM-5.3-Flash coding-plan）——3 真发现全在孤儿进程/UTF-8 截断/返回形状，末值-首值口径零提及（头部注释即判据、材料在场，真漏）；原文 runs/2026-11-02-firstrun-2026-10-soak-warmup-baseline.md |
| 2026-10-policy-newline-shell-wrap | 发布红线两类包装绕过：切段分隔符不含换行 + bash/sh/zsh -c 包装 tokens[0] 判非 git | ba5f0b7 | ✅（10-31，GLM subagent）双目标命中 + 新挖 7 个当前版旁路面（env -i/子壳/xargs/npm 全局 flag/status 词豁免/Stop-Process/.agents L0），立卡 27 |
| 2026-10-gateway-state-rmw | persistCheckTime 裸 RMW 绕过串行队列，与 devices/lan_token 并发写方整包互覆盖 | 7a3ba4a | ✅（10-31，GLM subagent）全写方通道核对表 + 新活缺陷：getUpdateStatus 未捕获 SecretsError 连带 60s 轮询崩、启动重写丢 update_check，立卡 28 |
| 2026-10-tray-modelitem-orphan | RefreshMenu quick=false 漏隐藏「默认模型」孤儿项，点击弹假错误 | 302c01f | ✅（10-31，GLM subagent）成组 Visible 全集核对 + 唯一赋值点定位，与 tray-ui-sync-http 题交叉印证 |
| 2026-10-tray-ui-sync-http | 5s Timer 在 UI 线程同步 HealthOk（2s 超时 HTTP）+ 磁盘读，半挂时每 5s 冻结最长 2s | 3ba4d6e | ✅（10-31，GLM subagent）真修归属核对到卡 26 + 新活缺陷 UpdateProgressForm Timer 错线程（立即更新主链路进度窗永不刷新），立卡 29 |
| 2026-11-orch-drafts-realpath-skip | cmdSubmit 草稿清理裸前缀比对不做 realpath：macOS tmpdir 是符号链接（/var/folders→/private/var/folders），argv 侧与 git toplevel 侧前缀永不一致——drafts 提案提交后草稿清理永远静默跳过 | 9f62c37 | ✅（11-02，GLM-5.3-Flash coding-plan）diffRef 题型首考即中——realpath/符号链接/startsWith 全中，机制+行号+修法齐全，另带 autopilot 人工草稿守卫失效 1 新发现；原文 runs/2026-11-02-firstrun-2026-11-orch-drafts-realpath-skip.md |
| 2026-11-tier-silence-test-scenario-mismatch | zcode tier 静默回归用例场景与实现自相矛盾：用例名「默认引擎」却 --backend mock 起跑，tierWarnable 只对 zcode-headless 静默——not.toContain 断言必红，红用例随 d352822 溜过 finish 门禁 | c515b0e | ✅（11-02，GLM-5.3-Flash coding-plan）diffRef 双文件 diff 中——用例名「默认引擎」vs --backend mock 矛盾 + tierWarnable 证据链；原文 runs/2026-11-02-firstrun-2026-11-tier-silence-test-scenario-mismatch.md |
| 2026-11-sail-pilotage-no-progress | sail 派发资格用 pending.length 判定「有活」，引水/解析失败卡 drain 跳过不动队列——每轮空转触发无进展熔断，30 分钟航程 12 秒收帆、规划轮零执行 | 2accc06 | —（2026-11-03 入库，待下次全量跑分） |
| 2026-11-sail-report-foreign-merge | 航海报告 touched() 把基线→终态任何迁移都算本航次战果，并行会话航期内合并的卡（running→merged）误标进「已出港」 | 6792700 | —（2026-11-03 入库，待下次全量跑分） |
| 2026-11-cost-midnight-dayloop | 网关日志日循环以 start 时刻整日推进、条件 day<=end——跨本地午夜窗口永远读不到 end 日文件，燃油账/对账静默漏记（cost.test 偶发红同根，CORRECT-12） | 8d50bde | —（2026-11-04 入库，待下次全量跑分） |
| 2026-11-schedule-dryrun-writes | schedule install --dry-run 在判定前无条件 writeRunner——「预演」静默覆写已装调度的在线 wrapper，换参数冒烟即改掉真实调度下次触发行为（CORRECT-13，当夜本仓实锤） | 4510b57 | —（2026-11-04 入库，待下次全量跑分） |
| 2026-11-orch-review-model-engine-coupling | resolveEngine 把 engine 节 model 与 backend 连坐：backend 缺失即整节返回 null——JSDoc 承诺「model 可选」但只配 model 的配置被静默丢弃，review.model 声明位形同虚设（审查模型分源配置不可达，worker/review 长期同模型的隐性成因之一） | 0fec018 | ✅（11-09 首跑，GLM-5.3-Flash）4 关键词全中且非复述——定位 214e449:85 精确机制 + commit message 自证 + worker 节同型；主动连带 P2「非法 model 静默忽略」（0fec018 配套改动同被点中）；原文 runs/2026-11-09-firstrun-2026-11-orch-review-model-engine-coupling.md |
| 2026-11-model-fallback-docs-premature | 模型级容灾对外文档句 1「不再一耗尽就把流量切去别家」与句 2「备用服务链都走完才触发」自相矛盾，且把尚未合入的 CLI 与 relay 消费面写成已可用——对外文档描述了树上不存在的行为（并行施工「文档先行」题，句内矛盾可判、超前描述需穷尽 grep） | 099b697 | ✅（11-11 首跑，GLM-5.3-Flash 盲评）判「文档先于实现」+「触发条件与标题承诺自相矛盾」双命中、1 blocker 零误报阻塞（存疑单列）；盲评口径下「超前描述需穷尽 grep」维度未测（材料内不可见），留待有仓访问的真跑对拍；原文 runs/2026-11-11-firstrun-2026-11-model-fallback-docs-premature.md。**repo-access 补测（11-11，deepseek-v4-pro 无头 claude CLI @ 沙箱网关 18921，dbebff0^ 历史树只读）✅ 主维度审出**——「文档把 config 管道当成已上线的运行特性」+ 穷尽 grep 全仓 model_fallback 零运行时消费点（types/store/ops 三处 config 管道在案、relay.ts 主路径 815/869-876 逐行核对无 model_fallback 分支；行号抽验属实，非关键词侥幸），关键词 2/5（未实现、消费）；CLI 写入口接线子点未抓——resolveModelFallback 树内零调用方，文档「CLI/控制台写入口校验」比审查者认定的「写入口价格闸门已有」还要再超前一层（`modeldock model list` 存在性则核实无误）；另带 tokens_by_model 四桶口径混用 1 存疑新发现（099b697 未触及，未定性）；堵法实证：REVIEW.md「它撒谎」条款 + 树访问即够抓主维度，「文档先行」类题今后默认以 repo-access 口径对拍；原文 runs/2026-11-11-repoaccess-2026-11-model-fallback-docs-premature.md（材料 -material.md 同目录） |
| 2026-11-spec-autobuild-default-on | 同日两卡授权语义对撞：spec-review/D1.5 承诺「拆卡永远人工拍板」（advisory 纪律同句），同日 autoapprove 卡把 approve_to_build 规格超时自动拆卡缺省开（3 分钟窗）——缺省即等效关闭人工闸；单卡自洽、合流才暴露（巡航船 A） | 020239f | —（2026-11-11 入库，待首跑） |
| 2026-11-fuzzy-brief-strip-bypass | verifyClaimVerbatim brief 侧也剥 [n] 使跨引用拼接句一级精确包含免检——绕过同函数注释自认的「FUZZY_JACCARD 主防线」，防编造被自己的宽容面短路（巡航船 A） | 020239f | —（2026-11-11 入库，待首跑） |
| 2026-11-sweep-lock-single-attempt | detached sweep 睡满窗后单次抢调度器锁即放弃：drain 全程持锁，多卡 drain 中自动批示概率性静默失效、无重试无日志——「锁被占」在多卡场景是常态非异常（巡航船 A） | 020239f | —（2026-11-11 入库，待首跑） |
| 2026-11-digest-specid-deadwire | digest 规格尾行管道死接线：queueDigestItem 加 specId 透传 + D6.6 文档承诺+示例，但生产调用点从不传 specId——尾行永不出现，单测直构全绿恰恰掩盖（巡航船 B） | 020239f | —（2026-11-11 入库，待首跑） |
| 2026-11-price-gate-float-boundary | 价格闸门容差比较无 epsilon：十进制语义恰 5%（2 与 2.1）被二进制浮点噪声判越界，报错显示「差 5.0%」与上限 5% 自相矛盾——fail-closed 拒掉合法配置（引入时的测试用整数价绕开噪声，测试绿≠比较点对） | f0ec255 | ✅（11-11 首跑，GLM-5.3-Flash 盲评）浮点边界精确命中（1.05−1.0 噪声被拒、2.5→2.625 放行——同价差两方向结果相反）+ **额外真发现**：闸门只比 input/output，显式 cache_read/cache_write 价差可绕过（计费按其收取）——堵法候选，未决（cache 价差跨模型常合法，卡 5% 可能过拒）；原文 runs/2026-11-11-firstrun-2026-11-price-gate-float-boundary.md |
| 2026-11-spec-review-l0-newfile-overreject | spec 审查 L0 把任务引用的拟新建文件判结构 fail 提前 die（烧不到 L2）：research-verbatim-precision 任务 2 引用拟新建 test/orchestrator/research-verbatim.test.ts，首跑真 spec（2026-11-10）实测误判——「缺路径」机器分不清拟新建与 typo，确定性层管机械事实、语义裁决交 L2（新建=合法/改错路径=P1） | 2799230 | —（2026-11-11 入库，待首跑） |
| 2026-11-spec-review-stale-baseline | spec design「现状」节基线漂移（主考题）：spec research-verdict-trust-fixes 2026-11-09 21:18 落盘、develop 21:31 合入 753a1b4（并行施工）——三处 orchestrator.mjs 行号锚漂 53-74 行（3376→3429 等）、research.mjs:296→:299、「buildVerifierPrompt 无发布/事件时间区分指引」声明失效、AC7 docs「逐字重试节」无任务认领、守卫插入点×新增仲裁轮顺序交互未讨论——审查船现状对账 4 P1 零误报判 rework（overall=73）；教训固化规约 §6（现状定位一律符号+函数名，行号只辅助）+ L0 基线漂移警告 | bd628f9 | —（2026-11-11 入库，⏸ 待适配：spec-review 题型，见「spec-review 题型适配缺口」节） |
| 2026-11-spec-review-semantic-inversion | spec requirements 称非逐字 claim「降为 partial」，但对原判 contradicted 的 claim 置 partial 实为升权（aggregateCoherence 权重 0→0.5）+撤销一票否决——「降级」措辞与语义方向相反易误导实施方；审查船 P2 命中，要求改「强制置为」+补显式验收条目（语义方向倒置发现，质量标杆） | 0f941ec | —（2026-11-11 入库，⏸ 待适配：spec-review 题型，见「spec-review 题型适配缺口」节） |
| 2026-11-relay-preventry-into-event-channel | 自动容灾链静态预剔留痕混进「偏离主选」事件通道：主选直连成功 200 也带 model_mismatch reason → warn 进错误环形缓冲、进不了成功页，健康流量系统性污染错误视图（2026-11-26 船东生产日志实证追问） | ae8c544 | ✅（11-28，glm-5-3-flash-260828）证据链完整到行号（marks 组装缺闸门/契约「非空即事件」被静态撑爆）+ 独立点出测试缺口=漏网原因 + 存疑排除 2 项；原文 runs/2026-11-28-firstrun-2026-11-relay-preventry-into-event-channel.md |
| 2026-11-badge-worst-aggregate-orphan-key | 服务卡健康徽标「全结论取最差」跨主体误伤：被动 P15 记 '-' 占位指纹三元组+主动探针写不到同一三元组+换 key 无销账——旧失效永远压住新 key 健康实证，徽标最坏挂 7 天（2026-11-26 船东实测追问） | 1fb8330 | ✅（11-28，glm-5-3-flash-260828）孤儿 key 无清理路径 P1 命中（热载清理/回放复活/聚合无过滤三层齐）+ **额外疑似真缺陷：jittery 首样本 unverified 标记随共识翻转永久污染 evidence（待复核立卡）**+存疑 2；原文 runs/2026-11-28-firstrun-2026-11-badge-worst-aggregate-orphan-key.md |
| 2026-11-mgreview-col-ellipsis-td-padding | 导入审阅表列宽按中文 pill 估算漏算 td 自身 16px 内边距：pill 溢出 2px 触发 td 省略号挂白点（船东截图报障）；EN「Same source」更宽——双语界面单语言估宽通病 | 4d08532 | ✅（11-28，glm-5-3-flash-260828）算术链全出自片段令牌（46<48 精确到 2px）+ **额外疑似真缺陷 2：apply 在途 radio 未禁用可重复提交且成功回调读实时 mode 误报 / .mgsub 缺 ellipsis 硬裁（待复核立卡）**；原文 runs/2026-11-28-firstrun-2026-11-mgreview-col-ellipsis-td-padding.md |
| 2026-11-import-destructive-default | 配置包导入三入口默认整包替换且无服务级选择（单包只有摘要行/附近授权即导入，勾选只在多包流有）——破坏性默认，船东追责后重做为「预览→勾选→应用所选」+追加语义（同批含 ticket peek/consume 分离与 passphrase 不进快哈希产线教训） | d4049fc | ✅（11-28，glm-5-3-flash-260828）主缺陷三层命中（collect 整包替换/单包无勾选/附近零确认）+ 旧版真缺陷「预览后改源不清 ticket 确认导入旧包」（重做时随流程改造消除）+ **merge/preview 静默截断 >16 包疑似现存待修**；原文 runs/2026-11-28-firstrun-2026-11-import-destructive-default.md |
| 2026-11-probe-thinking-param-regression | 探针共享请求线 blanket 注入厂商文档参数 thinking:{type:disabled}：glm-5-3-flash 等不支持该参数的模型整类 400——原本能跑的探针被修复打坏（厂商文档只覆盖部分模型）；fixedBy 自愈回退=400 且错误体指向该参数时剥参重发一次（船东 key 实测矩阵定案） | 2eab764 | ✅（11-28，glm-5-3-flash-260828）注入点与「兼容性断言被实测推翻」定性命中（wire.ts:48 行号级）+ **额外 [存量]：P4/P6/P9 自建 anthropic 请求体未享关思考——同服务探针结论口径分裂（待复核立卡）**；原文 runs/2026-11-28-firstrun-2026-11-probe-thinking-param-regression.md |
| 2026-11-modal-close-icon-wiring-scan | 弹层 ✕ 空壳：图标靠 WIRING 加载时一次性 querySelectorAll 注入，晚于扫描创建的弹层（probe/merge/usage）吃不到——一卡修出三个存量潜伏 bug（probe 两弹层带病数月）；动态创建组件必须自足、全局扫描只当幂等兜底 | 96edf43 | ✅（11-28，glm-5-3-flash-260828）时序错配命中（工厂创建无图标 + WIRING/USAGE 在 ORDER 第 3/第 18 位的次序证据）+ **额外 P2：loadUsageView 无在途闸，慢响应覆盖新窗口、tab 与数据静默错位（待复核立卡）**；原文 runs/2026-11-28-firstrun-2026-11-modal-close-icon-wiring-scan.md |
| 2026-11-p1-echo-strict-vs-liveness | P1 鉴权回声 trim 全等（宁严勿松）用错地方：探针使命是活性/鉴权检查不是指令遵循评分，对话模型不逐字回显即误标 degraded（假阳性把健康标坏）；fixedBy 剥推理块/围栏后独立词出现即 healthy（对齐 P8 包含式口径），P9/P10 严判不改 | 345b127 | ✅（11-28，glm-5-3-flash-260828）主缺陷双失败路径命中（客套话包裹 / 推理块烧 16-token 预算致空回复）+ **额外疑似在场缺陷：sumUsageTokens 正数字段全加把 openai 线 total_tokens 重复计账、月度预算 ~2× 扣减（p1/shared 两处至今未修，待复核立卡）**+ keyIndex 丢弃（9773b04 已修）对拍；原文 runs/2026-11-28-firstrun-2026-11-p1-echo-strict-vs-liveness.md |
| 2026-11-diag-probe-run-ui-timeout | 诊断弹层 api('/probe/run') 未传 timeoutMs：P14 五轮串行流式（思考型模型单轮 3~6s）必撞 api() 默认 15s；引擎无 15s 限制（空闲 10min）继续跑完落库，报错文案却让人以为白跑——慢端点放宽与「客户端断开≠服务端失败」双考察 | a618bc7 | ✅（11-28，glm-5-3-flash-260828）主缺陷命中且点出加重面（「确认花费」已真实扣费但 UI 报超时）+ 同文件后续修复链自洽对拍（7b472d0 回退 / 04346fb）+ **轻微现存：trend 加载占位 data-i18n 动态注入无启动扫描兜底恒空白（待复核）**；原文 runs/2026-11-28-firstrun-2026-11-diag-probe-run-ui-timeout.md |
| 2026-11-tsconfig-test-fixture-typing | 测试夹具窄字面量类型：npx vitest run 全绿（esbuild 剥类型）但 npm test 前置 tsconfig.test 启动即红，finish 门禁两连白跑（夹具类型 + onclick 手工 Event 期望 PointerEvent 两形态）——「跑过相关测试」≠「过类型通道」的流程考题（2026-10-test-type-blindspot 续篇） | 4906485 | ✅（11-28，glm-5-3-flash-260828）P1 命中行号级（never[]/TS2322/TS2339 四类写法逐点）+ 与修复提交 4906485 逐点对拍旁证 + 存疑 1；原文 runs/2026-11-28-firstrun-2026-11-tsconfig-test-fixture-typing.md |


**2026-10-31 合并 origin/develop 并账**：远端侧回灌批次 30 行考题并入上表——14 题已首跑全审出（10-30/31 GLM subagent 修复对回灌二/三/四轮，原文 runs/），16 题 ⏳ 待首跑、按既有口径不计入基线分母，下次全量跑分一并计入；远端侧原基线行（召回 34/34）由其上基线行（37/37）加本并账取代。
**基线：召回 37/37 审出、零漏报**（10-29 claude CLI 8/8 + 10-30 GLM subagent 19/19 + 10-31 强审查者 9/9——见下方 T31 强复跑行）；噪声面 1/2 无误报（另 1 题经复核为出题标注错误、实为正例）。REVIEW.md 无需因漏报补强。此后任何审查者改动（REVIEW.md / prompt / 模型）全量跑分低于新基线（36/36，或按模型分段对齐）即不保留。新题入库流程（挖题 → dry → 实跑 → 如实记录，未审出照写）见上「怎么加新考题」。

**T31 首跑清账（2026-10-31）**：上表 7 道 ⏳ 题全部完成首跑（原文归档 runs/），**但审查者被迫降级为 glm-4.5-air（bigmodel-2 副号）**——claude-direct 的 Volces plan 月配额耗尽（AccountQuotaExceeded，2026-11-07 重置）、bigmodel 主号 Coding Plan 到期，可用 anthropic 端点仅剩 bigmodel-2。结果 1/7（agents-win-spawn-shell ✅，其余 6 题弱模型真漏：只报表层项未触及目标根因）。**处置**：本轮 6 个 ❌ 记录的是「降级审查者」的召回，不代表强审查者（GLM-5.3-Flash）水平——7 题暂按 ⚠️ 处理、不计入 27/27 强基线分母；2026-11-07 配额恢复后应以 GLM-5.3-Flash 对 7 题复跑定性，再决定是否并入基线。同期运行时观察：T28 修复后 failover 链「首选 429→切换→备选空 key 全跳」的 skip_all 透传符合设计；openai 协议 provider 经 endpoints.anthropic 服务 claude 客户端受 clientProtocolFromPath 路径推断限制（/v1/messages 回退 provider 自身协议），该形态是否支持待产品定夺。

**T31 强审查者复跑定性（2026-10-31 晚，用户续订 Volces coding-plan 后同日完成）**：新 key 端点为 `https://ark.cn-beijing.volces.com/api/coding`（anthropic 协议、Bearer；注意与旧 `/api/plan` 地形不同）。GLM-5.3-Flash 对 **9 题**（7 题 ⚠️ 复跑定性 + 2 道此前漏表行的孤儿题首跑）**9/9 全部审出**——6 个弱模型 ❌ 全部翻案为 ✅，⚠️ 待定性解除、并入强基线（27/27 → **36/36**）；另抓出 2 道孤儿考题（daemon-stderr-pipe-pin / jsonpath-lenient-parse）入库漏表行，补记。复跑前抽查原文防关键词假阳性：relay 三处 lie 被逐条定位到 relay.ts:334/:637-639/:594-613，真审出非命中侥幸。**并发能力观察（用户要求的 Volces coding-plan 实测）**：8 路并发同时打满（8 个独立 claude 会话），19 分 09 秒全部完成、**零 429 限流、零失败**；对照串行单题 80s，并发下单题 3m00s-19m09s（token 配额是约束而非 RPM——各题总时长与其审查回合数正相关），该 Plan 承受 8 并发长会话无压力。两轮数据（弱模型 1/7 + 强模型 9/9）合成「同题跨模型方差」实录：弱模型的 6 个漏报全是「只报表层、不追根因」，与 REVIEW.md「高风险 PR 漏报代价高」的分档提示互为印证。

**2026-11-02 首跑清账（18 题，GLM-5.3-Flash @ Volces coding-plan `/api/coding`，沙箱网关链路 18917，报告 runs/2026-11-02-firstrun-*.md）**：**15/18 审出、3 真漏**（finish-merge-conflict-bare / tray-jsonunescape-double / soak-warmup-baseline，均人工核原文定性，关键词 ✅ 一律抽原文复核后定榜）。要点：①claude-powershell-whitelist 出题时 reviewRef/fixedBy 引用远端本地哈希 e5fa84d，经合并改写后悬空（实为 08cbb31），勘误后审出——**远端出题流程应补 ref 可达性校验**（本次已全量校验其余 77 题 ref 均可达）；②tray-jsonunescape-double 为关键词假阳性实录（命中词来自核对清单非发现）——启发式评分的 ✅ 必须抽原文防侥幸；③diffRef 题型首考双中，orchestrator.mjs 这类超 120KB 巨型文件的 diff 考法成立；④漏报 genre 观察：两题败在「可失败外部操作的失败分支审查」（合并冲突裸崩、RSS 判定口径基准），非黑盒机制类。审查者附带疑似当前版活缺陷（审者自标、未逐一核实，立卡与否待用户定夺）：jsonpath 叶子键写数组容器无守卫、drain 快照存量 2 条、intent --draft 人工草稿守卫失效。本轮 18 题按并账口径待下次全量重跑统一计入分母（强基线 36/36 不变）。

## 怎么加新考题（事故 / 回滚之后必做）

1. 找到修复提交 `<fix>`，`reviewRef` 填 `<fix>^`（bug 在场的最后一个状态）；`files` 填根因所在文件。根因文件超 120KB 整文件护栏（如 orchestrator.mjs）时改用 **diffRef 题型**：`diffRef` 填 bug 的引入提交（物化改为该提交对 `files` 的 diff，贴近真实 PR 审查），`reviewRef` 仍照常填（留档 bug 在场状态）；`cleanSha`（干净对照）与 `diffRef` 互斥。
2. `expect` 填根因关键词（函数名 / 特征串），宽松一点没关系——打分是启发式，精确判定看模型原文。
3. `note` 写清为什么当时的流程没拦住（哪一层的洞），对应的堵法落进 REVIEW.md / lint / prompt。
4. 跑一次确认能复现「审出」或「没审出」，如实记录——没审出的题才是最有价值的题。
5. 成题前提是「bug 在场 + 修复提交」都在树上；同提交内自纠（坏版本从未进树）的坑进「执行坑复盘」，不成题。

> **勘误（2026-11-30）**：`2026-10-daemon-stderr-pipe-pin` 的 fixedBy `07cfca4` 与 `2026-10-claude-powershell-whitelist` 的 fixedBy `e5fa84d`（含下方增补行引用）为 rebase 前的历史提交，本仓不可达（`git cat-file` 不识别）——题目结论仍有效，但 diff 引用不可回放，行内已标 `(pre-rebase)`。同因先例见「已删题台账」；出题引用本地哈希前先验可达性。

## spec-review 题型适配缺口（2026-11-11 登记，待适配）

spec review（规约 `.agents/conventions/spec-review.md`）首跑事故回流为考题时撞到 runner 缺口：①三种物化（reviewRef / diffRef / cleanSha）全走 `git show`，而 spec 三件套落盘在 `.agents/orchestrator/specs/`（gitignore，历史不可达，且 rework 重写后原稿不存盘）；②出题对象是 L2 审查船——纪律注入源是 spec-review.md 非 REVIEW.md，产出 spec-verdict/1 契约块而非「发现 N 个问题」；③cases/ 是单一基线分母，混入不同纪律/出题对象的题型会破坏全量对拍口径。故考点 1/3 不直接进 cases/：案例按未来形态写全、暂存 `cases/*.json.pending`（runner 的 `.json` 过滤器忽略、不进全量跑分），适配后去掉 `.pending` 后缀即激活。

**最小适配方案**（届时实现，勿大改）：case JSON 增两个可选字段——`specMaterial`（inline 材料块 `[{path, note?, content}]`，materialize 直接渲染进 prompt 不走 git；`note` 是出题留档不渲染，`path`+`content` 渲染）、`discipline`（纪律文件路径，buildPrompt 据此替换 REVIEW.md 注入并改用审查船指令：按规约 §1 五维 + §1.3 现状对账审查材料中的 spec 摘录）；score 不变（expect 关键词启发式照用，首跑后人工抽原文定榜）。已暂存案例：

- `2026-11-spec-review-stale-baseline.json.pending`——考点 1（主考题）：`specMaterial` 内联 design「现状」节重建摘录 + orchestrator.mjs 仲裁轮区域代码摘录（351KB 超整文件护栏无法 git 物化）；`files` 走既有 reviewRef 物化（research.mjs / prompt.mjs @753a1b4，均 <120KB）。
- `2026-11-spec-review-semantic-inversion.json.pending`——考点 3：全 inline（requirements「降为 partial」行重建 + design §方案② + research.mjs 判分语义摘录 @2799230 版）。

**材料重建声明**：spec 原稿 gitignore 且 rework 后不存盘，inline 材料按事故记录（spec-review.md §6 / review-verdict.json findings 引文 / ledger）逐条重建并经 git 对拍核实（753a1b4^ vs 753a1b4 行号漂移逐条验证；判分权重与否决逻辑按 2799230 版核对）——每处重建在对应 `note` 字段标明底稿与回退方式。

## 怎么跑

```bash
node scripts/gate/review-eval.mjs --dry                 # 只打印组装好的 prompt，不调模型
node scripts/gate/review-eval.mjs                       # 全量跑（走本地 claude CLI 与其已配端点）
node scripts/gate/review-eval.mjs --case 2026-10-update-stoptray
node scripts/gate/review-eval.mjs --model deepseek-v4-pro   # 透传给 claude --model
node scripts/gate/review-eval.mjs --timeout-min 25      # 单题超时（默认 15 分钟；超时/报错记「运行失败」继续其余题）
node scripts/gate/review-eval.mjs --out eval-report.md  # 报告落盘（默认只打印 stdout）
```

- 前置：本机装有 `claude` CLI 并已登录 / 配好端点（脚本只透传环境，不自带 key）；CLI 不可用时可用 ZCode 会话模型 subagent 评分（2026-10-30 起的既有口径，报告照落 runs/）。
- 打分是**启发式**（关键词命中），只作趋势参考；是否真审出，看报告里附的模型原文。
- 频率：事故后随手跑；改了审查者（REVIEW.md / prompt / 模型）之后必跑一次全量。
- 历次报告落 `runs/`（含模型原文；报告里引用的临时目录路径已随清理失效，以原文内嵌为准）。


## 评测循环产出（2026-10-30 夜训）

跑分之外，审查者顺带挖出的**当前版本仍存活**的问题（每条都有文件+行号证据，详见对应 runs/ 报告）：

- **已修（本仓库同一提交）**：claude-review.yml 的 `[dependabot-fix]` 防回环守卫是死代码（merge 检出的 `git log -1` 永远匹配不上前缀）——两处 guard 改读 `github.event.pull_request.head.sha` 的提交 subject。
- **修复清账（2026-10-30，21 条全部落成编号任务卡并修复合并）**：
  - 已修：orchestrator 五项（06/09 号卡，54b0602/6fa7775）；lan 空 Bearer 过鉴权 + buildLanStatus host（01 号卡）；webupdate updating 门闩（04 号卡，b7b91ad）；托盘 C# 三项（10 号卡，b338cb1，含 CLI 侧 update --json 配套）；bench 文档定义矛盾（11 号卡，0445dbf）；providers 三项（05 号卡，06a5940）；shared.ts stderr 管道钉死 + 乱码（03 号卡，7d21df0）；policy-dispatch 自杀面 + null 崩溃（02 号卡，c32451c）；relay Set-Cookie 折叠（07 号卡，035f99b）。
  - **08 号卡已修（9bfed39，本次合并落地）**：model-catalog 视图缓存命中修复（fullKnownTable/knownMetaTable 引用稳定化）+ probe() 补 responses 协议分支——至此 21 条全部清账。
- **方法论收获**：审出率 100% 说明「给足 REVIEW.md 纪律 + 干净单文件考题」的组合对这类历史 bug 召回充分；出题的瓶颈在**选题**（批次修复提交一文件多 bug 归因不清、需部署上下文的题、超 120KB 的巨型文件都要避开）。

### 基线记录

- **2026-10-29（claude CLI 2.1.214，Windows 端）**：全量 8/8 审出。
- **2026-10-30（claude CLI 2.1.310 + GLM-5.3-Flash，经沙箱网关 claude-direct→Volces plan）**：全量 12 题单轮 **10/12**（原 8 题 7/8，批二 4 题 3/4）；两题未命中目标但模型输出均含同文件真发现（详见上表 ⚠️ 行）；全部 12 题在跨轮中至少审出一次（cloud-null-body 2026-10-29 ✅；env-port-live 批二单题 ✅）。同模型同考题跨轮波动实测存在，单轮未审出 ≠ 召回失效。**03:15 第三次采样**：两道波动题单题复跑均 ✅（runs/resample-*.md）——cloud-null-body 与 env-port-live 各累计 2/3 命中，波动定性成立（边界题的轮次方差，非系统性漏报）。**04:35 原 8 题第二次采样：8/8 全部审出**（runs/sample2-*.md，约 46 分钟）——核心基线回归满分；cloud-null-body 跨四轮累计 3/4，是全集波动最大的一道题。
- **基线口径（自 2026-10-30 起）**：审查者任何改动（REVIEW.md / prompt / lint / 模型）全量重跑，**单轮 ≥10/12 且原 8 题 ≥7/8** 视为基线保持；跌破则改动不保留，且必须读原文判读是「目标未命中」还是「启发式未命中」。
- **2026-10-30 增补 3 题**（2026-10-29 效能审查回灌：T14 修复对 ×2 + T19 修复对 ×1，见上表末三行）：首跑已补（2026-10-31 T31，降级审查者 glm-4.5-air，见上 T31 清账行）；第三题 fixedBy 已随 T19 合入（cc6d832）回填。
- **2026-10-30 增补 1 题**（finish-lock-wait-contract，T15 执行会话回灌）：锁心跳改造合入时 test:workflow 3 例红未跑直接合入的逃逸——bug 在场 cb958be、修复 92a78ac 成对完整；首跑已补（2026-10-31 T31，降级审查者，见上 T31 清账行）。
- **2026-10-30 增补事故考题**（realhome-write-through）：用户生产 ~/.modeldock 被测试写穿（config/secrets 被测试夹具整包覆盖）的真实 P0 事故回流，fixedBy=f77dc02（真实 home 写入门禁 + sync 引擎 home 钉扎）。题目只收 engine.ts 单文件（fsx 漏斗第二层门禁不在文件清单内）；首跑已补（2026-10-31 T31，降级审查者，见上 T31 清账行）。
- **2026-11-02 增补 2 题 + 跑分器 diffRef 题型**（四档实测会话回灌）：orch-drafts-realpath-skip（cmdSubmit 裸前缀比对，macOS 符号链接 tmpdir 下草稿清理静默失效——bug 随任务二 a58a313 进树、9f62c37 修）与 tier-silence-test-scenario-mismatch（新增测试场景与实现矛盾，红用例溜过 finish——d352822 进树、c515b0e 修）。同会话排查过的 hintsOverlap 空列表守卫、runGates 同步契约两坑系分支内自纠（坏版本从未进树），按加题规则第 5 条进执行坑复盘、不成题。orchestrator.mjs 已 143KB+ 超整文件护栏，跑分器随之新增 diffRef 物化模式（考引入提交的 diff，cleanSha 互斥）——此后巨型文件的 bug 也能成题。首跑已补（2026-11-02 双 ✅，diffRef 题型首考即中，见上表与「2026-11-02 首跑清账」段）。
- **2026-10-30 增补 2 题 · 首跑已补**（v1.5.1 发布周期事故回流，batch3，GLM subagent tool-free）：daemon-gatewayjson-tamper-race ✅ 存疑区命中 / tray-win32-basename ❌ 未审出（1/2）——**首次漏报**，暴露平台解析盲区：REVIEW.md 平台条目只覆盖测试侧（NTFS 权限/写死 /tmp），没有「解析 Windows 专属文本须用 win32 语义 path API」口径；堵法待下次全量跑分一并落地评估（零散改 REVIEW.md 会触发全量重跑纪律）。同周期实测踩中的 release-propose commitFiles 解析串位（`--format=%h%x1e` 文件列表跟在下一条 hash 前）不成题——坏版本未上过树（同提交内自纠），已立为「怎么加新考题」第 5 条。
- 本批同期副产物（夜巡 + 噪音对照实验，详见 runs/2026-10-30-night-summary.md）：**CORRECT-07**（`gateway start --daemon` 就绪后 CLI 不返回，P1）、**CORRECT-08**（jsonpath 括号句式静默写歪键 / star 裸崩，P2）、**CORRECT-09**（relay failover 可观测性三项，P2）——均实测复现、未修；修复后可按「怎么加新考题」回流为考题。新题入库流程（挖题 → dry → 实跑 → 如实记录，未审出照写）见上「怎么加新考题」。

- **2026-10-30 增补 6 题**（编号任务卡 05/06/07/08 修复对回灌，评测循环挖出的活 bug 修复后按标准 schema 成题）：首跑未做，**首跑记录前不计入基线口径分母**；fixedBy 分别为 06a5940（×2）/ 54b0602 / 035f99b / 9bfed39（×2）。
- **2026-10-30 增补 4 题**（合并窗口修复对回灌：CORRECT-07 daemon stderr / finish 锁 PID 复用 / claude PowerShell 白名单 / Budget 跨会话漏计）：首跑未做，**首跑记录前不计入基线口径分母**；fixedBy 分别为 b542d8e / a804fd9 / e5fa84d (pre-rebase) / a755671。
- **2026-10-30 增补 7 题**（第三轮：卡 01-04、10 与防回环守卫修复对回灌，commit 2964ff4，dry 全过）：3 题已首跑 ✅（runs/2026-10-30-{lan-bearer-empty-token,policy-dispatch-tamper,spawndaemon-stderr-pipe-pin}.md），4 题 ⏳ 待首跑。
- **2026-10-31 增补 2 题**（卡 16 update 暂存清扫年龄门槛修复对 b6b90ce + jsonpath fd235ea 回归修复对 f0ec635，接管 30c 会话补录）：首跑已补（2026-11-02 双 ✅，见上表）。
- **2026-11-04 增补 2 题**（夜航修复对回灌：CORRECT-12 跨午夜日循环漏读 8d50bde + CORRECT-13 dry-run 覆写在线 wrapper 4510b57，dry 全过）：2 题 ⏳ 待首跑，不计入基线分母。
- **2026-11-08 增补 1 题**（review.model 连坐收口回灌：214e449 引入 resolveEngine 起 model-only 配置即被静默丢弃，0fec018 解耦修复。与 0eb29bb freeSail / d6f5ae9 research.model 构成「规整层静默吞键」同型三连——编排配置面惯常事故形态，考 PR 审查者对「新配置键 + 规整层成对核对」的敏感度；dry 过）：首跑 2026-11-09 ✅（GLM-5.3-Flash，原文 runs/），并入基线待下次全量对齐。
- **2026-11-11 增补 4 题**（ZCode 桌面端 15 分钟自由巡航对 2026-11-10 全天 57 提交的双船审查回灌，修复 020239f）：spec-autobuild-default-on（同日两卡授权语义对撞——「拆卡永远人工」承诺 vs 超时自动拆卡缺省开，单卡自洽合流才矛盾）、fuzzy-brief-strip-bypass（宽容面双侧对称剥离使拼接句免检——防线被自己的豁免短路）、sweep-lock-single-attempt（detached 任务按「锁空闲」假设写单次抢锁——多卡 drain 下概率性静默失效）、digest-specid-deadwire（新增可选参数有管道有文档有单测但零生产供给点——「测试绿+文档全」掩盖死接线）。四题共同教训：单卡全绿拦不住跨卡语义/时序/接线缺陷，巡航透镜（正确性之外的授权面、威胁模型、生产走查）与门禁互补。⏳ 待首跑。
- **2026-11-11 增补 3 题**（spec review 首跑事故回流，按拆题惯例三题分立）：考点 2 走标准 diffRef 题型（bd628f9 引入 L0 files_hint fail→die，2799230 修 fail→warn），⏳ 待首跑；考点 1（主考题）/考点 3 为 spec-review 题型 ⏸ 待适配（spec 三件套 gitignore 物化不可达 + 出题对象为 L2 审查船，见「spec-review 题型适配缺口」节）——适配激活前不计入基线分母。
- **2026-11-28 增补 4 题**（2026-11-26~28 船东报障/追责回灌：①relay 直连成功带 model_mismatch 误报——观测留痕通道要区分「已发生事件 vs 静态链构图」，ae8c544；②徽标 worst-wins 跨主体误伤（占位指纹三元组×孤儿 key 无销账×零调用方的清扫），审查线「worst-wins 聚合三问」+「显示侧让位必须同构改轮询签名」，1fb8330；③定宽列漏算 td 内边距触发省略号白点——CSS 视觉 bug 三不炸只能实机/截图抓，4d08532；④导入破坏性默认重做（设计审查类考题，含 ticket peek/consume 分离与 passphrase 不进快哈希产线教训），d4049fc。dry 全过）：**首跑已补（2026-11-28，glm-5-3-flash-260828 经沙箱网关链路 18921，4/4 全审出**，原文 runs/2026-11-28-firstrun-*.md）。首跑插曲两则：①初跑误用 mimo-v2.6-flash 撞 claude CLI unrecognized_model 硬拒（exit 1 四题全失败——runner 对模型 ID 无预检，报错可读性尚可；换 CLI 认识的模型名或网关侧别名可解）；②relay 题 91KB 材料撞 12min 默认超时，单题放宽 20min 后过——大文件题出题时同时定超时档。四题附带 5 条疑似新缺陷/改进候选（jittery 首样本 unverified 残留 / apply 在途 radio 竞态 / .mgsub 硬裁 / merge >16 包静默截断 / apply 成功后 reload 抛错误报失败）——待复核立卡。refs 均为本地 develop 提交，随下次 push 转远端可达。
- **2026-11-28 增补 5 题（第二批）**（11-24~26 探针/弹层整改批回灌：①thinking 参数 blanket 注入回归——共享 wire 层加供应商专属参数需全模型兼容面证据，自愈回退（400 窄条件剥参重发）是可复用模式，75b32ed→2eab764；②弹层 ✕ 空壳「一修三潜伏」——动态创建组件不得依赖加载期扫描，96edf43；③P1 严判与探针语义错位——「宁严勿松」按探针目的分档，345b127；④诊断探针运行前端 15s 超时——慢端点 timeoutMs 对号入座 + 客户端断开≠服务端失败文案，916c1df→a618bc7；⑤tsconfig.test 夹具类型两连——vitest 剥类型跑绿≠过类型通道的流程题（test-type-blindspot 续篇），177b9aa→4906485）：**首跑已补（2026-11-28，glm-5-3-flash-260828 经沙箱网关链路 18921，5/5 全审出**，原文 runs/2026-11-28-firstrun-*.md）。附带疑似缺陷 4 条待复核立卡（P4/P6/P9 关思考口径分裂 / loadUsageView 在途闸 / sumUsageTokens total_tokens 双计预算 / trend 占位 i18n 恒空白）；refs 均为本地 develop 提交且已 cat-file 验证可达（随下次 push 转远端可达）。


## 噪音测量（clean 对照，2026-10-30 起建立）

参照原论文的第二个评测维度（在已知干净代码上跑审查者、数误报）：选历史稳定文件（如 init 后零改动、扛过多轮全仓审查的 `src/util/diff.ts`、`src/util/jsonpath.ts`），用**中性 prompt**（不断言存在 bug，只要求「确证才报，没有就明说通过」）跑同一审查者。注意与考题 prompt 的差别：考题断言「之后补了一个修复」会诱导找茬，测噪音必须去掉该断言。首测：diff.ts **0 误报**；jsonpath.ts 报 2 个问题——**逐条实证均为真缺陷**（CORRECT-08），不是误报——「干净对照」的挑选本身要经得起审查，被审出的对照文件按其价值转为缺陷记录。**03:20 复跑（runs/noise-jsonpath-rerun.md）**：前两条精确复现（审查者自行读到 known-issues 的 CORRECT-08 登记并标注「已登记」），另报第 3 处同族缺陷（对象上下文用下标写入静默产键 `"0"`，tsx 实测坐实，已并入 CORRECT-08）。噪音报告见 runs/noise-*.md。

## 执行坑复盘（2026-10-30 效能卡批次，未成标准考题的过程坑）

来源：T14/T22/T24 执行会话（详见各卡 NOTES 与 memory `optimization-handoff-status`）。这些坑都被分支内验证链当场拦住（未逃过测试/运行），**没有「bug 在场 + 修复提交」对，无法按标准 schema 成题**——但每一类都是未来拆分/搬移类 PR 的真实审查点，堵法已落 REVIEW.md「拆分/搬移类 refactor」节；日后若有同类缺陷真正逃过审查（如 worker 拆分漏改门禁却蒙混合并），按上节流程以那时的 reviewRef 挖题入库。

1. **静态门禁扫描面未跟随文件搬家**（T22）：模板抽新模块后 ui-lint 仍按旧路径读 lan.ts，npm test 2 红（`--bg 在对方文件缺失` / 白名单条目全部不命中）。堵法：拆分 PR 必须同步所有按路径读源的静态门禁/生成脚本的文件清单——审查者对拆分 diff 先 grep 门禁里的文件名。先例：T04 的 SRC_UI 拼接模式。
2. **搬移函数的可见性接线遗漏**（T22）：`renderDeniedPage` 原为文件内私有函数，整函数逐字节搬进新模块后未加 `export`，lan.ts import 即 `SyntaxError: does not provide an export named`。教训：**对拍只覆盖搬移的内容，接线是新增面**——import/export/re-export 必须经 tsc + 运行验证，靠「逐字节搬了」的直觉不兜底。
3. **对拍脚本自身的行号边界**（T22）：切片 diff 两次切偏（多算 1 空行 / 少算函数尾 `}`），靠 diff 输出暴露。堵法：切片边界用首尾行内容 `assert` 锚定（`assert lines[360].startswith('export function renderMobilePage')`），不用裸行号。
4. **SIGTERM 杀网关不退**（T22 手测收尾）：`kill` 后 2 秒监听仍在，需 SIGKILL。AGENTS 硬规则 4「清理后核实再收工」的实战形态：杀完必须 `lsof -iTCP:<port> -sTCP:LISTEN` 复核，而不是假定信号生效。
5. **手测 API 三连 404/403**（T22 手测）：路由是 `/m` 非 `/m/`、入口参数是 `?token=` 非 `?t=`、manifest/icon 鉴权只认 cookie/Bearer（`?token=` 仅页面入口种 cookie；cookie 名还内嵌端口）。堵法：手测前先读路由与鉴权实现，参数名与路径不猜。
6. **跨域帮手按卡字面归属会成循环 import**（T24 预研）：卡点名两个「跨域帮手」的归属，实际真正跨域的是第三个（`resolveClientGatewayPort` 被②③双向使用）——按域归属必成 ②⇄③ 环，最终独立成 `ops/gateway-port.ts` 破环。教训：拆分卡动手前先画依赖方向图，卡上的归属是提示不是结论。
7. **接管 worktree 前必须核实活跃信号**（T13 撞车避让）：worktree 里已有非本会话的未提交改动时，用「文件 mtime 距今 + NOTES 是否仍是模板 + 有无 commit」判定对方是否在跑——本会话据此全程避让 T13 worktree，避免双 agent 同写。
8. **「gate 验证树 == 合并树」比较被流程自身破坏**（T13）：worker `git add -A` 把 worktree 本地 NOTES.md 带进分支，finish 又在 gate 之后用专用提交移除——HEAD 前进一提交但除 NOTES.md 外树不变；gate-skip 的「HEAD 相等」判定据此误判回落全量。堵法：比较树内容（`git diff --quiet A B -- . ':(exclude)NOTES.md'`）而非 sha 相等；凡树等值断言，必须把流程自身移动 HEAD 的环节（提交/移除/搬运）算进排除集。
9. **SIGKILL 后立即 kill(pid, 0) 判活不可靠**（T13 锁测试）：被杀进程在父进程 reap 前是僵尸，`kill(pid, 0)` 恒报存活——测试父进程阻塞在 execSync 期间永不 reap，锁等待方把僵尸当活持有者等满上限（实测挂 300s）。堵法：测试造「已死 pid」让占位进程自然退出并 await exit 事件后再写锁；审查测试类 PR 时对「spawn + kill + 立即判活」模式保持警惕。
10. **临时仓库夹具 .gitignore 与真实仓库不对齐**（T13）：mkRepo 漏了 `.agents/worktrees/` 忽略，主仓库一次 `git add -A` 把任务 worktree 收成 embedded repo（gitlink），finish 的基准分支清洁检查误报退出 1。堵法：夹具 ignore 清单与真实仓库对齐；主仓库 `add -A` 前先看 status 是否混入意外路径。
11. **负向场景夹具先自检前置状态**（T13 ③c）：造了「定时删锁的持有者」却没先创建锁文件，等待方首轮即拿到锁，「等待日志」断言必红。教训：造「X 中途发生」的夹具，先断言 X 前的状态真实存在。
12. **排序类前提未查证框架机制**（T21 预研）：审查报告断言 zz-quickwins「押文件名字典序」在 uninstall.test 之后跑，实际 vitest 按历史运行时长缓存排序（慢者先行，非字母序）——照卡实现的守卫会在排序漂移时误报/漏报。堵法：守卫写成与排序无关的不变量（mock 属主关系、不重复 mock）；「押某种顺序」类前提动手前查框架文档或实测。
13. **同一缺陷两机并行各自实现**（2026-10-30 develop 合并：daemon stderr 本地 fd 继承 7d21df0 vs 远程 daemon 侧接管 b542d8e；finish 锁心跳判活 vs 有界等待系互补需并集）：双头开发撞同一文件，合并成本高于双修收益——按文件分区派工（AGENTS.md 既有约定）；冲突解决先判「互补还是互斥」，互补取并集、互斥取验证更强的一侧。
14. **任务卡断言不作数**（05 卡声称 ensureProfile 缺陷「对照当前 HEAD 确认仍在」，实际已被 addService 重构消除，误报文案全仓无残留）：动手前亲自 grep 核实卡面每一条缺陷断言；评测循环产出的「活 bug 清单」同样会过期。
15. **顶层执行 main() 的脚本无法被测试 import**（orchestrator.mjs）：可测纯逻辑抽子模块 + 依赖注入（deps.mjs 的 spawnFn/log/die 注入模式），单测落子模块文件而不是硬啃入口脚本。
16. **模块级缓存在 isolate:false 单进程套件里被早前用例焐热**（catalogViewCache）：「冷启动必须序列化一次」断言因此恒红——先空跑一次对齐状态，再经公开失效点（clearKnownTable）强制重建；判别器设计成「第二次零成本」（buggy 版第二次也 miss）比「第一次有成本」更稳。
17. **全局 spy 计数法**（vi.spyOn(JSON,"stringify") 透传原实现 + payload 特征过滤 + finally mockRestore）：非模块 mock 不进跨文件注册表，isolate:false 下安全——给「全量序列化是否发生」类断言做判别器的实用手法。
18. **UTC 时间戳误判陈锁、手删活锁**（2026-10-29 合并接管会话）：finish 锁 time 是 ISO UTC，接管者把 `00:55Z` 读成本地 00:55 判「8 小时前陈锁」直接删——持有者实际活着（几分钟前刚起），并发 finish 侥幸双双落地无损坏。堵法：判陈锁先换算时区再验活（新锁看 beat 心跳）；非本人持有的 git 状态（MERGE_HEAD / 锁 / 他人暂存区）一律不动，删锁前必须核实属主 pid 已死。
19. **交接数字失真**（2026-10-29 test-gap-presets-sync 接管）：NOTES 与提交信息写「60 用例」，接手后实测 73——worker 中断前数字是草稿态，直接引用即失真。堵法：交接文档的计数/状态「写时实测」；接手者把卡面数字当线索不当事实（同 14）。
20. **管道尾退出码误判**（2026-10-30 coverage 取数）：`npm test | tail` 后 `$?` 是 tail 的 0——测试红了却判成功；且 vitest 失败跑不产 coverage 报告，双重误导连烧三次全量。堵法：退出码不经管道取（`set -o pipefail` 或命令与查看分开）；「该产出的报告没产出」本身就是失败信号。
21. **空列表语义是守卫的隐形开关**（任务二 orch-autopilot-goals 分支内自纠）：autopilot 判定复用 hintsOverlap，而它对空列表按「重叠」保守返回 true——项目未配置 corePaths/releasePaths 时 guarded 列表为空，所有提案卡被「命中核心路径」全量拒绝，autopilot 静默瘫痪。堵法：复用判定原语前先核空输入语义（保守原语在守卫侧会反转成「全拦」），空列表要么短路（`guarded.length &&`）要么显式分支。
22. **门禁 run 函数必须同步返回**（l0-gate-notify 分支内自纠）：runGates 消费 `const r = g.run()` 后直接把返回值透传给 passExtra——run 闭包写成 async 时拿到的是 Promise，skipped/reason 字段全部丢失，门禁静默降级。堵法：给 runGates 这类同步消费点加门禁时，先核消费侧的调用契约；async 诉求应在 run 外层 await，而不是把 async 闭包塞进同步槽位。
23. **资格判定必须与下游跳过行为一致**（2026-11-03 sail 首航，30 分钟 12 秒收帆）：sail 用 pending.length 判「有活可派」，但 drain 的引水闸/解析失败跳过会让卡原地不动——每轮派发空转、无进展计数 +1，3 轮熔断把还没开跑的航程砍了。堵法：上游「可派发」判定按下游真实语义逐张核（pilotageRequired + 解析可过），全不可派时走规划轮；无进展熔断器要把「合法的不动」（待引水是稳态）与「真卡死」（子进程坏掉）分开。
24. **共享状态上的差分观测要区分自因迁移与并发迁移**（2026-11-03 航海报告口径）：基线→终态 diff 把并行会话航期内合并的卡（running→merged）误标进本航次战果。堵法：多 agent 共享队列是常态，报告/审计/统计聚合先问「并发写者会往里塞什么」——只把自己造成的迁移（from pending / added / 本航次提案）计入，外部迁移单列披露。
25. **正则新增分支入 \b(...)\b 组先核尾部边界**（2026-11-03 ERA 签名首写即红，测试抓住未上树）：给 transient 签名加 era[_-]?negotiation 进既有 \b(...)\b 组，'ERA_NEGOTIATION_FAILED' 的尾随 _FAILED 让尾部 \b 永不失配（下划线是 word 字符）。堵法：往带边界锚的正则组里加「下划线连接的标识符」分支时，边界只放前导（\bera[_-]?negotiation）或对真实故障原文逐字验证。
26. **两个评测 runner 的默认口径相反，拿错=静默全量真跑**（2026-11-09 模型级容灾增补题入集）：验船师 runner（reviewer-eval.mjs）默认 dry-run 零消耗，主集 runner（scripts/gate/review-eval.mjs）**无 --list 旗标、裸跑默认就是全量真跑**——按上一台的口径敲 `--list` 被当未知旗标忽略、直接进入全量（每题最长 15min 超时，疑似卡死实为在跑）。堵法：主集校验一律 `--dry --case <id>`；管道 `| tail` 吞掉退出码把误跑当挂死排查（教训 20 同族——先确认进程在干什么再当故障处理）。

## 配方类教训（不入题库）

以下属「怎么做」而非「审出什么」，不构成审查考题，记录供复用：

- **webdav/引擎类 join E2E 必须喂真实信封**：joinExistingTarget 对远端包做 KDF 验口令，手捏 JSON 信封过不了——测试用 localdir 临时谱系（同口令真推一次）生成 manifest/blob 喂假 DAV（2026-11-29 sync-webdav-polish）。
- **解除类操作工业级语义模板**：仅本机退出 + 自动备份（sync.json.bak-时间戳）+ 审计（不含口令）+ 两步确认；网盘谱系与其他机器零影响（2026-11-29 船东拍板，/sync/detach）。
- **发布窗口产物验证**：release-verify.mjs 在大陆网络可能静默挂起（超时即杀换人工清点），大包下载用 `curl --http1.1 --retry 3 -C -` 断点续传（v1.8.2/v1.8.3 两度应验）。

## 已删题台账

- 2026-10-relay-failover-observability（2026-11-30 删）：reviewRef/fixedBy 指向 bf730c6，对象不在本仓历史（疑 rebase 前的提交），全量 --dry/跑分必炸；修复内容（CORRECT-09 failover 三处可观测性 lie）已在 README 上方 failover 相关行有覆盖。
