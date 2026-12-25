# 引擎发版与升级（Releasing）

> 本文是 Dockmaster 引擎维护者的发版手册。宿主项目的发版流程由宿主自己的
> `workflow.json` / `project/` 定义，不在这里。

## 1. 版本权威源

| 位置 | 角色 |
|---|---|
| `.dockmaster/engine-manifest.json` 的 `version` | **权威源** |
| `package.json` 的 `version` | 镜像（有测试锁死一致） |
| `.dockmaster/engine.lock.json` 的 `engine.version` | 生成物（refresh-lock 写入） |
| `CHANGELOG.md` | 人读的变更记录 |

发版步骤：

1. 在 `develop` 上更新 `engine-manifest.json` 的 `version`；
2. 同步 `package.json` 的 `version`；
3. 补 `CHANGELOG.md`；
4. 跑 `node .dockmaster/scripts/init.mjs refresh-lock`；
5. 跑完整门禁（见 §3）；
6. 经人工授权把 `develop` 合入 `main`（发布分支），在 `main` 上复跑门禁后打 tag：`v<version>`（tag 永远人工，不自动 push）。

## 2. 锁与引擎面

`engine.lock.json` 覆盖 `manifest.engine.code/templates/tests/docs` 加 manifest 自身。
文本按 LF 归一再哈希，所以 LF/CRLF 检出不会假漂移。

- 改引擎面后**必须** `refresh-lock`；
- `doctor` 把锁漂移判为 error（开发期可临时 `AGENTS_ALLOW_LOCK_DRIFT=1` 降级为 warn）；
- 升级宿主时 `init upgrade --from <本仓> --dry-run` 先看清单，再执行。

## 3. 发版门禁

```bash
node .dockmaster/project/gate/test-gate.mjs
```

这是唯一权威门禁，已串起引擎自测、portability、skill、host 漂移、metrics 与 doctor；CI 在 Ubuntu/Windows（Node 22/24）与 macOS（Node 24）上跑的就是它。单项检查只用于定位，不要另立一套门禁清单。

完整的发布授权与命令白名单见 `.dockmaster/workflows/release.md`。

## 4. 升级宿主项目

```bash
# 在宿主项目根
node .dockmaster/scripts/init.mjs upgrade --from <Dockmaster 母仓路径> --dry-run
node .dockmaster/scripts/init.mjs upgrade --from <Dockmaster 母仓路径>
node .dockmaster/scripts/init.mjs doctor
```

`upgrade` 只覆盖 `manifest.engine.*`；宿主的 `workflow.json`、`project/`、项目技能永不覆盖。
升级是加法：源清单里删除的引擎文件不会从宿主删除，需要时按 doctor 的锁漂移报告人工清理。

## 5. 新宿主安装

```bash
# 在目标项目根（宿主有没有自己的 .agents/ 都不冲突——引擎住 .dockmaster/ 自有命名空间）
cp -r <Dockmaster 母仓>/.dockmaster .
node .dockmaster/scripts/init.mjs new       # 四步闭环（详见 docs/portability.md §5）
node .dockmaster/scripts/init.mjs doctor    # 按提示补 testCmd / protectedPorts
```

`new` 是唯一正确的接入入口：整目录拷贝会带来母仓的 `workflow.json` 与 `project/`（母仓的
宿主配置，不属于引擎发行面），`new` 负责把项目面重置为中性骨架、清掉母仓运行期残留、
按探测链重建配置——普通 `init` 对已有配置原样保留，做不到这一点。

存量宿主升级引擎面不用 `cp -r`：用 `node .dockmaster/scripts/init.mjs upgrade --from <母仓路径>`，
只覆盖 `engine.*`，`project.*` 永不删除（见 §4）。
