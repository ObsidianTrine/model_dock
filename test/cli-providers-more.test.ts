import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { once } from 'node:events'
import { fakeHome } from './helpers.js'
import {
  cmdModelCatalogRefresh,
  cmdModelFallback,
  cmdModelList,
  cmdModelRefresh,
  cmdModelSet,
  cmdProviderAdd,
  cmdProviderList,
  cmdProviderRm,
  cmdProviderSetKey,
  cmdProviderTest,
} from '../src/cli/providers.js'
import { loadConfig, mutateConfig } from '../src/config/store.js'
import { getSecret, providerKeyRefs, setSecret } from '../src/config/secrets.js'
import { clearPricingMemo } from '../src/gateway/pricing.js'
import { configPath, pricingJsonPath, secretsPath } from '../src/util/paths.js'
import { readProbeLedger, recordProbeLedgerEntry } from '../src/gateway/probe/ledger.js'

// cli/providers.ts 命令壳补测（cmdProviderAdd 已由 ops-addservice.test.ts 覆盖两条委托路径）：
// 这里补 list/rm/set-key/model 系列与 add 的未知预设分支。纪律：
// ① 零 vi.mock（跨文件雷区）；key 用 'plain:' 引用避开 secrets.json 落盘（deleteSecret 对 plain
//    是 no-op，实测安全），set-key 用例固定 file 后端验证真实 setSecret。
// ② 不触网：cmdModelRefresh 用「provider 不存在」在 fetch 之前抛错；one-api 类网络分支不碰。
// ③ process.exit 桩转异常（attach-cli.test.ts 同款）。
// ④ 跨文件 mock 纪律：uninstall.test.ts 会把 config/secrets.js 的 deleteSecret mock 成桩。
//    本文件按字母序先于 uninstall 加载（c < u，与既有 store.test 等同款顺序依赖），本文件的
//    import 绑定与 providers.js 自身的 deleteSecret 引用均为真实实现，rm 用例的「file 后端
//    密钥真删」断言才成立；本文件不重复 vi.mock 该模块（同一模块禁止双文件 mock）。

class ExitError extends Error {
  constructor(public code: number | undefined) {
    super(`exit:${code}`)
  }
}

let logs: string[] = []
let errs: string[] = []
function captureConsole(): void {
  logs = []
  errs = []
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
    logs.push(a.map(String).join(' '))
  })
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    errs.push(a.map(String).join(' '))
  })
}

function stubExit(): void {
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new ExitError(code)
  }) as never)
}

afterEach(() => {
  vi.mocked(process.exit).mockRestore?.()
  vi.mocked(console.log).mockRestore?.()
  vi.mocked(console.error).mockRestore?.()
})

async function seedProvider(): Promise<void> {
  await mutateConfig((c) => {
    c.security = { store: 'file' }
    c.providers['pv'] = {
      name: 'PV',
      base_url: 'https://api.example.com',
      protocol: 'anthropic',
      auth_style: 'bearer',
      key_ref: 'plain:sk-pv',
    }
  })
}

/** file 后端 provider：key_ref 指向真实 secrets 条目（--add 建池迁移用例要验证迁移后的 ref 可读回） */
async function seedFileProvider(keyRef = 'file:pv', key = 'sk-pv'): Promise<void> {
  await setSecret(keyRef.slice('file:'.length), key, 'file')
  await mutateConfig((c) => {
    c.security = { store: 'file' }
    c.providers['pv'] = {
      name: 'PV',
      base_url: 'https://api.example.com',
      protocol: 'anthropic',
      auth_style: 'bearer',
      key_ref: keyRef,
    }
  })
}

describe('cmdProviderAdd 未知预设', () => {
  it('预设 id 不存在：exit(1) 并列明可用预设', async () => {
    const h = fakeHome()
    stubExit()
    captureConsole()
    try {
      await expect(cmdProviderAdd('nope', { key: 'k', yes: true, noFetch: true })).rejects.toBeInstanceOf(ExitError)
      expect(errs.join('\n')).toContain('未知预设')
      expect(errs.join('\n')).toContain('可用预设')
    } finally {
      h.restore()
    }
  })
})

describe('cmdProviderAdd 拉取统计与 profile 复用', () => {
  it('拉取统计 = 重读配置的实际条数（不得用拉取前旧快照报「共 0 个」）', async () => {
    const h = fakeHome()
    // 本地 mock 上游（listen(0) 随机端口，同 fetch.test.ts 配方）：返回 2 个模型
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'ma' }, { id: 'mb' }] }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as { port: number }).port
    captureConsole()
    try {
      await mutateConfig((c) => {
        c.security = { store: 'file' }
      })
      await cmdProviderAdd(undefined, { baseUrl: `http://127.0.0.1:${port}/v1`, protocol: 'openai', auth: 'bearer', key: 'sk-add', yes: true })
      const cfg = await loadConfig()
      const pid = Object.keys(cfg.providers).find((k) => cfg.providers[k]!.base_url.includes(String(port)))
      expect(pid).toBeDefined()
      const actual = Object.keys(cfg.providers[pid!]!.models ?? {}).length
      expect(actual).toBe(2)
      const out = logs.join('\n')
      expect(out).toContain(`共 ${actual} 个`)
      expect(out).not.toContain('共 0 个')
    } finally {
      server.closeAllConnections?.()
      server.close()
      h.restore()
    }
  })

  it('auto-<id> 路由已存在：复用不劫持，active_profile 不被改写，无误报「已创建」', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await mutateConfig((c) => {
        c.security = { store: 'file' }
        c.providers['other'] = { name: 'Other', base_url: 'https://other.example.com', protocol: 'openai', auth_style: 'bearer', key_ref: 'plain:' }
        c.profiles['auto-custom'] = { name: 'auto-custom', provider: 'other' }
        c.active_profile = 'auto-custom'
      })
      await cmdProviderAdd(undefined, { baseUrl: 'https://add.example.com/v1', protocol: 'openai', auth: 'bearer', key: 'sk-x', yes: true, noFetch: true })
      const cfg = await loadConfig()
      expect(cfg.providers['custom']).toBeDefined()
      expect(cfg.profiles['auto-custom']!.provider).toBe('other') // 复用而非重建指向
      expect(cfg.active_profile).toBe('auto-custom') // active 非空时不切换
      const out = logs.join('\n')
      expect(out).toContain('已添加')
      expect(out).not.toContain('已创建并设为默认路由')
    } finally {
      h.restore()
    }
  })
})

describe('cmdProviderList', () => {
  it('空：提示添加入口', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await cmdProviderList()
      expect(logs.join('\n')).toContain('暂无 provider')
    } finally {
      h.restore()
    }
  })

  it('非空：active 路由的 provider 标 *，key 脱敏', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await seedProvider()
      await mutateConfig((c) => {
        c.providers['pv2'] = { name: 'PV2', base_url: 'https://api2.example.com', protocol: 'openai', auth_style: 'bearer', key_ref: 'env:MD_LIST_MISSING' }
        c.profiles['p1'] = { name: 'p1', provider: 'pv' }
        c.active_profile = 'p1'
      })
      await cmdProviderList()
      const out = logs.join('\n')
      expect(out).toContain('pv *')
      expect(out).toContain('***') // maskSecret：短凭据整段隐藏
      expect(out).toContain('(未设置)')
    } finally {
      h.restore()
    }
  })
})

describe('cmdProviderList 坏 key_ref 降级（卡 30）', () => {
  it('坏 key_ref 条目不炸整表：降级 (不可读)，其余条目照常', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await seedProvider()
      await mutateConfig((c) => {
        c.providers['pv-bad'] = { name: 'BAD', base_url: 'https://bad.example.com', protocol: 'openai', auth_style: 'bearer', key_ref: 123 as unknown as string }
        c.providers['pv-none'] = { name: 'NONE', base_url: 'https://none.example.com', protocol: 'openai', auth_style: 'bearer', key_ref: undefined as unknown as string }
      })
      await cmdProviderList() // 此前单坏条目 getSecret 抛 SecretsError 穿透整条命令
      const out = logs.join('\n')
      expect(out).toContain('pv-bad')
      expect(out).toContain('pv-none')
      expect(out).toContain('(不可读)')
      expect(out).toContain('pv ') // 好条目照常显示
    } finally {
      h.restore()
    }
  })
})

describe('cmdProviderRm', () => {
  it('不存在：exit(1)', async () => {
    const h = fakeHome()
    stubExit()
    captureConsole()
    try {
      await expect(cmdProviderRm('ghost')).rejects.toBeInstanceOf(ExitError)
      expect(errs.join('\n')).toContain('不存在')
    } finally {
      h.restore()
    }
  })

  it('被 harness 钉定引用：exit(1) 并提示先解钉', async () => {
    const h = fakeHome()
    stubExit()
    captureConsole()
    try {
      await seedProvider()
      await mutateConfig((c) => {
        c.profiles['p1'] = { name: 'p1', provider: 'pv' }
        c.harness['generic-env'] = { mode: 'gateway', route: 'p1', token: 't' }
      })
      await expect(cmdProviderRm('pv')).rejects.toBeInstanceOf(ExitError)
      expect(errs.join('\n')).toContain('钉定')
    } finally {
      h.restore()
    }
  })

  it('无引用：删除 provider（连带级联清理），file 后端密钥条目一并清除', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await seedProvider()
      // 换成真实 file 引用：验证 rm 走 deleteSecret 真删（plain 引用是 no-op，覆盖不到）
      await setSecret('pv', 'sk-to-rm', 'file')
      await mutateConfig((c) => {
        c.providers['pv']!.key_ref = 'file:pv'
      })
      await cmdProviderRm('pv')
      const cfg = await loadConfig()
      expect(cfg.providers['pv']).toBeUndefined()
      expect(logs.join('\n')).toContain('已删除')
      // secrets.json 里的条目随 deleteSecret 清除（Windows DPAPI 批量形态同样只是 JSON 表）
      const store = JSON.parse(fs.readFileSync(secretsPath(), 'utf8')) as Record<string, string>
      expect(store).not.toHaveProperty('pv')
    } finally {
      h.restore()
    }
  })

  it('多 key 池（keys[] + 池存在时残留的 key_ref）：rm 后全部密钥条目清净（P1-2 回归）', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await seedProvider()
      // 池 2 把 file 引用 + key_ref 旧引用（--add 追加不清 key_ref，两处并存是常态）：
      // rm 必须全删（旧实现只删 key_ref 单条，池内引用在钥匙环残留成孤儿）
      await setSecret('pv-k1', 'sk-pool-1', 'file')
      await setSecret('pv-k2', 'sk-pool-2', 'file')
      await setSecret('pv-legacy', 'sk-legacy', 'file')
      await mutateConfig((c) => {
        c.providers['pv']!.key_ref = 'file:pv-legacy'
        c.providers['pv']!.keys = ['file:pv-k1', 'file:pv-k2']
      })
      await cmdProviderRm('pv')
      const cfg = await loadConfig()
      expect(cfg.providers['pv']).toBeUndefined()
      // secrets.json 里的条目随 deleteSecret 清除（Windows DPAPI 批量形态同样只是 JSON 表）
      const store = JSON.parse(fs.readFileSync(secretsPath(), 'utf8')) as Record<string, string>
      expect(store).not.toHaveProperty('pv-k1')
      expect(store).not.toHaveProperty('pv-k2')
      expect(store).not.toHaveProperty('pv-legacy')
    } finally {
      h.restore()
    }
  })

  it('配置写失败：key 不被先行删除（提交序必须先配置后密钥）', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await seedProvider()
      await setSecret('pv', 'sk-order-guard', 'file')
      await mutateConfig((c) => {
        c.providers['pv']!.key_ref = 'file:pv'
      })
      // 诱发 mutateConfig 失败：不经 vi.mock（uninstall.test 持有 secrets 模块 mock，跨文件雷区）、
      // 不等 10s 锁超时——seed 一个 fallback 为字符串的 profile，让 removeProviderCascade 的
      // prof.fallback?.some 自然抛 TypeError。失败发生在「配置写」阶段：正确提交序是先配置写，
      // 失败即整体中止，key 必须原样保留；若实现先删密钥后写配置，本用例的 key 断言即红。
      await mutateConfig((c) => {
        c.profiles['pX'] = { name: 'pX', provider: 'other' }
        ;(c.profiles['pX'] as { fallback?: unknown }).fallback = 'bogus'
      })
      await expect(cmdProviderRm('pv')).rejects.toThrow()
      const cfg = await loadConfig()
      expect(cfg.providers['pv']).toBeDefined() // 配置写失败 = 原子回滚，provider 还在
      expect(await getSecret('file:pv')).toBe('sk-order-guard') // 密钥未被先行删除
      const store = JSON.parse(fs.readFileSync(secretsPath(), 'utf8')) as Record<string, string>
      expect(store).toHaveProperty('pv')
    } finally {
      h.restore()
    }
  })
})

describe('cmdProviderSetKey', () => {
  it('不存在：exit(1)', async () => {
    const h = fakeHome()
    stubExit()
    captureConsole()
    try {
      await expect(cmdProviderSetKey('ghost', { key: 'sk-x' })).rejects.toBeInstanceOf(ExitError)
      expect(errs.join('\n')).toContain('不存在')
    } finally {
      h.restore()
    }
  })

  it('成功：key 写入 file 后端，config 只存引用且可读回', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await seedProvider()
      await cmdProviderSetKey('pv', { key: 'sk-new-key' })
      const cfg = await loadConfig()
      expect(cfg.providers['pv']!.key_ref.startsWith('file:')).toBe(true)
      expect(await getSecret(cfg.providers['pv']!.key_ref)).toBe('sk-new-key')
      expect(logs.join('\n')).toContain('key 已更新')
    } finally {
      h.restore()
    }
  })

  // --add 建池迁移（2026-11-12 审查 P1-2）：单 key provider 首次 --add 时原 key_ref 必须并入
  // 池首——providerKeyRefs 池非空只认 keys，不迁移则原 key 静默退出轮转、提示语掩盖池=1 真相
  it('--add 单 key provider 首次建池：原 key_ref 迁入池首，轮转含两把（第 2 把提示）', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await seedFileProvider()
      await cmdProviderSetKey('pv', { key: 'sk-second', add: true })
      const cfg = await loadConfig()
      expect(cfg.providers['pv']!.keys).toEqual(['file:pv', 'file:pv-k2'])
      expect(cfg.providers['pv']!.key_ref).toBe('file:pv') // key_ref 保持原值（展示/删除口径不动）
      expect(await getSecret('file:pv')).toBe('sk-pv') // 原 key 密文未被覆盖
      expect(await getSecret('file:pv-k2')).toBe('sk-second')
      // 读取口径：轮转清单 = 池两把（迁移前这里只有新 key 一把，原 key 静默出局）
      expect(providerKeyRefs(cfg.providers['pv']!)).toEqual(['file:pv', 'file:pv-k2'])
      expect(logs.join('\n')).toContain('第 2 把')
    } finally {
      h.restore()
    }
  })

  it('--add 已有池：纯尾插不重复迁移，槽位编号连续', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await seedFileProvider()
      await cmdProviderSetKey('pv', { key: 'sk-second', add: true })
      await cmdProviderSetKey('pv', { key: 'sk-third', add: true })
      const cfg = await loadConfig()
      expect(cfg.providers['pv']!.keys).toEqual(['file:pv', 'file:pv-k2', 'file:pv-k3'])
      expect(cfg.providers['pv']!.key_ref).toBe('file:pv')
      expect(logs.join('\n')).toContain('第 3 把')
    } finally {
      h.restore()
    }
  })

  it('--add 盘上 keys 为空数组（回落 key_ref 读取）：建池同样迁移', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await seedFileProvider()
      await mutateConfig((c) => {
        c.providers['pv'].keys = []
      })
      await cmdProviderSetKey('pv', { key: 'sk-second', add: true })
      const cfg = await loadConfig()
      expect(cfg.providers['pv']!.keys).toEqual(['file:pv', 'file:pv-k2'])
    } finally {
      h.restore()
    }
  })
})

describe('cmdModelList', () => {
  it('provider 不存在：exit(1)', async () => {
    const h = fakeHome()
    stubExit()
    captureConsole()
    try {
      await expect(cmdModelList('ghost')).rejects.toBeInstanceOf(ExitError)
      expect(errs.join('\n')).toContain('不存在')
    } finally {
      h.restore()
    }
  })

  it('空目录 (空) 行 + 有模型的行同表输出', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await seedProvider()
      await mutateConfig((c) => {
        c.providers['pv'].models = { m1: { display_name: 'M1', context_window: 100, max_output: 10, capabilities: ['tools'], source: 'manual' } }
        c.providers['pv2'] = { name: 'PV2', base_url: 'https://api2.example.com', protocol: 'openai', auth_style: 'bearer', key_ref: 'plain:' }
      })
      await cmdModelList()
      const out = logs.join('\n')
      expect(out).toContain('m1')
      expect(out).toContain('(空)')
      expect(out).toContain('pv2')
    } finally {
      h.restore()
    }
  })
})

describe('cmdModelRefresh', () => {
  it('provider 不存在：fetch 前即失败，exitWithError 带可操作提示（不触网）', async () => {
    const h = fakeHome()
    stubExit()
    captureConsole()
    try {
      await expect(cmdModelRefresh('ghost')).rejects.toBeInstanceOf(ExitError)
      expect(errs.join('\n')).toContain('不存在')
      expect(errs.join('\n')).toContain('提示')
    } finally {
      h.restore()
    }
  })
})

describe('cmdModelSet 参数校验与写入', () => {
  it('--ctx 非正整数：exit(1) 带示例提示', async () => {
    const h = fakeHome()
    stubExit()
    captureConsole()
    try {
      await expect(cmdModelSet('pv', 'm1', { ctx: 0 })).rejects.toBeInstanceOf(ExitError)
      expect(errs.join('\n')).toContain('正整数')
    } finally {
      h.restore()
    }
  })

  it('--max-out 非法：exit(1)', async () => {
    const h = fakeHome()
    stubExit()
    captureConsole()
    try {
      await expect(cmdModelSet('pv', 'm1', { maxOut: -1 })).rejects.toBeInstanceOf(ExitError)
      expect(errs.join('\n')).toContain('正整数')
    } finally {
      h.restore()
    }
  })

  it('provider 不存在：mutateConfig 内抛错透传（不 exit）', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await expect(cmdModelSet('ghost', 'm1', { ctx: 100 })).rejects.toThrow('不存在')
    } finally {
      h.restore()
    }
  })

  it('成功：元数据按选项写入，cap 逗号拆分并去空白', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await seedProvider()
      await cmdModelSet('pv', 'm1', { ctx: 200000, maxOut: 8000, display: 'M One', cap: 'tools, vision,,reasoning ' })
      const cfg = await loadConfig()
      expect(cfg.providers['pv']!.models!['m1']).toMatchObject({
        context_window: 200000,
        max_output: 8000,
        display_name: 'M One',
        capabilities: ['tools', 'vision', 'reasoning'],
        source: 'manual',
      })
      expect(logs.join('\n')).toContain('元数据已更新')
    } finally {
      h.restore()
    }
  })
})

describe('cmdModelCatalogRefresh', () => {
  it('环境变量停用：exit(1) 并提示去开关重试', async () => {
    const h = fakeHome()
    stubExit()
    captureConsole()
    const saved = process.env.MODELRDOCK_DISABLE_CATALOG_FETCH
    process.env.MODELRDOCK_DISABLE_CATALOG_FETCH = '1'
    try {
      await expect(cmdModelCatalogRefresh()).rejects.toBeInstanceOf(ExitError)
      expect(errs.join('\n')).toContain('MODELRDOCK_DISABLE_CATALOG_FETCH')
    } finally {
      if (saved === undefined) delete process.env.MODELRDOCK_DISABLE_CATALOG_FETCH
      else process.env.MODELRDOCK_DISABLE_CATALOG_FETCH = saved
      h.restore()
    }
  })
})

describe('cmdModelFallback', () => {
  // 价格数据走手写 pricing.json（lookupPrice 会查 models.dev 目录兜底，手写保证确定性）；
  // 写后必须 clearPricingMemo——5s 指纹回验窗内 memo 命中会吞掉新文件（含 missing→存在）
  function seedPrices(entries: Record<string, { input: number; output: number }>): void {
    fs.mkdirSync(path.dirname(pricingJsonPath()), { recursive: true })
    fs.writeFileSync(pricingJsonPath(), JSON.stringify(entries), 'utf8')
    clearPricingMemo()
  }

  async function seedFbProvider(): Promise<void> {
    await mutateConfig((c) => {
      c.security = { store: 'file' }
      c.providers['fb'] = {
        name: 'FB',
        base_url: 'https://api.example.com',
        protocol: 'anthropic',
        auth_style: 'bearer',
        key_ref: 'plain:sk-fb',
        models: { m1: { source: 'manual' }, m2: { source: 'manual' }, m3: { source: 'manual' } },
      }
    })
  }

  it('配置一条合法映射：model_fallback 落盘，成功输出含触发条件说明', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      seedPrices({ m1: { input: 1, output: 2 }, m2: { input: 1, output: 2 } })
      await seedFbProvider()
      await cmdModelFallback('fb', 'm1', 'm2', {})
      const cfg = await loadConfig()
      expect(cfg.providers['fb']!.model_fallback).toEqual({ m1: 'm2' })
      const out = logs.join('\n')
      expect(out).toContain('已配置模型容灾：m1 → m2')
      expect(out).toContain('额度耗尽')
    } finally {
      h.restore()
    }
  })

  it('价格差超限未 --force：exit(1)，报错含「超限」与 --force 提示行，且不落盘', async () => {
    const h = fakeHome()
    stubExit()
    captureConsole()
    try {
      seedPrices({ m1: { input: 1, output: 2 }, m3: { input: 10, output: 20 } })
      await seedFbProvider()
      await expect(cmdModelFallback('fb', 'm1', 'm3', {})).rejects.toBeInstanceOf(ExitError)
      expect(errs.join('\n')).toContain('超限')
      expect(errs.join('\n')).toContain('--force')
      const cfg = await loadConfig()
      expect(cfg.providers['fb']!.model_fallback).toBeUndefined()
    } finally {
      h.restore()
    }
  })

  it('价格差超限 --force：落盘 + 黄字警告随行（确认放行）', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      seedPrices({ m1: { input: 1, output: 2 }, m3: { input: 10, output: 20 } })
      await seedFbProvider()
      await cmdModelFallback('fb', 'm1', 'm3', { force: true })
      const cfg = await loadConfig()
      expect(cfg.providers['fb']!.model_fallback).toEqual({ m1: 'm3' })
      const out = logs.join('\n')
      expect(out).toContain('已配置模型容灾：m1 → m3')
      expect(out).toContain('警告')
      expect(out).toContain('超限')
    } finally {
      h.restore()
    }
  })

  it('--rm 不被价格闸拦：剩余映射价差超限仍删除并警告（清理动作防呆让路）', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      seedPrices({ m1: { input: 1, output: 2 }, m2: { input: 1, output: 2 }, m3: { input: 10, output: 20 } })
      await seedFbProvider()
      // 预置两条映射：m1→m2 合法、m3→m2 跨档（价差超限）——删 m1 后剩余 m3→m2 超限但不得拦删除
      await mutateConfig((c) => {
        c.providers['fb']!.model_fallback = { m1: 'm2', m3: 'm2' }
      })
      await cmdModelFallback('fb', undefined, undefined, { rm: 'm1' })
      const cfg = await loadConfig()
      expect(cfg.providers['fb']!.model_fallback).toEqual({ m3: 'm2' })
      const out = logs.join('\n')
      expect(out).toContain('已删除模型容灾映射：m1')
      expect(out).toContain('警告')
    } finally {
      h.restore()
    }
  })

  it('目录成员校验：模型目录非空时源模型不在目录 → exit(1)', async () => {
    const h = fakeHome()
    stubExit()
    captureConsole()
    try {
      seedPrices({ m1: { input: 1, output: 2 }, nope: { input: 1, output: 2 } })
      await seedFbProvider()
      await expect(cmdModelFallback('fb', 'nope', 'm2', {})).rejects.toBeInstanceOf(ExitError)
      expect(errs.join('\n')).toContain('不在')
    } finally {
      h.restore()
    }
  })

  it('--rm 删空：整字段从 config.toml 移除', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      seedPrices({ m1: { input: 1, output: 2 }, m2: { input: 1, output: 2 } })
      await seedFbProvider()
      await cmdModelFallback('fb', 'm1', 'm2', {})
      await cmdModelFallback('fb', undefined, undefined, { rm: 'm1' })
      const cfg = await loadConfig()
      expect(cfg.providers['fb']!.model_fallback).toBeUndefined()
      // 整字段移除：config.toml 文本不再出现 model_fallback（换行归一化后比对）
      const text = fs.readFileSync(configPath(), 'utf8').replace(/\r\n/g, '\n')
      expect(text).not.toContain('model_fallback')
      expect(logs.join('\n')).toContain('已删除模型容灾映射')
    } finally {
      h.restore()
    }
  })

  it('--rm 删一条留多条：剩余映射保留', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      seedPrices({ m1: { input: 1, output: 2 }, m2: { input: 1, output: 2 }, m3: { input: 1, output: 2 } })
      await seedFbProvider()
      await cmdModelFallback('fb', 'm1', 'm2', {})
      await cmdModelFallback('fb', 'm3', 'm2', {})
      await cmdModelFallback('fb', undefined, undefined, { rm: 'm1' })
      const cfg = await loadConfig()
      expect(cfg.providers['fb']!.model_fallback).toEqual({ m3: 'm2' })
    } finally {
      h.restore()
    }
  })

  it('--list：无映射给可操作提示；有映射逐条输出', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      seedPrices({ m1: { input: 1, output: 2 }, m2: { input: 1, output: 2 } })
      await seedFbProvider()
      await cmdModelFallback('fb', undefined, undefined, { list: true })
      expect(logs.join('\n')).toContain('暂无模型容灾映射')
      await cmdModelFallback('fb', 'm1', 'm2', {})
      logs = []
      await cmdModelFallback('fb', undefined, undefined, { list: true })
      const out = logs.join('\n')
      expect(out).toContain('m1 → m2')
      expect(out).toContain('额度耗尽')
    } finally {
      h.restore()
    }
  })

  it('provider 不存在：exit(1) 可操作报错（提示 provider list）', async () => {
    const h = fakeHome()
    stubExit()
    captureConsole()
    try {
      await expect(cmdModelFallback('ghost', 'm1', 'm2', {})).rejects.toBeInstanceOf(ExitError)
      expect(errs.join('\n')).toContain('不存在')
      expect(errs.join('\n')).toContain('provider list')
    } finally {
      h.restore()
    }
  })
})

// ===== cmdProviderTest（provider test 子命令，provider-probe-suite 任务 6）=====
// 零 vi.mock：探针走真实引擎（mock 上游 http.createServer / listen(0)），未确认路径零请求无需触网；
// 成本闸端到端（含确认后恰 N 请求与 tsx 子进程冒烟）在 probe-cost-gate.test.ts，这里补参数校验面。

describe('cmdProviderTest 参数校验', () => {
  it('provider 不存在：exit(1)', async () => {
    const h = fakeHome()
    stubExit()
    captureConsole()
    try {
      await expect(cmdProviderTest('ghost', {})).rejects.toBeInstanceOf(ExitError)
      expect(errs.join('\n')).toContain('不存在')
    } finally {
      h.restore()
    }
  })

  it('未知探针：exit(1) 并列可用清单', async () => {
    const h = fakeHome()
    stubExit()
    captureConsole()
    try {
      await seedProvider()
      await expect(cmdProviderTest('pv', { probe: 'p99' })).rejects.toBeInstanceOf(ExitError)
      const out = errs.join('\n')
      expect(out).toContain('未知探针')
      expect(out).toContain('p1')
      expect(out).toContain('p12')
    } finally {
      h.restore()
    }
  })

  it('[probe].enabled=false：exit(1) 可操作报错（config.toml 恢复指引）', async () => {
    const h = fakeHome()
    stubExit()
    captureConsole()
    try {
      await seedProvider()
      await mutateConfig((c) => {
        c.probe = { enabled: false }
      })
      await expect(cmdProviderTest('pv', { probe: 'p1' })).rejects.toBeInstanceOf(ExitError)
      expect(errs.join('\n')).toContain('enabled=false')
    } finally {
      h.restore()
    }
  })

  it('无可用 key：exit(1)（探针无法发请求）', async () => {
    const h = fakeHome()
    stubExit()
    captureConsole()
    try {
      await mutateConfig((c) => {
        c.providers['pv-nokey'] = { name: 'NK', base_url: 'https://nk.example.com', protocol: 'anthropic', auth_style: 'bearer', key_ref: '' }
      })
      await expect(cmdProviderTest('pv-nokey', { probe: 'p1' })).rejects.toBeInstanceOf(ExitError)
      expect(errs.join('\n')).toContain('没有可用 key')
    } finally {
      h.restore()
    }
  })
})

describe('cmdProviderTest --json 预估与 --ledger', () => {
  it('--json 未确认：needConfirm + per_probe_cost，不触网（base_url 不可达也不报错）', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await seedProvider() // base_url https://api.example.com 不可达；预估路径必须零请求
      await cmdProviderTest('pv', { probe: 'p1', json: true })
      const out = logs.join('\n')
      expect(out).toContain('"needConfirm": true')
      expect(out).toContain('"per_probe_cost"')
      expect(out).toContain('"estimate": 200')
    } finally {
      h.restore()
    }
  })

  it('--ledger：月度总花费 + 按探针分解（与账本页同数据源）', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await seedProvider()
      recordProbeLedgerEntry({ tag: 'probe', probe_id: 'p1', provider: 'pv', key_fp: 'fp1', model: 'm1', tokens: 120, estimated_tokens: 200, ms: 9, ts: new Date().toISOString() })
      recordProbeLedgerEntry({ tag: 'probe', probe_id: 'p12', provider: 'pv', key_fp: 'fp1', model: 'm1', tokens: 30, estimated_tokens: 200, ms: 9, ts: new Date().toISOString() })
      await cmdProviderTest('pv', { ledger: true })
      const out = logs.join('\n')
      expect(out).toContain('探针账本')
      expect(out).toContain('月度总花费：150 tokens')
      expect(out).toContain('p1')
      expect(out).toContain('p12')
      expect(out).toContain('月预算')
    } finally {
      h.restore()
    }
  })

  it('--ledger --json：budget/breakdown 结构化输出', async () => {
    const h = fakeHome()
    captureConsole()
    try {
      await seedProvider()
      await cmdProviderTest('pv', { ledger: true, json: true })
      const j = JSON.parse(logs.join('\n').slice(logs.join('\n').indexOf('{'))) as {
        ok: boolean
        budget: { budget: number }
        breakdown: { by_probe_requests: Record<string, number> }
      }
      expect(j.ok).toBe(true)
      expect(j.budget.budget).toBeGreaterThan(0)
      expect(j.breakdown.by_probe_requests).toEqual({})
    } finally {
      h.restore()
    }
  })
})

describe('cmdProviderTest 运行（mock 上游）', () => {
  it('--yes 单探针单目标：verdict 行输出（healthy → 退出码不触发），账本落条目', async () => {
    const h = fakeHome()
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'MODELDOCK-OK' }], usage: { input_tokens: 5, output_tokens: 2 } }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as { port: number }).port
    captureConsole()
    try {
      await mutateConfig((c) => {
        c.security = { store: 'file' }
        c.providers['pv'] = {
          name: 'PV',
          base_url: `http://127.0.0.1:${port}`,
          protocol: 'anthropic',
          auth_style: 'bearer',
          key_ref: 'file:pv',
          models: { m1: { source: 'manual' } },
        }
      })
      await setSecret('pv', 'sk-pv-run', 'file')
      await cmdProviderTest('pv', { probe: 'p1', yes: true })
      const out = logs.join('\n')
      expect(out).toContain('pv · m1 · key ')
      expect(out).toContain('健康')
      expect(out).toContain('✓')
      expect(out).toContain('合计预估 200 tokens')
      // 探针独立账本落条目（与请求日志双向隔离由 probe-engine 副作用红线用例覆盖）
      const entries = await readProbeLedger()
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({ tag: 'probe', probe_id: 'p1', provider: 'pv', model: 'm1' })
    } finally {
      server.closeAllConnections?.()
      server.close()
      h.restore()
    }
  })
})
