import { describe, expect, it } from 'vitest'
import { buildRuntime, logRequest, pruneRingsToToday, type LogEntry } from '../src/gateway/state.js'
import { hLogs } from '../src/gateway/routes/usage.js'
import type { AdminCtx } from '../src/gateway/admin-shared.js'
import type { Config } from '../src/config/types.js'
import { localIsoTs } from '../src/util/time.js'
import { fakeHome } from './helpers.js'

/** logRequest 的 level 补写与 okRing 分流（2026-11-08 请求日志可读性改造）：
 *  失败=error 进 ring；改发成功（reason 非空）=warn 进 ring；普通成功=info 进 okRing 小缓冲。 */
function buildRt(): ReturnType<typeof buildRuntime> {
  const cfg = { providers: {}, profiles: {}, harness: {} } as unknown as Config
  return buildRuntime(cfg, 'tok')
}

function req(over: Partial<LogEntry> = {}): LogEntry {
  return { ts: localIsoTs(), harness: 'claude-code', profile: 'p', provider: 'a', path: '/v1/messages', ...over }
}

describe('logRequest · level 补写与 okRing 分流', () => {
  it('失败 → ring+error；改发成功 → ring+warn；普通成功 → okRing+info', () => {
    const h = fakeHome()
    try {
      const rt = buildRt()
      logRequest(rt, req({ status: 404, err: 'upstream' }))
      logRequest(rt, req({ status: 200, reason: 'failover_to:b,replayed_from:a' }))
      logRequest(rt, req({ status: 200, ms: 12 }))
      expect(rt.ring).toHaveLength(2)
      expect(rt.okRing).toHaveLength(1)
      expect(rt.ring.map((e) => (e as LogEntry).level)).toEqual(['error', 'warn'])
      expect(rt.okRing![0].level).toBe('info')
      expect(rt.okRing![0].status).toBe(200)
    } finally {
      h.restore()
    }
  })

  it('okRing 上限 200：滚动挤掉最旧，ring 不受影响', () => {
    const h = fakeHome()
    try {
      const rt = buildRt()
      for (let i = 0; i < 205; i++) logRequest(rt, req({ status: 200, ms: i }))
      expect(rt.okRing).toHaveLength(200)
      expect(rt.ring).toHaveLength(0)
    } finally {
      h.restore()
    }
  })

  it('显式传入 level 时尊重不覆盖（调用方可自定级）', () => {
    const h = fakeHome()
    try {
      const rt = buildRt()
      logRequest(rt, req({ status: 200, level: 'warn' }))
      expect(rt.okRing![0].level).toBe('warn')
    } finally {
      h.restore()
    }
  })
})

/** 日志表每日清零（2026-12-14）：/logs 读入口惰性剔除跨天条目，历史恒在按天 jsonl 文件。 */
describe('pruneRingsToToday · 日志表每日清零', () => {
  it('剔除跨天条目（ring 与 okRing 同口径），当日条目保留', () => {
    const h = fakeHome()
    try {
      const rt = buildRt()
      const yesterdayTs = localIsoTs(new Date(Date.now() - 24 * 3600_000))
      logRequest(rt, { ...req({ status: 404, err: 'old' }), ts: yesterdayTs })
      logRequest(rt, req({ status: 404, err: 'new' }))
      logRequest(rt, { ...req({ status: 200, ms: 1 }), ts: yesterdayTs })
      logRequest(rt, req({ status: 200, ms: 2 }))
      expect(rt.ring).toHaveLength(2)
      expect(rt.okRing).toHaveLength(2)
      pruneRingsToToday(rt)
      expect(rt.ring).toHaveLength(1)
      expect((rt.ring[0] as LogEntry).err).toBe('new')
      expect(rt.okRing).toHaveLength(1)
      expect(rt.okRing![0].ts.slice(0, 10)).toBe(localIsoTs().slice(0, 10))
    } finally {
      h.restore()
    }
  })

  it('全为当日条目时零改动（不替换数组实例，some 短路）', () => {
    const h = fakeHome()
    try {
      const rt = buildRt()
      logRequest(rt, req({ status: 404, err: 'x' }))
      const ringRef = rt.ring
      const okRef = rt.okRing
      pruneRingsToToday(rt)
      expect(rt.ring).toBe(ringRef)
      expect(rt.okRing).toBe(okRef)
    } finally {
      h.restore()
    }
  })

  it('hLogs 读入口触发清理：/logs 只返回当日条目', async () => {
    const h = fakeHome()
    try {
      const rt = buildRt()
      const yesterdayTs = localIsoTs(new Date(Date.now() - 24 * 3600_000))
      logRequest(rt, { ...req({ status: 404, err: 'old' }), ts: yesterdayTs })
      logRequest(rt, req({ status: 404, err: 'new' }))
      let code = 0
      let body = ''
      const res = { writeHead: (s: number) => { code = s }, end: (b: string) => { body = b } } as never
      const reqMsg = { url: '/_modeldock/logs?kind=err' } as never
      await hLogs({ rt, req: reqMsg, res } as unknown as AdminCtx)
      expect(code).toBe(200)
      const j = JSON.parse(body) as { logs: LogEntry[]; total: number }
      expect(j.total).toBe(1)
      expect(j.logs[0].err).toBe('new')
      // 清理直接作用于运行时缓冲：昨日条目已从 ring 移除
      expect(rt.ring).toHaveLength(1)
    } finally {
      h.restore()
    }
  })
})
