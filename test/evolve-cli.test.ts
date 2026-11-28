import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { evolutionProposalsDir } from '../src/util/paths.js'
import { fakeHome, REPO_ROOT, TSX_LOADER } from './helpers.js'

// evolve CLI 端到端（model-meta-evolution 任务 5）：tsx 直跑 .ts 源码（免 shell、三平台一致），
// CLI 子进程 + 独立沙箱（reset.test.ts 配方）——cli/index.ts 扇出广，进程内不可调。
// 五态覆盖：list 空态/非空态、show 详情与缺失、approve 固化、reject 记忆、prune 清理。

const PROP = {
  id: 'abcd1234abcd1234',
  field: 'context_window',
  provider: 'acme',
  model: 'm1',
  old_value: 131072,
  new_value: 262144,
  source: 'models.dev',
  at: Date.now(),
  severity: 'warn',
  action: 'settle',
}

function runCli(args: string[], sandbox: string): { status: number; out: string } {
  const r = spawnSync(process.execPath, ['--import', TSX_LOADER, path.join(REPO_ROOT, 'src', 'cli.ts'), ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, MODELRDOCK_FAKE_HOME: sandbox },
    encoding: 'utf8',
    timeout: 120_000,
  })
  return { status: r.status ?? -1, out: (r.stdout ?? '') + (r.stderr ?? '') }
}

function writeProposal(sandbox: string, over: Record<string, unknown> = {}): void {
  const dir = path.join(sandbox, '.modeldock', 'evolution', 'proposals')
  fs.mkdirSync(dir, { recursive: true })
  const p = { ...PROP, ...over }
  fs.writeFileSync(path.join(dir, `${p.id as string}.json`), JSON.stringify(p))
}

describe('evolve CLI · 端到端（CLI 子进程 + fakeHome 沙箱）', () => {
  it('list 空态；写入提案后 list 非空（warn 标注 + diff 值）；show 详情；show 缺失报错退出码 1', async () => {
    const h = fakeHome()
    try {
      const empty = runCli(['evolve', 'list'], h.home)
      expect(empty.status).toBe(0)
      expect(empty.out).toContain('无待审提案')
      writeProposal(h.home)
      const listed = runCli(['evolve', 'list'], h.home)
      expect(listed.status).toBe(0)
      expect(listed.out).toContain('abcd1234abcd1234')
      expect(listed.out).toContain('acme/m1')
      expect(listed.out).toContain('131072 → 262144')
      const shown = runCli(['evolve', 'show', PROP.id], h.home)
      expect(shown.status).toBe(0)
      expect(shown.out).toContain('冲突')
      expect(shown.out).toContain('固化进本地沉淀层')
      const missing = runCli(['evolve', 'show', 'ffffffffffffffff'], h.home)
      expect(missing.status).toBe(1)
      expect(missing.out).toContain('不存在或已处理')
    } finally {
      h.restore()
    }
  })

  it('approve：固化落 model-meta.json + 提案文件删除 + 退出码 0；reject：拒绝记忆留痕', async () => {
    const h = fakeHome()
    try {
      writeProposal(h.home)
      const ok = runCli(['evolve', 'approve', PROP.id], h.home)
      expect(ok.status).toBe(0)
      expect(ok.out).toContain('已固化')
      const meta = JSON.parse(fs.readFileSync(path.join(h.home, '.modeldock', 'model-meta.json'), 'utf8')) as { entries: Record<string, Record<string, Record<string, { v: number }>>> }
      expect(meta.entries.acme.m1.context_window.v).toBe(262144)
      expect(fs.existsSync(path.join(evolutionProposalsDir(), `${PROP.id}.json`))).toBe(false)
      // reject：再写一条，拒绝后 state.json 留记忆
      writeProposal(h.home)
      const rej = runCli(['evolve', 'reject', PROP.id], h.home)
      expect(rej.status).toBe(0)
      expect(rej.out).toContain('已拒绝')
      const st = JSON.parse(fs.readFileSync(path.join(h.home, '.modeldock', 'evolution', 'state.json'), 'utf8')) as { rejected: unknown[] }
      expect(st.rejected).toHaveLength(1)
    } finally {
      h.restore()
    }
  })

  it('prune：超龄提案清理、新提案保留', async () => {
    const h = fakeHome()
    try {
      const now = Date.now()
      writeProposal(h.home, { id: 'e5e5e5e5e5e5e5e5', at: now - 91 * 86_400_000 })
      writeProposal(h.home, { id: 'f6f6f6f6f6f6f6f6', at: now - 1000 })
      const p = runCli(['evolve', 'prune'], h.home)
      expect(p.status).toBe(0)
      expect(p.out).toContain('已清理 1 条')
      expect(fs.existsSync(path.join(evolutionProposalsDir(), 'e5e5e5e5e5e5e5e5.json'))).toBe(false)
      expect(fs.existsSync(path.join(evolutionProposalsDir(), 'f6f6f6f6f6f6f6f6.json'))).toBe(true)
    } finally {
      h.restore()
    }
  })
})
