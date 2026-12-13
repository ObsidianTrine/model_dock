// 家族匹配单测：纯算式（src/providers/model-match.ts）+ catalog 家族索引 + pricing 查价第 4 级。
// 设计原则：候选生成机械、接受判据单一（归一索引命中才采纳）；档位词永不剥（known.ts 既有
// 取舍）；:free 不剥（免费变体真 $0，落 unpriced 恰好正确）。

import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fakeHome } from './helpers.js'
import { baseModelIds, modelCandidates, normModelKey } from '../src/providers/model-match.js'
import { catalogFamilyMatch, clearCatalogMemo } from '../src/providers/catalog.js'
import { clearPricingMemo, lookupPrice, lookupPriceDetailed, lookupPriceExact } from '../src/gateway/pricing.js'

afterEach(() => {
  clearPricingMemo()
  clearCatalogMemo()
})

describe('normModelKey（归一化键）', () => {
  it('小写化 + _/.→- + 压缩与去首尾连字符', () => {
    expect(normModelKey('DeepSeek-V4.1_Flash')).toBe('deepseek-v4-1-flash')
    expect(normModelKey('MiniMax-M3.1-Flash')).toBe('minimax-m3-1-flash')
    expect(normModelKey('  glm--5.3__flash ')).toBe('glm-5-3-flash')
    expect(normModelKey('-gpt-4o-')).toBe('gpt-4o')
  })
})

describe('baseModelIds（变体阶梯）', () => {
  it('既有行为保持：版本标签与 6/8 位日期剥离', () => {
    expect(baseModelIds('deepseek-v4-flash')).toEqual(['deepseek-v4-flash'])
    expect(baseModelIds('deepseek-v4-flash-preview').at(-1)).toBe('deepseek-v4-flash')
    expect(baseModelIds('qwen3-32b-20250429').at(-1)).toBe('qwen3-32b')
    expect(baseModelIds('ark-code-latest-version').at(-1)).toBe('ark-code')
  })
  it('扩充：4 位日期 / ISO 日期 / 冒号变体', () => {
    expect(baseModelIds('deepseek-v4-flash-0731').at(-1)).toBe('deepseek-v4-flash')
    expect(baseModelIds('gpt-4o-mini-2024-07-18').at(-1)).toBe('gpt-4o-mini')
    expect(baseModelIds('deepseek/deepseek-v4-flash:thinking').at(-1)).toBe('deepseek/deepseek-v4-flash')
    expect(baseModelIds('deepseek/deepseek-v4-flash:beta').at(-1)).toBe('deepseek/deepseek-v4-flash')
  })
  it(':free 不剥（免费变体真 $0，落 unpriced 恰好正确）', () => {
    expect(baseModelIds('deepseek/deepseek-v4-flash:free')).toEqual(['deepseek/deepseek-v4-flash:free'])
  })
  it('档位词永不剥（pro/mini/max/lite/economy 是正规 SKU，价不同）', () => {
    expect(baseModelIds('deepseek-v4-1-flash-economy')).toEqual(['deepseek-v4-1-flash-economy'])
    expect(baseModelIds('glm-5.3-flashx')).toEqual(['glm-5.3-flashx'])
    expect(baseModelIds('deepseek-v4-pro-max')).toEqual(['deepseek-v4-pro-max'])
  })
})

describe('modelCandidates（候选阶梯）', () => {
  it('私有前缀剥离：hs-deepseek-flash-latest 产出 deepseek-flash', () => {
    const c = modelCandidates('hs-deepseek-flash-latest')
    expect(c[0]).toBe('hs-deepseek-flash-latest')
    expect(c).toContain('hs-deepseek-flash')
    expect(c).toContain('deepseek-flash')
  })
  it('命名空间：/ 末段参与候选', () => {
    expect(modelCandidates('deepseek/deepseek-v4-flash')).toContain('deepseek-v4-flash')
    expect(modelCandidates('@cf/deepseek-ai/deepseek-r1-distill-qwen-32b')).toContain('deepseek-r1-distill-qwen-32b')
    expect(modelCandidates('accounts/fireworks/models/deepseek-v4-pro')).toContain('deepseek-v4-pro')
  })
  it('短尾段护栏：o3-mini / kimi-k2 / gpt-4o / deepseek-r1 剥不出残词', () => {
    for (const id of ['o3-mini', 'kimi-k2', 'gpt-4o', 'deepseek-r1']) {
      expect(modelCandidates(id)).toEqual([id])
    }
  })
  it('多段前缀：acme-hs-gpt-4o → gpt-4o（逐段剥至多 3 层）', () => {
    expect(modelCandidates('acme-hs-gpt-4o')).toContain('gpt-4o')
  })
  it('大小写/点号归一形态参与候选', () => {
    expect(modelCandidates('HS-DeepSeek.Flash')).toContain('deepseek-flash')
    expect(modelCandidates('Anthropic.Claude-Sonnet-4')).toContain('claude-sonnet-4')
  })
  it('档位变体不跨档：deepseek-flash-pro 私有 SKU 剥前缀后仍不含基名候选', () => {
    // hs-deepseek-flash-pro → 剥 hs- 得 deepseek-flash-pro（档位词不剥）→ 不产出 deepseek-flash
    expect(modelCandidates('hs-deepseek-flash-pro')).not.toContain('deepseek-flash')
  })
  it('空输入安全', () => {
    expect(modelCandidates('')).toEqual([])
    expect(modelCandidates('   ')).toEqual([])
  })
})

/** 写自定义目录缓存（受控夹具，不依赖捆绑快照的具体 id 集） */
function writeCatalogCache(providers: Record<string, Record<string, unknown>>): void {
  const dir = path.join(process.env.MODELRDOCK_FAKE_HOME!, '.modeldock')
  fs.mkdirSync(dir, { recursive: true })
  const data = { fetchedAt: '2026-12-12T00:00:00Z', providers: {} as Record<string, unknown> }
  for (const [pk, models] of Object.entries(providers)) {
    ;(data.providers as Record<string, unknown>)[pk] = { api: null, models }
  }
  fs.writeFileSync(path.join(dir, 'model-catalog.json'), JSON.stringify(data))
  clearCatalogMemo()
}

describe('catalogFamilyMatch（归一索引锚定）', () => {
  // 夹具用快照必无的独特 id（aaatest/zzztest/probe-*），杜绝捆绑快照同名厂商在 flat 首见优先
  // 下抢先——期望值完全由夹具决定，目录数据漂移不破测试
  it('家族命中：私有别名落目录基名；miss 不猜', () => {
    const h = fakeHome()
    try {
      writeCatalogCache({ aaatest: { 'flashprobe-x1': { cost: { input: 0.15, output: 0.6 } } } })
      const hit = catalogFamilyMatch('hs-flashprobe-x1-latest')
      expect(hit?.id).toBe('flashprobe-x1')
      expect(hit?.entry.cost).toEqual({ input: 0.15, output: 0.6 })
      expect(catalogFamilyMatch('zzz-no-family-here')).toBeUndefined()
    } finally {
      h.restore()
    }
  })
  it('normKey 冲突首见优先（字母序厂商）且点连字符互换命中', () => {
    const h = fakeHome()
    try {
      writeCatalogCache({
        aaatest: { 'probe-5.6-mini': { cost: { input: 1, output: 1 } } },
        zzztest: { 'probe-5-6-mini': { cost: { input: 9, output: 9 } } },
      })
      // 两 id 同 normKey → 首见（aaatest）赢；点号查询与连字符查询落同一条
      expect(catalogFamilyMatch('probe-5-6-mini')?.id).toBe('probe-5.6-mini')
      expect(catalogFamilyMatch('probe-5.6-mini')?.id).toBe('probe-5.6-mini')
    } finally {
      h.restore()
    }
  })
})

describe('lookupPrice 家族第 4 级与精确链', () => {
  const cache = { aaatest: { 'flashprobe-x1': { cost: { input: 0.15, output: 0.6 } } } }

  it('家族命中：hs-别名 → 基名牌价；via/matchedId 齐全', () => {
    const h = fakeHome()
    try {
      writeCatalogCache(cache)
      const hit = lookupPriceDetailed(undefined, 'hs-flashprobe-x1-latest')
      expect(hit?.via).toBe('family')
      expect(hit?.matchedId).toBe('flashprobe-x1')
      expect(hit?.cost).toEqual({ input: 0.15, output: 0.6 })
      expect(lookupPrice(undefined, 'hs-flashprobe-x1-latest')).toEqual(hit!.cost) // 兼容薄壳
    } finally {
      h.restore()
    }
  })
  it('精确 id 优先于家族（同族双条目不串档）', () => {
    const h = fakeHome()
    try {
      writeCatalogCache({ ...cache, privtest: { 'hs-flashprobe-x1': { cost: { input: 5, output: 5 } } } })
      const hit = lookupPriceDetailed(undefined, 'hs-flashprobe-x1')
      expect(hit?.via).toBe('catalog')
      expect(hit?.cost).toEqual({ input: 5, output: 5 })
    } finally {
      h.restore()
    }
  })
  it('pricing.json 覆盖压过家族（显式声明恒最高）', () => {
    const h = fakeHome()
    try {
      writeCatalogCache(cache)
      const dir = path.join(process.env.MODELRDOCK_FAKE_HOME!, '.modeldock')
      fs.writeFileSync(path.join(dir, 'pricing.json'), JSON.stringify({ 'hs-flashprobe-x1-latest': { input: 9, output: 9 } }))
      clearPricingMemo()
      const hit = lookupPriceDetailed(undefined, 'hs-flashprobe-x1-latest')
      expect(hit?.via).toBe('override')
      expect(hit?.cost).toEqual({ input: 9, output: 9 })
    } finally {
      h.restore()
    }
  })
  it('精确链（闸门口径）不走家族：查不到返回 null', () => {
    const h = fakeHome()
    try {
      writeCatalogCache(cache)
      expect(lookupPriceExact(undefined, 'hs-flashprobe-x1-latest')).toBeNull()
      expect(lookupPriceExact(undefined, 'flashprobe-x1')).toEqual({ input: 0.15, output: 0.6 }) // 精确 id 照常
    } finally {
      h.restore()
    }
  })
  it('无关名不猜：没有家族锚定就不产价', () => {
    const h = fakeHome()
    try {
      writeCatalogCache(cache)
      expect(lookupPriceDetailed(undefined, 'myfoo-bar-baz')).toBeNull()
      expect(lookupPriceDetailed(undefined, 'flashprobe-x1max')).toBeNull() // 档位拼贴不成家族
    } finally {
      h.restore()
    }
  })
})
