// partition.test.mjs — 并行派发分区（partition / inflight）与合并列车就绪判定的回归锚。
// 覆盖 2026-12-12 并发优化的纯函数内核：声明面 / 实际改动面的冲突判定、优先级挑卡与
// 「不许插队」、在途登记的四路来源、列车就绪态的终局判定。真实 git 拓扑（临时港）只在
// 在途登记用例里用到，不碰真实队列。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cardIsExclusive, cardsConflict, conflictsWithEntry, isWildcardHints, orderCandidates, pickLaunchable } from '../scripts/orchestrator/partition.mjs';
import { collectInFlight, worktreeTouchSet } from '../scripts/orchestrator/inflight.mjs';
import { rebaseOntoBase } from '../scripts/orchestrator/rebase.mjs';
import { mergeTrainEnvName } from '../scripts/orchestrator/merge-train.mjs';
import { DEFAULT_BUDGET, ensureQueue, mergeReadyDecision, pickNextCard, validateCard } from '../scripts/orchestrator/queue.mjs';
import { makePort, cleanupPort, submitCard, claimCard, commitFileOnBase, gitIn } from './helpers/port.mjs';

const card = (id, hints, extra = {}) => ({ id, meta: { id, files_hint: hints, priority: 'normal', ...extra } });

// ---------------------------------------------------------------------------
// 声明面判定
// ---------------------------------------------------------------------------

test('isWildcardHints / cardIsExclusive：未声明、裸 ** 、首段带通配 = 独占；卡面 exclusive 优先', () => {
  assert.equal(isWildcardHints(undefined), true, '未声明 files_hint 可能命中任何路径');
  assert.equal(isWildcardHints([]), true);
  assert.equal(isWildcardHints(['**']), true);
  assert.equal(isWildcardHints(['*']), true, '通配在首段 = 可能命中任何顶层目录');
  assert.equal(isWildcardHints(['src/*']), false, '通配在首段之后只覆盖 src 下：按前缀判定与 src/** 相交，不算独占');
  assert.equal(isWildcardHints(['src/**']), false);
  assert.equal(cardIsExclusive({ files_hint: ['docs/**'] }), false);
  assert.equal(cardIsExclusive({ files_hint: ['docs/**'], exclusive: true }), true);
  assert.equal(cardIsExclusive({ files_hint: ['docs/**'], exclusive: false }), false);
  assert.equal(cardIsExclusive({ files_hint: ['**'], exclusive: false }), true, 'exclusive: false 压不住通配声明面');
});

test('cardsConflict：完整固定前缀按段比较（a/b 与 a/b/c 相交，a/b 与 a/bc 不相交）', () => {
  assert.equal(cardsConflict(card('a', ['src/ui/panel.ts']).meta, card('b', ['src/ui/panel.ts']).meta), true);
  assert.equal(cardsConflict(card('a', ['src/ui']).meta, card('b', ['src/ui/panel.ts']).meta), true, '父目录声明覆盖子路径');
  assert.equal(cardsConflict(card('a', ['src/ui']).meta, card('b', ['src/uix/panel.ts']).meta), false, '同名前缀的兄弟目录不相交');
  assert.equal(cardsConflict(card('a', ['docs/**', 'README.md']).meta, card('b', ['README.md']).meta), true, '多声明任一相交即相交');
  assert.equal(cardsConflict(card('a', ['docs/**']).meta, card('b', ['src/**'], { exclusive: true }).meta), true, '任一方独占即相交');
});

test('conflictsWithEntry：via 分别报 exclusive / hints / files，不冲突为 null', () => {
  const entry = { id: 'x', state: 'running', hints: ['src/ui/**'], exclusive: false, files: new Set(['src/ui/panel.ts', 'src/core/dep.ts']) };
  assert.deepEqual(conflictsWithEntry(card('e', ['docs/**'], { exclusive: true }).meta, entry), { id: 'x', via: 'exclusive' }, '候选独占');
  assert.deepEqual(conflictsWithEntry(card('e', ['**']).meta, entry), { id: 'x', via: 'exclusive' }, '候选声明面通配 = 独占');
  assert.deepEqual(conflictsWithEntry(card('h', ['src/ui/panel.ts']).meta, entry), { id: 'x', via: 'hints' }, '声明面相交');
  assert.deepEqual(conflictsWithEntry(card('f', ['src/core/dep.ts']).meta, entry), { id: 'x', via: 'files' }, '在途卡的实际改动越出了它的 files_hint（scope 漂移）');
  assert.equal(conflictsWithEntry(card('n', ['docs/**']).meta, entry), null);
  assert.equal(conflictsWithEntry(card('n', ['src/core/other.ts']).meta, entry), null, '实际改动面按文件名比，不按前缀');
  assert.deepEqual(conflictsWithEntry(card('n', ['docs/**']).meta, { ...entry, exclusive: true }), { id: 'x', via: 'exclusive' }, '在途卡独占');
  // 回归：登记项没有卡面的 files_hint 键——此前套用 cardIsExclusive(entry) 把每条在途都当成
  // 「未声明 = 通配」，所有候选一律 via=exclusive，并发派发归零
  assert.equal(conflictsWithEntry(card('n', ['docs/**']).meta, { id: 'x', state: 'running', hints: ['src/ui/**'], exclusive: false, files: new Set() }), null);
});

// ---------------------------------------------------------------------------
// 挑卡与「不许插队」
// ---------------------------------------------------------------------------

test('orderCandidates：priority → 评分 / 先到先跑，与串行 pickNextCard 同序；humanSlot 开启时人工卡优先', () => {
  const metas = {
    low: { files_hint: ['docs/a.md'], priority: 'low', created_at: '2026-01-01T00:00:00Z' },
    'normal-old': { files_hint: ['docs/b.md'], priority: 'normal', created_at: '2026-01-01T00:00:00Z' },
    'normal-new': { files_hint: ['docs/c.md'], priority: 'normal', created_at: '2026-01-02T00:00:00Z' },
    scored: { files_hint: ['docs/d.md'], priority: 'normal', created_at: '2026-01-03T00:00:00Z', score: { value: 3, confidence: 3, effort: 1, risk: 1 } },
    high: { files_hint: ['docs/e.md'], priority: 'high', created_at: '2026-01-05T00:00:00Z' },
    human: { files_hint: ['docs/f.md'], priority: 'low', created_at: '2026-01-09T00:00:00Z', origin: 'human' },
  };
  const cards = Object.entries(metas).map(([id, meta]) => ({ id, meta }));
  const ids = (list) => list.map((c) => c.id);
  assert.deepEqual(ids(orderCandidates(cards)), ['high', 'scored', 'normal-old', 'normal-new', 'low', 'human'], '人工卡不插队时按评分钥匙排（同档无分卡先到先跑）');
  assert.deepEqual(ids(orderCandidates(cards, { humanSlot: 1 })), ['human', 'high', 'scored', 'normal-old', 'normal-new', 'low'], 'humanSlot：人的消息不排在机器活后面');
  // 与串行路径同序：pickNextCard 逐张取空
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'partition-queue-'));
  try {
    ensureQueue(root);
    const scoreLines = (sc) => (sc ? ['score:', `  value: ${sc.value}`, `  confidence: ${sc.confidence}`, `  effort: ${sc.effort}`, `  risk: ${sc.risk}`] : []);
    for (const [id, meta] of Object.entries(metas)) {
      fs.writeFileSync(
        path.join(root, 'pending', `${id}.md`),
        [
          '---', `id: ${id}`, 'type: docs', `priority: ${meta.priority}`, 'gate: L3', `created_at: ${meta.created_at}`, 'created_by: human',
          'files_hint:', '  - docs/**', 'workflows:', '  - feature-branch', ...scoreLines(meta.score),
          '---', '', '# 目标', '排序用例占位卡。', '', '# 验收标准', '- 占位。', '',
        ].join('\n'),
      );
    }
    const serial = [];
    const skip = new Set();
    for (;;) {
      const next = pickNextCard(root, { skipIds: skip });
      if (!next) break;
      serial.push(next.id);
      skip.add(next.id);
    }
    assert.deepEqual(serial, ids(orderCandidates(cards)), '并发挑卡与串行 pickNextCard 用同一把钥匙');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pickLaunchable：队首被在途挡住时，与它相交的后车不许插队，不相交的照常填补空位', () => {
  const a = card('aa-head', ['src/ui/**']);
  const b = card('bb-overlap', ['src/ui/panel.ts']);
  const c = card('cc-free', ['docs/**']);
  const d = card('dd-exclusive', ['docs/other.md'], { exclusive: true });
  const inFlight = [{ id: 'x', state: 'running', hints: ['src/ui/**'], exclusive: false, files: new Set() }];
  const conflictsOf = (cand) => inFlight.map((entry) => conflictsWithEntry(cand.meta, entry)).filter(Boolean);
  assert.deepEqual(pickLaunchable([a, b, c], conflictsOf), { picked: c, head: a, held: [{ id: 'bb-overlap', behind: 'aa-head' }] }, 'bb 与队首 aa 抢同一片文件 → 陪等；cc 独立 → 出航');
  assert.deepEqual(pickLaunchable([a, b], conflictsOf), { picked: null, head: a, held: [{ id: 'bb-overlap', behind: 'aa-head' }] });
  assert.deepEqual(pickLaunchable([a, d], conflictsOf), { picked: null, head: a, held: [{ id: 'dd-exclusive', behind: 'aa-head' }] }, '独占卡与任何卡相交，队首等不到它也走不了');
  assert.deepEqual(pickLaunchable([c, a, b], conflictsOf), { picked: c, head: null, held: [] }, '队首可派就直接派，不看后面');
  assert.deepEqual(pickLaunchable([], conflictsOf), { picked: null, head: null, held: [] });
});

test('validateCard：exclusive 非布尔回落 false 并告警；max_merge_retries 缺省 2 且可被卡面覆盖', () => {
  const base = { id: 'budget-x', type: 'docs', files_hint: ['docs/**'], workflows: ['feature-branch'] };
  assert.equal(DEFAULT_BUDGET.max_merge_retries, 2);
  assert.equal(validateCard({ ...base }).budget.max_merge_retries, 2, '预算缺字段回落默认值');
  assert.equal(validateCard({ ...base, budget: { max_merge_retries: 4 } }).budget.max_merge_retries, 4);
  assert.equal(validateCard({ ...base }).exclusive, false, '缺省不独占');
  assert.equal(validateCard({ ...base, exclusive: true }).exclusive, true);
  const warned = [];
  const orig = console.warn;
  console.warn = (m) => warned.push(m);
  try {
    assert.equal(validateCard({ ...base, exclusive: 'yes' }).exclusive, false);
  } finally {
    console.warn = orig;
  }
  assert.equal(warned.length, 1);
  assert.match(warned[0], /exclusive/);
});

// ---------------------------------------------------------------------------
// 合并列车就绪判定
// ---------------------------------------------------------------------------

test('mergeReadyDecision：merge_ready 之后没有更新的裁决才算就绪；列车路过未处置（deferred）不改就绪态', () => {
  const ready = [{ type: 'auto_merge' }, { type: 'merge_ready', level: 'L0', head: 'abc' }];
  assert.equal(mergeReadyDecision(ready)?.head, 'abc');
  assert.equal(mergeReadyDecision([{ type: 'merge_ready' }, { type: 'merge_train', outcome: 'deferred' }])?.type, 'merge_ready', '在途未清空被原样交回：下个静默点再整合');
  assert.equal(mergeReadyDecision([{ type: 'merge_ready' }, { type: 'merge_train', outcome: 'merged' }]), null);
  assert.equal(mergeReadyDecision([{ type: 'merge_ready' }, { type: 'merge_train', outcome: 'skipped' }]), null, '列车处置过的终局不再自动重采');
  for (const type of ['human_gate', 'awaiting_human', 'merge_rework', 'merged', 'failed']) {
    assert.equal(mergeReadyDecision([{ type: 'merge_ready' }, { type }]), null, `${type} 是更新的裁决`);
  }
  assert.equal(mergeReadyDecision([{ type: 'auto_merge' }, { type: 'merged' }]), null, '从未就绪');
  assert.equal(mergeReadyDecision([]), null);
});

test('mergeTrainEnvName：随 envPrefix 派生（缺省 AGENTS）', () => {
  assert.equal(mergeTrainEnvName({ envPrefix: 'DOCK' }), 'DOCK_MERGE_TRAIN');
  assert.equal(mergeTrainEnvName({}), 'AGENTS_MERGE_TRAIN');
  assert.equal(mergeTrainEnvName(undefined), 'AGENTS_MERGE_TRAIN');
});

// ---------------------------------------------------------------------------
// 在途登记（真实 git 拓扑）
// ---------------------------------------------------------------------------

function moveCardFile(port, id, from, to) {
  const dir = path.join(port, '.dockmaster', 'state', 'queue');
  fs.mkdirSync(path.join(dir, to), { recursive: true });
  fs.renameSync(path.join(dir, from, `${id}.md`), path.join(dir, to, `${id}.md`));
}

function appendEventLine(port, id, event) {
  const dir = path.join(port, '.dockmaster', 'state', 'logs', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
}

test('rebaseOntoBase：真冲突还原现场并报清单；非冲突原因停下报 rebase_failed 且不误报冲突；有未提交改动时跳过', () => {
  const port = makePort({ files: { 'docs/shared.md': 'line\n' } });
  try {
    // 真冲突：基准与任务改了同一行
    claimCard(port, 'wt-clash', 'docs/shared.md', 'task side\n');
    commitFileOnBase(port, 'docs/shared.md', 'base side\n');
    const clashWt = path.join(port, '.dockmaster', 'worktrees', 'wt-clash');
    const clash = rebaseOntoBase(clashWt, 'develop');
    assert.equal(clash.conflict, true);
    assert.deepEqual(clash.files, ['docs/shared.md']);
    assert.equal(clash.behind, 1);
    assert.equal(gitIn(clashWt, ['status', '--porcelain']), '', '冲突后分支还原到 rebase 前，worktree 干净');
    assert.equal(fs.readFileSync(path.join(clashWt, 'docs', 'shared.md'), 'utf8'), 'task side\n');

    // 非冲突原因停下：pre-rebase hook 拒绝
    claimCard(port, 'wt-refused', 'docs/other.md', 'x\n');
    commitFileOnBase(port, 'docs/upstream.md', 'up\n');
    fs.mkdirSync(path.join(port, '.githooks'), { recursive: true });
    fs.writeFileSync(path.join(port, '.githooks', 'pre-rebase'), '#!/bin/sh\nexit 1\n');
    fs.chmodSync(path.join(port, '.githooks', 'pre-rebase'), 0o755);
    gitIn(port, ['config', 'core.hooksPath', path.join(port, '.githooks')]); // 相对路径按「hook 在哪跑」解析（linked worktree 根），必须写绝对路径
    const refusedWt = path.join(port, '.dockmaster', 'worktrees', 'wt-refused');
    const before = gitIn(refusedWt, ['rev-parse', 'HEAD']);
    const refused = rebaseOntoBase(refusedWt, 'develop');
    assert.equal(refused.skipped, 'rebase_failed');
    assert.equal(refused.conflict, false, '不是冲突：不该打出 0 个文件的回炉指令');
    assert.equal(refused.rebased, false);
    assert.equal(gitIn(refusedWt, ['rev-parse', 'HEAD']), before, '现场原样');
    assert.equal(gitIn(refusedWt, ['status', '--porcelain']), '');
    gitIn(port, ['config', '--unset', 'core.hooksPath']);

    // 未提交改动：git 会拒绝 rebase，跳过同步
    claimCard(port, 'wt-dirty', 'docs/dirty.md', 'a\n');
    commitFileOnBase(port, 'docs/upstream2.md', 'up2\n'); // 落后才落后，才会走到 rebase 这一步
    fs.writeFileSync(path.join(port, '.dockmaster', 'worktrees', 'wt-dirty', 'docs', 'dirty.md'), 'b\n');
    const dirty = rebaseOntoBase(path.join(port, '.dockmaster', 'worktrees', 'wt-dirty'), 'develop');
    assert.equal(dirty.skipped, 'dirty');
    assert.equal(dirty.conflict, false);

    // 不落后：无需同步
    claimCard(port, 'wt-fresh', 'docs/fresh.md', 'a\n');
    const fresh = rebaseOntoBase(path.join(port, '.dockmaster', 'worktrees', 'wt-fresh'), 'develop');
    assert.deepEqual([fresh.behind, fresh.rebased, fresh.conflict], [0, false, false]);
  } finally {
    cleanupPort(port);
  }
});

test('worktreeTouchSet：相对基准的已提交 ∪ 未提交 ∪ 未跟踪；NOTES.md 不算', () => {
  const port = makePort();
  try {
    claimCard(port, 'wt-touch', 'src/committed.ts', 'a\n'); // 已提交
    const wt = path.join(port, '.dockmaster', 'worktrees', 'wt-touch');
    fs.writeFileSync(path.join(wt, 'src/dirty.ts'), 'b\n'); // 未提交
    fs.writeFileSync(path.join(wt, 'src/untracked.ts'), 'c\n'); // 未跟踪
    fs.writeFileSync(path.join(wt, 'NOTES.md'), 'notes\n'); // 交接文档永不入库
    const files = worktreeTouchSet(wt, 'develop');
    assert.deepEqual([...files].sort(), ['src/committed.ts', 'src/dirty.ts', 'src/untracked.ts']);
  } finally {
    cleanupPort(port);
  }
});

test('collectInFlight：四路来源——刚发射的子进程、存活任务锁、认领卡、列车待整合卡；等人工批示 / blocked 不算', () => {
  const port = makePort();
  try {
    submitCard(port, { id: 'x-claimed', hints: 'docs/notes-x-claimed.md' });
    claimCard(port, 'x-claimed', 'src/drift.ts', 'scope drift\n', { commit: false }); // 认领卡的实际改动越出了声明面
    submitCard(port, { id: 'r-ready', hints: 'docs/notes-r-ready.md' });
    claimCard(port, 'r-ready', 'docs/notes-r-ready.md', 'ready\n');
    moveCardFile(port, 'r-ready', 'running', 'awaiting-human');
    appendEventLine(port, 'r-ready', { type: 'auto_merge' });
    appendEventLine(port, 'r-ready', { type: 'merge_ready', level: 'L0' });
    submitCard(port, { id: 'h-gated', hints: 'docs/notes-h-gated.md' });
    claimCard(port, 'h-gated', 'docs/notes-h-gated.md', 'gated\n');
    moveCardFile(port, 'h-gated', 'running', 'awaiting-human');
    appendEventLine(port, 'h-gated', { type: 'awaiting_human' });
    submitCard(port, { id: 'b-blocked', hints: 'docs/notes-b-blocked.md' });
    claimCard(port, 'b-blocked', 'docs/notes-b-blocked.md', 'blocked\n');
    moveCardFile(port, 'b-blocked', 'running', 'blocked');
    submitCard(port, { id: 'l-locked', hints: 'src/locked/**' }); // 还在 pending/：别的终端的 run 刚起步、尚无 worktree
    fs.writeFileSync(path.join(port, '.dockmaster', 'state', '.run-l-locked.lock'), JSON.stringify({ pid: 999_999, task: 'l-locked', cmd: 'run', acquired_at: new Date().toISOString(), beat: Date.now() }));
    submitCard(port, { id: 's-stale', hints: 'src/stale/**' }); // 陈锁：持有者早已退出
    fs.writeFileSync(path.join(port, '.dockmaster', 'state', '.run-s-stale.lock'), JSON.stringify({ pid: 999_998, task: 's-stale', cmd: 'run', acquired_at: new Date().toISOString(), beat: Date.now() - 3_600_000 }));

    const registry = collectInFlight({
      repoRoot: port,
      baseBranch: 'develop',
      activeCards: [{ id: 'a-just-launched', hints: ['docs/notes-a-just-launched.md'] }], // 卡还在 pending/、worktree 未建
      isAwaitingTrain: (events) => mergeReadyDecision(events) !== null,
    });
    const byId = Object.fromEntries(registry.map((e) => [e.id, e]));
    assert.deepEqual(registry.map((e) => e.id).sort(), ['a-just-launched', 'l-locked', 'r-ready', 'x-claimed']);
    assert.equal(byId['a-just-launched'].state, 'running', '刚发射的子进程按调用方手里的声明面登记');
    assert.deepEqual(byId['a-just-launched'].hints, ['docs/notes-a-just-launched.md']);
    assert.equal(byId['a-just-launched'].files.size, 0, 'worktree 未建：实际改动面为空，声明面仍在');
    assert.equal(byId['l-locked'].state, 'pending', '存活任务锁：run 刚起步、卡还在 pending/ 也算在途');
    assert.equal(byId['s-stale'], undefined, '陈锁不算在途');
    assert.equal(byId['r-ready'].state, 'awaiting-human', '列车待整合的卡：改动未进基准');
    assert.equal(byId['h-gated'], undefined, '等人工批示的卡不算——拦着相关卡不派只会饿死');
    assert.equal(byId['b-blocked'], undefined, 'blocked 卡不算：现场已停放');
    assert.deepEqual([...byId['x-claimed'].files].sort(), ['src/drift.ts'], '认领卡补实际改动面');
    assert.deepEqual(conflictsWithEntry(card('y', ['src/drift.ts']).meta, byId['x-claimed']), { id: 'x-claimed', via: 'files' });
    assert.equal(conflictsWithEntry(card('y', ['src/drift.ts']).meta, byId['r-ready']), null, '不相交的在途不拦');
    // 不传 activeCards：同一时刻没有别的来源能看见刚发射的那张卡
    const withoutActive = collectInFlight({ repoRoot: port, baseBranch: 'develop' });
    assert.equal(withoutActive.some((e) => e.id === 'a-just-launched'), false);
    assert.equal(gitIn(port, ['status', '--porcelain', '--untracked-files=no']), '', '采集只读，主检出不脏');
  } finally {
    cleanupPort(port);
  }
});
