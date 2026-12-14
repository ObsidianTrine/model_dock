import os from 'node:os'
import path from 'node:path'

/** 支持测试环境重定向 home（MODELRDOCK_FAKE_HOME），所有模块须经由此函数取 home */
export function homeDir(): string {
  return process.env.MODELRDOCK_FAKE_HOME || os.homedir()
}

export function modeldockDir(): string {
  return process.env.MODELRDOCK_HOME || path.join(homeDir(), '.modeldock')
}

export const configPath = () => path.join(modeldockDir(), 'config.toml')
export const secretsPath = () => path.join(modeldockDir(), 'secrets.json')
export const presetsJsonPath = () => path.join(modeldockDir(), 'presets.json')
/** presets.json 写互斥锁（review 2026-12-14 P2）：同步整包/追加导入与 evolve 沉淀三个写者此前各持
 *  不同锁（config 锁内 / 无锁 / evolve 锁），读改写互相覆盖会无声丢预设；统一收拢到本锁（最内层，
 *  config/evolve 锁绝不反过来套它，无死锁面） */
export const presetsLockPath = () => presetsJsonPath() + '.lock'
export const backupsDir = () => path.join(modeldockDir(), 'backups')
export const logsDir = () => path.join(modeldockDir(), 'logs')
export const gatewayStatePath = () => path.join(modeldockDir(), 'gateway.json')
/** 网关单实例锁（审计 P-06b）：daemon 启动时 O_EXCL 抢占，进程退出时释放；崩溃残留按 pid 判活接管 */
export const gatewayLockPath = () => path.join(modeldockDir(), 'gateway.lock')
/** 多机同步本机凭据（docs/design/design-cloud-sync.md §4.4）：与被同步的 config.toml 分文件，凭据不随包同步 */
export const syncJsonPath = () => path.join(modeldockDir(), 'sync.json')
/** 实例唯一标识（附近电脑发现区分同机多实例）：独立小文件存 UUID，不入 sync 资产白名单 */
export const instanceIdPath = () => path.join(modeldockDir(), 'instance-id')
/** 法定节假日（holiday-cn）数据缓存：拉取结果 + 已并入 config 的数据指纹 */
export const holidaysCachePath = () => path.join(modeldockDir(), 'holidays-cn.json')
/** 模型元数据目录（models.dev 社区数据）缓存：refreshCatalog 的拉取结果 */
export const modelCatalogCachePath = () => path.join(modeldockDir(), 'model-catalog.json')
/** 模型单价用户覆盖（USD / 百万 token）：models.dev 官方牌价与实际折扣/套餐不符时在此覆盖 */
export const pricingJsonPath = () => path.join(modeldockDir(), 'pricing.json')
/** 模型元数据沉淀层（L4，实测固化值；schema 见 spec model-meta-evolution design §2.2，读写纪律同 config.toml） */
export const modelMetaPath = () => path.join(modeldockDir(), 'model-meta.json')
/** 元数据自进化工作目录：提案队列（proposals/）+ 状态账本（state.json，冷却/拒绝记忆）+ 事件留痕（events.jsonl） */
export const evolutionDir = () => path.join(modeldockDir(), 'evolution')
export const evolutionProposalsDir = () => path.join(evolutionDir(), 'proposals')
export const evolutionStatePath = () => path.join(evolutionDir(), 'state.json')
export const evolutionEventsPath = () => path.join(evolutionDir(), 'events.jsonl')
/** 更新预取 staging（单版本槽：下载中/已就绪的适配安装包 + meta.json；见 src/update/staging.ts） */
export const updatesStagingDir = () => path.join(modeldockDir(), 'updates', 'staging')
/** 更新还原回滚目录（win-setup 旧版 exe 备份落点：<dir>/<version>/；mac/bare 旧版留安装位置 .old，见 src/update/rollback.ts） */
export const updatesRollbackDir = () => path.join(modeldockDir(), 'updates', 'rollback')
/** 更新还原账本（单槽位：上一版产物索引 + 版本/形态；见 src/update/rollback.ts） */
export const rollbackLedgerPath = () => path.join(modeldockDir(), 'updates', 'rollback.json')

/** 展开 ~ 前缀（用户在 config 里写的相对家目录路径） */
export function expandHome(p: string): string {
  if (p === '~') return homeDir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homeDir(), p.slice(2))
  return p
}

/** 展开 ~ 到【真实系统主目录】（os.homedir()，无视沙箱重定向）：专用于「用户指向机器上真实
 *  文件」的路径——典型是多机同步的网盘目录。expandHome 的 ~ 按沙箱语义展开（FAKE_HOME 下
 *  落进沙箱，测试隔离依赖它），但同步目标是真实网盘的挂载点，展开进沙箱等于指到一个不存在的
 *  目录——2026-11-28 dev 沙箱实测：向导填 ~/Library/CloudStorage/… 报「目录不存在」。
 *  测试注意：真实 home 下的路径在用例里只做只读预检，不得对其写盘（写入门禁 + 测试纪律）。 */
export function expandRealHome(p: string): string {
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2))
  return p
}

/** 用户可见的展示路径：仅对真实系统 home 缩写为 ~。沙箱/自定义目录（MODELRDOCK_FAKE_HOME、
 *  MODELRDOCK_HOME）保持绝对路径——对它们缩写会把提示又变回误导性的 ~/.modeldock */
export function displayPath(p: string): string {
  const realHome = os.homedir()
  // 分隔符兼容 `[\\/]`：path.join 在 Windows 产 `\`，仅匹配 `/` 时永不缩写
  const underHome = p.startsWith(realHome + '/') || p.startsWith(realHome + '\\')
  return p === realHome || underHome ? '~' + p.slice(realHome.length) : p
}

/**
 * dsh 的 harness home 目录。与 dsh 自身解析规则一致：`$DSH_HOME` > `~/.dsh`。
 * 测试（MODELRDOCK_FAKE_HOME）下强制走 fake home，避免宿主机 DSH_HOME 泄漏进测试。
 */
export function dshHomeDir(): string {
  if (!process.env.MODELRDOCK_FAKE_HOME && process.env.DSH_HOME) {
    return expandHome(process.env.DSH_HOME)
  }
  return path.join(homeDir(), '.dsh')
}

/** 沙箱模式（MODELRDOCK_FAKE_HOME）下安装子进程的全局落点：npm 全局安装经 npm_config_prefix
 *  重定向到这里，包与 shim 都落沙箱内、不碰宿主全局 prefix（宿主 nvm/npm 全局目录）。
 *  非沙箱（生产/真机）返回 null——安装行为完全不变。 */
export function sandboxNpmPrefix(): string | null {
  return process.env.MODELRDOCK_FAKE_HOME ? path.join(modeldockDir(), 'npm-global') : null
}

/** 沙箱内 npm 缓存目录：与 prefix 同理收进沙箱，避免真机 ~/.npm 被测试安装写进缓存与日志 */
export function sandboxNpmCache(): string | null {
  return process.env.MODELRDOCK_FAKE_HOME ? path.join(modeldockDir(), 'npm-cache') : null
}

/** 沙箱 npm 全局 shim 所在目录（unix 是 prefix/bin，win 平铺在 prefix 根）：
 *  commandOnPathResolved 靠它看见装进沙箱的客户端。 */
export function sandboxNpmBinDir(): string | null {
  const prefix = sandboxNpmPrefix()
  if (!prefix) return null
  return process.platform === 'win32' ? prefix : path.join(prefix, 'bin')
}
