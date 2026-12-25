import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_BUDGET, STATES, checkAcceptanceQuality, ensureQueue, findCard, loadCard, listCards, moveCard, parseYamlSubset, queueRoot, splitAcceptanceItems, validateCard } from '../../.dockmaster/scripts/orchestrator/queue.mjs'
import { cardText, mkRepo } from './helpers.js'

describe('orchestrator queue > YAML 子集解析', () => {
  it('标量/内联数组/块数组/一层嵌套/注释', () => {
    const out = parseYamlSubset(`
# 整行注释
id: fix-a            # 行尾注释
count: 42
ratio: 1.5
flag: true
empty: null
inline: [a, b, "c d"]
budget:
  max_turns: 30
  max_tokens: 100000
files_hint:
  - src/**
  - test/**
`)
    expect(out).toMatchObject({
      id: 'fix-a',
      count: 42,
      ratio: 1.5,
      flag: true,
      empty: null,
      inline: ['a', 'b', 'c d'],
      budget: { max_turns: 30, max_tokens: 100000 },
      files_hint: ['src/**', 'test/**'],
    })
  })

  it('解析失败给出行号的可操作报错', () => {
    expect(() => parseYamlSubset('id: ok\n这不是yaml!!!\n')).toThrowError(/第 2 行/)
    expect(() => parseYamlSubset('a: 1\n  b: 2\n')).toThrowError(/缩进/)
  })
})

describe('orchestrator queue > 任务卡校验', () => {
  it('完整卡通过；budget 缺失字段回落默认值（熔断不可关闭）', () => {
    const { meta } = loadCard(cardText(), 'card.md')
    expect(meta.id).toBe('test-task')
    for (const k of Object.keys(DEFAULT_BUDGET)) {
      expect((meta.budget as Record<string, number>)[k]).toBe(DEFAULT_BUDGET[k as keyof typeof DEFAULT_BUDGET])
    }
  })

  it('缺 id / 非法 type / gate 非法 / 空 files_hint → 可操作报错', () => {
    expect(() => loadCard(cardText({ id: '' }))).toThrowError(/id/)
    expect(() => loadCard(cardText({ id: 'Bad_ID' }))).toThrowError(/id/)
    expect(() => loadCard(cardText({ type: 'hack' }))).toThrowError(/type/)
    expect(() => loadCard(cardText({ gate: 'L2' }))).toThrowError(/L2.*永人工|核心路径/)
    expect(() => loadCard(cardText({ gate: 'X9' }))).toThrowError(/gate/)
    expect(() => loadCard(cardText({ files_hint: [] }))).toThrowError(/files_hint/)
  })

  it('gate 允许 L0/L1/L3，缺省回落 L3（最保守）', () => {
    for (const gate of ['L0', 'L1', 'L3']) {
      const { meta } = loadCard(cardText({ gate }))
      expect(meta.gate).toBe(gate)
    }
    // 显式省略 gate：从文本里去掉该行再解析
    const noGate = cardText({}).split('\n').filter((l) => !l.startsWith('gate:')).join('\n')
    expect(loadCard(noGate).meta.gate).toBe('L3')
  })

  it('scratch_only：布尔归一（缺省 false）；非法值降级 false 不阻断（豁免是优惠面）', () => {
    expect(loadCard(cardText({ scratch_only: true })).meta.scratch_only).toBe(true)
    expect(loadCard(cardText({})).meta.scratch_only).toBe(false)
    expect(loadCard(cardText({ scratch_only: false })).meta.scratch_only).toBe(false)
    const warned = loadCard(cardText({ scratch_only: 'yes' }))
    expect(warned.meta.scratch_only).toBe(false)
  })

  it('验收标准 L0 校验：命令/路径/断言词/spec 锚点句任一命中即过', () => {
    expect(checkAcceptanceQuality({ acceptance: '- npx vitest run test/a.test.ts 全绿' }).ok).toBe(true)
    expect(checkAcceptanceQuality({ acceptance: '- test/a.test.ts 覆盖该路径' }).ok).toBe(true)
    expect(checkAcceptanceQuality({ acceptance: '- GET /health 应返回 200' }).ok).toBe(true)
    expect(checkAcceptanceQuality({ acceptance: '- 按 requirements 验收标准逐条自查' }).ok).toBe(true)
  })

  it('验收标准 L0 校验：路径锚点扩展名随 cfg.layout（descriptor v2；历史锚点扩展名 py/go 零回归）', () => {
    // .cpp 不在历史锚点扩展名内：未传 layout 拒、C++ 布局注入后过
    expect(checkAcceptanceQuality({ acceptance: '- tests/main.cpp 覆盖该路径' }).ok).toBe(false)
    expect(checkAcceptanceQuality({ acceptance: '- tests/main.cpp 覆盖该路径' }, {}, { codeExts: ['.cpp', '.hpp'] }).ok).toBe(true)
    // 历史锚点扩展名（py/go）在缺省布局下保持可用（只放宽不收紧）
    expect(checkAcceptanceQuality({ acceptance: '- tests/test_pool.py 覆盖该路径' }).ok).toBe(true)
  })

  it('验收标准 L0 校验：空洞标准拒绝并给修复示例；空验收拒绝', () => {
    const bad = checkAcceptanceQuality({ acceptance: '- 通过\n- 完成' })
    expect(bad.ok).toBe(false)
    expect(String(bad.reason)).toContain('锚点')
    expect(String(bad.hint)).toContain('pytest')
    expect(checkAcceptanceQuality({ acceptance: '' }).ok).toBe(false)
  })

  it('验收标准 L0 校验：scanner 卡豁免（验证闭环是复扫），planner 卡不豁免', () => {
    const body = { acceptance: '- 该 TODO 已解决不再残留' }
    expect(checkAcceptanceQuality(body, { created_by: 'scanner' }).ok).toBe(true)
    expect(checkAcceptanceQuality(body, { created_by: 'planner' }).ok).toBe(false)
  })

  it('splitAcceptanceItems：bullet/有序列表优先，退化为非空行（三方共用同口径）', () => {
    expect(splitAcceptanceItems('- a\n- b')).toEqual(['a', 'b'])
    expect(splitAcceptanceItems('1. a\n2) b')).toEqual(['a', 'b'])
    expect(splitAcceptanceItems('散文第一行\n散文第二行')).toEqual(['散文第一行', '散文第二行'])
    expect(splitAcceptanceItems('')).toEqual([])
  })

  it('splitAcceptanceItems：bullet 缩进续行并入上一条目（不丢行）；空行/非缩进杂行维持旧行为', () => {
    // 修复前：`- a\n  续行\n- b` 静默丢「续行」，长断言拆行写 → L0/对账/reviewer 三方一起漏算
    expect(splitAcceptanceItems('- a\n  续行\n- b')).toEqual(['a 续行', 'b'])
    expect(splitAcceptanceItems('1. a\n   续行一\n   续行二\n2. b')).toEqual(['a 续行一 续行二', 'b'])
    expect(splitAcceptanceItems('* a\n\ttab 续行\n* b')).toEqual(['a tab 续行', 'b'])
    // 条目间空行：仍按条拆（不并入）
    expect(splitAcceptanceItems('- a\n\n- b')).toEqual(['a', 'b'])
    // 非缩进杂行：列表形态下丢弃（旧行为不变）
    expect(splitAcceptanceItems('说明头\n- a\n杂行\n- b')).toEqual(['a', 'b'])
    // 开头孤儿缩进行（无上一条目可并）：丢弃（旧行为不变）
    expect(splitAcceptanceItems('  孤儿续行\n- a')).toEqual(['a'])
    // 无 bullet：非空行逐条（缩进行自成一，旧行为不变）
    expect(splitAcceptanceItems('散文一\n  散文缩进二')).toEqual(['散文一', '散文缩进二'])
  })

  it('budget 显式非法值报错（不允许无预算运行）', () => {
    expect(() => loadCard(cardText({ budget: { max_turns: -1 } }))).toThrowError(/max_turns/)
    expect(() => loadCard(cardText({ budget: { max_tokens: 'abc' } }))).toThrowError(/max_tokens/)
  })

  it('缺少 "# 目标" 段落报错', () => {
    expect(() => loadCard('---\nid: x\ntype: docs\npriority: low\ngate: L3\nfiles_hint: ["a"]\nworkflows: ["feature-branch"]\n---\n\n正文没有目标\n')).toThrowError(/目标/)
  })
})

describe('orchestrator queue > 状态机', () => {
  it('7 个状态目录建齐；合法迁移 rename 成功；非法迁移拒绝', () => {
    const repo = mkRepo()
    try {
      const root = queueRoot(repo.root)
      ensureQueue(root)
      for (const s of STATES) expect(fs.existsSync(path.join(root, s))).toBe(true)

      fs.writeFileSync(cardPathOf(root, 'pending', 't1'), cardText({ id: 't1' }))
      moveCard(root, 't1', 'pending', 'running')
      expect(fs.existsSync(path.join(root, 'running', 't1.md'))).toBe(true)
      moveCard(root, 't1', 'running', 'reviewing')
      moveCard(root, 't1', 'reviewing', 'awaiting-human')
      moveCard(root, 't1', 'awaiting-human', 'merged')
      expect(findCard(root, 't1')?.state).toBe('merged')

      // 终态无出边
      expect(() => moveCard(root, 't1', 'merged', 'pending')).toThrowError(/非法状态迁移/)
      // 跳变拒绝：pending → awaiting-human（pending 合法出边仅 running 与 blocked——
      // blocked 是 drain spawn 失败容错的落位，见 queue.mjs TRANSITIONS 注释）
      fs.writeFileSync(cardPathOf(root, 'pending', 't2'), cardText({ id: 't2' }))
      expect(() => moveCard(root, 't2', 'pending', 'awaiting-human')).toThrowError(/pending → \[running, blocked\]/)
      // 卡片不存在报错
      expect(() => moveCard(root, 'ghost', 'pending', 'running')).toThrowError(/不存在/)

      // 认领路径专用的两条 running 出边（feature-branch start/finish 用，闭环自身不发）：
      // running → merged（人工 finish 落卡）与 running → pending（认领回滚）
      moveCard(root, 't2', 'pending', 'running')
      moveCard(root, 't2', 'running', 'merged')
      expect(findCard(root, 't2')?.state).toBe('merged')
      fs.writeFileSync(cardPathOf(root, 'pending', 't3'), cardText({ id: 't3' }))
      moveCard(root, 't3', 'pending', 'running')
      moveCard(root, 't3', 'running', 'pending')
      expect(findCard(root, 't3')?.state).toBe('pending')
    } finally {
      repo.cleanup()
    }
  })

  it('findCard 扫全部状态；listCards 按目录列 id', () => {
    const repo = mkRepo()
    try {
      const root = queueRoot(repo.root)
      ensureQueue(root)
      fs.writeFileSync(cardPathOf(root, 'blocked', 'b1'), cardText({ id: 'b1' }))
      fs.writeFileSync(cardPathOf(root, 'blocked', 'a1'), cardText({ id: 'a1' }))
      expect(findCard(root, 'b1')?.state).toBe('blocked')
      expect(findCard(root, 'nope')).toBeNull()
      expect(listCards(root, 'blocked')).toEqual(['a1', 'b1'])
    } finally {
      repo.cleanup()
    }
  })
})

function cardPathOf(root: string, state: string, id: string): string {
  return path.join(root, state, `${id}.md`)
}

// validateCard 直接暴露于模块——确认导出可用（防误删）
it('validateCard 独立导出可用', () => {
  const meta = validateCard({ id: 'ok-1', type: 'docs', gate: 'L3', files_hint: ['a'], workflows: ['feature-branch'] })
  expect(meta.priority).toBe('normal')
  expect(meta.budget.max_turns).toBe(DEFAULT_BUDGET.max_turns)
})
