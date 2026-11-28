import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { atomicWrite } from './fsx.js'
import { instanceIdPath } from './paths.js'

let cached: string | null = null
let cachedPath: string | null = null

/** 实例唯一标识（附近电脑发现应答的 id 字段）：区分同机多实例与同名同端口的不同机器。
 *  每个实例 home 一个（沙箱经 MODELRDOCK_FAKE_HOME 天然隔离）；进程内缓存 + 持久落盘。
 *  缓存按路径键控：测试/多沙箱进程会切换 MODELRDOCK_FAKE_HOME，跨 home 复用缓存会让
 *  两台「机器」广告同一个 id（exclude 互伤）。刻意不入 config.toml——config 会被多机同步带走，会撞号。 */
export function getInstanceId(): string {
  const file = instanceIdPath()
  if (cached && cachedPath === file) return cached
  try {
    const v = readFileSync(file, 'utf8').trim()
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) {
      cached = v
      cachedPath = file
      return v
    }
  } catch {
    /* 缺失/损坏即重建 */
  }
  const id = randomUUID()
  // 落盘失败不阻断使用（只读盘/只读 FS 等场景退化为进程级标识，下次再试）
  void atomicWrite(file, id + '\n').catch(() => {})
  cached = id
  cachedPath = file
  return id
}
