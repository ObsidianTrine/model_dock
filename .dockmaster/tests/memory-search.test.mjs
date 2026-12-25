// memory-search.test.mjs — T-8 阶段四：情节检索（memory-search.mjs）回归锚。
// 覆盖：events 域命中（行号/任务归属）、中文子串、cards 域、research 域递归、scope 过滤、
// 权重排序（多命中行优先）、limit 截断与 total、空查询与无命中。夹具 = 临时目录手工摆
// state 树（模块按约定相对路径推导，不依赖真实仓库根）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { searchMemory } from '../scripts/orchestrator/memory-search.mjs';

function mkRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't8-search-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const s of ['pending', 'running', 'reviewing', 'awaiting-human', 'merged', 'failed', 'blocked']) {
    fs.mkdirSync(path.join(dir, '.dockmaster', 'state', 'queue', s), { recursive: true });
  }
  fs.mkdirSync(path.join(dir, '.dockmaster', 'state', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.dockmaster', 'state', 'research', 'nested'), { recursive: true });
  return dir;
}

function writeEvents(repoRoot, taskId, lines) {
  const dir = path.join(repoRoot, '.dockmaster', 'state', 'logs', taskId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'events.jsonl'), lines.join('\n') + '\n');
}

test('events 域：中文子串命中，行号与任务归属正确', (t) => {
  const repo = mkRepo(t);
  writeEvents(repo, 'fix-a', [
    '{"seq":1,"type":"task_submitted"}',
    '{"seq":2,"type":"human_gate","decision":"rejected","reason":"人工驳回：导出格式不对，应保留表头"}',
    '{"seq":3,"type":"merged"}',
  ]);
  const { hits, total } = searchMemory(repo, '驳回');
  assert.equal(total, 1);
  assert.equal(hits[0].task, 'fix-a');
  assert.equal(hits[0].lineNo, 2);
  assert.match(hits[0].file, /logs\/fix-a\/events\.jsonl$/);
});

test('cards 域：队列卡命中（scope=cards 时不扫 events）', (t) => {
  const repo = mkRepo(t);
  writeEvents(repo, 'fix-a', ['{"seq":1,"reason":"表头丢了"}']);
  fs.writeFileSync(path.join(repo, '.dockmaster', 'state', 'queue', 'merged', 'fix-a.md'), '---\nid: fix-a\n---\n\n# 目标\n修复导出表头问题\n');
  const onlyCards = searchMemory(repo, '表头', { scope: 'cards' });
  assert.equal(onlyCards.total, 1);
  assert.match(onlyCards.hits[0].file, /queue\/merged\/fix-a\.md$/);
  const all = searchMemory(repo, '表头');
  assert.equal(all.total, 2); // cards + events 双域
});

test('research 域：递归扫描子目录 brief', (t) => {
  const repo = mkRepo(t);
  fs.writeFileSync(path.join(repo, '.dockmaster', 'state', 'research', 'nested', 'memory-survey.md'), '调研结论：三层记忆范式\n');
  const { hits } = searchMemory(repo, '范式', { scope: 'research' });
  assert.equal(hits.length, 1);
  assert.match(hits[0].file, /research\/nested\/memory-survey\.md$/);
});

test('权重排序：多命中行排前；mtime 新者先', (t) => {
  const repo = mkRepo(t);
  writeEvents(repo, 'old', ['驳回一次', '驳回两次又驳回']);
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  sleep(15);
  writeEvents(repo, 'new', ['只有一次驳回']);
  const { hits } = searchMemory(repo, '驳回');
  assert.equal(hits[0].task, 'old'); // 双命中权重高，压过更新的单命中
  assert.equal(hits[1].task, 'new');
});

test('limit 截断并回报 total', (t) => {
  const repo = mkRepo(t);
  writeEvents(repo, 't1', ['驳回甲', '驳回乙', '驳回丙']);
  writeEvents(repo, 't2', ['驳回丁']);
  const { hits, total } = searchMemory(repo, '驳回', { limit: 2 });
  assert.equal(total, 4);
  assert.equal(hits.length, 2);
});

test('空查询与无命中：零命中结构（CLI 层据此 exit 1）', (t) => {
  const repo = mkRepo(t);
  assert.deepEqual(searchMemory(repo, '  '), { hits: [], total: 0 });
  const r = searchMemory(repo, '不存在的词');
  assert.deepEqual(r.hits, []);
  assert.equal(r.total, 0);
});

test('大小写不敏感：英文子串命中', (t) => {
  const repo = mkRepo(t);
  writeEvents(repo, 'en', ['{"type":"Review_Verdict","blockers":0}']);
  const { hits } = searchMemory(repo, 'review_verdict');
  assert.equal(hits.length, 1);
});
