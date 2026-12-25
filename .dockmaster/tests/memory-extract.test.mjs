// memory-extract.test.mjs — T-8 阶段三：偏好提取（memory-extract.mjs）回归锚。
// 覆盖：rejected/retry 产 feedback 候选、blocked 非机械原因产 project 候选、机械原因跳过、
// 光标增量（二次扫描零新增）、上限截断且光标照推、去重（已有条目/已有候选的锚点跳过）、
// dry 零写入。夹具 = 临时目录手工摆 state 树 + project/memory（与模块推导契约一致）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runMemoryExtraction, MECHANICAL_BLOCK_REASONS } from '../scripts/orchestrator/memory-extract.mjs';

function mkRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't8-extract-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.dockmaster', 'project', 'memory', 'entries'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.dockmaster', 'state', 'logs'), { recursive: true });
  return dir;
}

/** 写一个任务的 events.jsonl（精确 seq/ts，绕开 appendEvent 的进程内 seq 缓存）。 */
function writeEvents(repoRoot, taskId, events) {
  const dir = path.join(repoRoot, '.dockmaster', 'state', 'logs', taskId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'events.jsonl'),
    events.map((e, i) => JSON.stringify({ ts: `2026-12-17T10:00:${String(i).padStart(2, '0')}.000+08:00`, seq: i + 1, ...e })).join('\n') + '\n'
  );
}

function candidateDir(repoRoot) {
  return path.join(repoRoot, '.dockmaster', 'state', 'memory', 'candidates');
}

test('rejected 带原因 → feedback 候选（锚点指向该 seq）', (t) => {
  const repo = mkRepo(t);
  writeEvents(repo, 'fix-a', [
    { type: 'worker_spawned', backend: 'mock' },
    { type: 'human_gate', decision: 'rejected', reason: '导出格式不对，应保留表头' },
  ]);
  const r = runMemoryExtraction(repo);
  assert.equal(r.produced, 1);
  const files = fs.readdirSync(candidateDir(repo)).filter((f) => f.endsWith('.md'));
  assert.equal(files.length, 1);
  const text = fs.readFileSync(path.join(candidateDir(repo), files[0]), 'utf8');
  assert.match(text, /type: feedback/);
  assert.match(text, /anchors: \[task\/fix-a#2\]/);
  assert.match(text, /entry-name: /);
});

test('retry 带 note → feedback 候选', (t) => {
  const repo = mkRepo(t);
  writeEvents(repo, 'fix-b', [{ type: 'human_gate', decision: 'retry', note: '补充：先补单测再改实现' }]);
  const r = runMemoryExtraction(repo);
  assert.equal(r.produced, 1);
  const text = fs.readFileSync(path.join(candidateDir(repo), fs.readdirSync(candidateDir(repo))[0]), 'utf8');
  assert.match(text, /先补单测再改实现/);
});

test('blocked 机械原因跳过；带 cause 的非机械原因产 project 候选', (t) => {
  const repo = mkRepo(t);
  writeEvents(repo, 'blk-a', [
    { type: 'blocked', reason: 'max_test_iterations' },
    { type: 'noop' },
    { type: 'blocked', reason: '上游契约未定', cause: '等 model_dock 契约', hint: '先出接口提案' },
  ]);
  const r = runMemoryExtraction(repo);
  assert.equal(r.produced, 1); // 机械原因跳过，只有第二条命中
  assert.ok(MECHANICAL_BLOCK_REASONS.has('max_test_iterations'));
  const text = fs.readFileSync(path.join(candidateDir(repo), fs.readdirSync(candidateDir(repo))[0]), 'utf8');
  assert.match(text, /type: project/);
  assert.match(text, /task\/blk-a#3/);
});

test('光标增量：二次扫描零新增；追加新事件只产新候选', (t) => {
  const repo = mkRepo(t);
  writeEvents(repo, 'fix-c', [{ type: 'human_gate', decision: 'rejected', reason: '第一次批示' }]);
  assert.equal(runMemoryExtraction(repo).produced, 1);
  assert.equal(runMemoryExtraction(repo).produced, 0); // 光标已推进
  writeEvents(repo, 'fix-c', [
    { type: 'human_gate', decision: 'rejected', reason: '第一次批示' },
    { type: 'human_gate', decision: 'rejected', reason: '第二次批示' },
  ]);
  const r = runMemoryExtraction(repo);
  assert.equal(r.produced, 1); // 只消费 seq>1 的新事件
  const cursor = JSON.parse(fs.readFileSync(path.join(repo, '.dockmaster', 'state', 'memory', 'extract-state.json'), 'utf8'));
  assert.equal(cursor.scanned['fix-c'], 2);
});

test('上限截断：超限只落 maxCandidates 个候选，光标照推（截掉视为已消费）', (t) => {
  const repo = mkRepo(t);
  const events = Array.from({ length: 8 }, (_, i) => ({ type: 'human_gate', decision: 'rejected', reason: `批示原因第${i + 1}条` }));
  writeEvents(repo, 'flood', events);
  const r = runMemoryExtraction(repo, { maxCandidates: 5 });
  assert.equal(r.produced, 5);
  assert.equal(fs.readdirSync(candidateDir(repo)).filter((f) => f.endsWith('.md')).length, 5);
  const cursor = JSON.parse(fs.readFileSync(path.join(repo, '.dockmaster', 'state', 'memory', 'extract-state.json'), 'utf8'));
  assert.equal(cursor.scanned.flood, 8); // 光标推进到最新 seq
  assert.equal(runMemoryExtraction(repo).produced, 0); // 被截掉的不复扫
});

test('去重：锚点已入库（条目 source）或已在候选里 → 跳过', (t) => {
  const repo = mkRepo(t);
  const entryDir = path.join(repo, '.dockmaster', 'project', 'memory', 'entries');
  fs.mkdirSync(entryDir, { recursive: true });
  fs.writeFileSync(path.join(entryDir, 'known.md'), '---\nname: known\ndescription: d\ntype: feedback\nsource: task/known#2\n---\n[Current]\nx\n');
  writeEvents(repo, 'known', [
    { type: 'noop' },
    { type: 'human_gate', decision: 'rejected', reason: '已沉淀过的批示' },
    { type: 'human_gate', decision: 'rejected', reason: '全新批示' },
  ]);
  const r = runMemoryExtraction(repo);
  assert.equal(r.produced, 1); // seq2 已入库跳过，seq3 是新的
  const text = fs.readFileSync(path.join(candidateDir(repo), fs.readdirSync(candidateDir(repo))[0]), 'utf8');
  assert.match(text, /task\/known#3/);
});

test('dry：只报告不落盘（候选目录与光标文件零写入）', (t) => {
  const repo = mkRepo(t);
  writeEvents(repo, 'fix-d', [{ type: 'human_gate', decision: 'rejected', reason: 'dry 场景批示' }]);
  const r = runMemoryExtraction(repo, { dry: true });
  assert.equal(r.produced, 1); // 报告数
  assert.ok(!fs.existsSync(candidateDir(repo)));
  assert.ok(!fs.existsSync(path.join(repo, '.dockmaster', 'state', 'memory', 'extract-state.json')));
});

test('空仓库：零候选零异常', (t) => {
  const repo = mkRepo(t);
  const r = runMemoryExtraction(repo);
  assert.equal(r.produced, 0);
  assert.equal(r.totalPending, 0);
});

test('中文批示 → slug 纯 ASCII（与 promote 的 MEMORY_SLUG_RE 对齐，纯中文退化为 memo）', (t) => {
  const repo = mkRepo(t);
  writeEvents(repo, 'cjk', [
    { type: 'human_gate', decision: 'rejected', reason: 'CHANGELOG 条目要带 commit 引用，按 Keep-a-Changelog 重写' },
    { type: 'human_gate', decision: 'rejected', reason: '纯中文没有英文词的批示' },
  ]);
  runMemoryExtraction(repo);
  const files = fs.readdirSync(candidateDir(repo)).filter((f) => f.endsWith('.md')).sort();
  assert.equal(files.length, 2);
  for (const f of files) {
    const slug = f.replace(/^memc-\d{8}-\d{6}-/, '').replace(/-\d+\.md$|\.md$/, '');
    assert.match(slug, /^[a-z0-9][a-z0-9-]*$/, `候选 slug 含非 ASCII：${f}`);
  }
  // 纯中文批示退化为 memo 段（可被 promote 接受，id 去重序号保唯一）
  assert.ok(files.some((f) => f.includes('-memo')));
});
