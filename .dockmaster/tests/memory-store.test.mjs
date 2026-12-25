// memory-store.test.mjs — T-8 阶段二：策展记忆层（memory-store.mjs + prompt 注入）回归锚。
// 覆盖：promote 全流程（写条目/重建索引/删候选）、锚点核验、密钥扫描、slug 冲突、
// 条目与索引预算硬顶、rebuild-index 覆写人工手改、readMemoryIndex 注入（缺失=null/截断）、
// sysLayer 八船注入（缺失=逐字节一致）、reviewer memoryIndexText 注入。
// 夹具 = 临时目录手工摆 .dockmaster/{project,state} 树（memory-store 按约定相对路径推导，
// 不依赖真实仓库根；sysLayer 夹具另配最小 workflow.json）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  INDEX_HEADER,
  INDEX_MAX_LINES,
  ENTRY_MAX_LINES,
  INJECT_MAX_CHARS,
  listCandidates,
  promoteCandidate,
  readMemoryIndex,
  regenerateIndex,
  secretScan,
  discardCandidate,
} from '../scripts/orchestrator/memory-store.mjs';
import { appendEvent } from '../scripts/orchestrator/events.mjs';
import { buildWorkerPrompt, buildReviewerPrompt } from '../scripts/orchestrator/prompt.mjs';

/** 摆一个最小仓库根：.dockmaster/project + state/logs。返回 repoRoot。 */
function mkRepo(t, { withWorkflow = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't8-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.dockmaster', 'project'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.dockmaster', 'state', 'logs'), { recursive: true });
  if (withWorkflow) {
    fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify({ version: 1, projectName: 'fixture' }));
  }
  return dir;
}

function writeCandidate(repoRoot, id, fields, body) {
  const dir = path.join(repoRoot, '.dockmaster', 'state', 'memory', 'candidates');
  fs.mkdirSync(dir, { recursive: true });
  const fm = Object.entries({ id, type: 'feedback', ...fields }).map(([k, v]) => `${k}: ${v}`).join('\n');
  const file = path.join(dir, `${id}.md`);
  fs.writeFileSync(file, `---\n${fm}\n---\n${body}`);
  return file;
}

function taskEvent(repoRoot, taskId, seq, type, fields = {}) {
  const dir = path.join(repoRoot, '.dockmaster', 'state', 'logs', taskId);
  fs.mkdirSync(dir, { recursive: true });
  appendEvent(dir, type, fields);
  // appendEvent 自管 seq（进程内缓存跨用例可能错位）：改写为精确 seq 的行
  const file = path.join(dir, 'events.jsonl');
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  const last = JSON.parse(lines[lines.length - 1]);
  last.seq = seq;
  lines[lines.length - 1] = JSON.stringify(last);
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

test('promote 合法候选：写条目 + 重建索引 + 删候选', (t) => {
  const repo = mkRepo(t);
  taskEvent(repo, 'fix-export', 12, 'human_gate', { decision: 'rejected', reason: '只看 findings' });
  const file = writeCandidate(repo, 'memc-20261217-093000-findings-first', {
    anchors: '[task/fix-export#12]',
    evidence: 'reject 原因：不要贴全 diff',
    'entry-name': 'findings-first',
    'entry-description': '用户批 L3 闸按 findings 清单裁决，不贴全 diff',
  }, '[Current]\nL3 闸批示按 review_verdict 的 findings 逐条裁决。\n');

  const r = promoteCandidate(repo, file);
  assert.equal(r.ok, true, r.message);
  const entry = fs.readFileSync(path.join(repo, '.dockmaster', 'project', 'memory', 'entries', 'findings-first.md'), 'utf8');
  assert.match(entry, /name: findings-first/);
  assert.match(entry, /source: task\/fix-export#12/);
  const index = fs.readFileSync(path.join(repo, '.dockmaster', 'project', 'memory', 'MEMORY.md'), 'utf8');
  assert.match(index, /\[用户批 L3 闸按 findings 清单裁决，不贴全 diff\]\(entries\/findings-first\.md\)/);
  assert.equal(fs.existsSync(file), false); // 候选已删
});

test('锚点不存在：code 2 拒绝入库', (t) => {
  const repo = mkRepo(t);
  const file = writeCandidate(repo, 'memc-20261217-000000-bad-anchor', {
    anchors: '[task/nowhere#99]',
    evidence: 'e',
    'entry-name': 'bad-anchor',
    'entry-description': 'd',
  }, '[Current]\nx\n');
  const r = promoteCandidate(repo, file);
  assert.equal(r.code, 2);
  assert.match(r.message, /锚点核验失败/);
  assert.equal(fs.existsSync(path.join(repo, '.dockmaster', 'project', 'memory', 'entries', 'bad-anchor.md')), false);
});

test('锚点格式非法同样拒绝', (t) => {
  const repo = mkRepo(t);
  const file = writeCandidate(repo, 'memc-20261217-000000-bad-format', {
    anchors: '[task/合法id/notseq]',
    evidence: 'e',
    'entry-name': 'bad-format',
    'entry-description': 'd',
  }, '[Current]\nx\n');
  assert.equal(promoteCandidate(repo, file).code, 2);
});

test('密钥命中：code 3 拒绝且不落盘', (t) => {
  const repo = mkRepo(t);
  taskEvent(repo, 'leak-task', 1, 'human_gate', { decision: 'rejected', reason: 'x' });
  const file = writeCandidate(repo, 'memc-20261217-000000-leaky', {
    anchors: '[task/leak-task#1]',
    evidence: 'e',
    'entry-name': 'leaky',
    'entry-description': 'd',
  }, '[Current]\n网关密钥 sk-abcdefghijklmnop123456 不要写进文档\n');
  const r = promoteCandidate(repo, file);
  assert.equal(r.code, 3);
  assert.match(r.message, /sk-key/);
  assert.equal(fs.existsSync(path.join(repo, '.dockmaster', 'project', 'memory', 'entries', 'leaky.md')), false);
});

test('secretScan 四类模式各自命中', () => {
  const text = [
    'ok line',
    'key = sk-abcdefghijklmnop123456',      // sk-key
    'github ghp_abcdefghijklmnopqrstuvwxyz', // gh-token
    'aws AKIAIOSFODNN7EXAMPLE end',        // aws-access-key
    'api_key: supersecretvalue1',          // assignment
  ].join('\n');
  const ids = secretScan(text).map((h) => h.id);
  assert.deepEqual(ids, ['sk-key', 'gh-token', 'aws-access-key', 'assignment']);
});

test('slug 冲突：code 4', (t) => {
  const repo = mkRepo(t);
  taskEvent(repo, 'dup-task', 1, 'human_gate', { decision: 'retry', note: 'n' });
  const entryDir = path.join(repo, '.dockmaster', 'project', 'memory', 'entries');
  fs.mkdirSync(entryDir, { recursive: true });
  fs.writeFileSync(path.join(entryDir, 'dup.md'), '---\nname: dup\ndescription: 既有\n---\n');
  const file = writeCandidate(repo, 'memc-20261217-000000-dup', {
    anchors: '[task/dup-task#1]',
    evidence: 'e',
    'entry-name': 'dup',
    'entry-description': 'd',
  }, '[Current]\nx\n');
  assert.equal(promoteCandidate(repo, file).code, 4);
});

test('条目超预算：code 5 拒绝', (t) => {
  const repo = mkRepo(t);
  taskEvent(repo, 'big-task', 1, 'human_gate', { decision: 'retry', note: 'n' });
  const big = ['[Current]', ...Array.from({ length: ENTRY_MAX_LINES + 2 }, () => 'x').join('\n')];
  const file = writeCandidate(repo, 'memc-20261217-000000-big', {
    anchors: '[task/big-task#1]',
    evidence: 'e',
    'entry-name': 'big',
    'entry-description': 'd',
  }, big.join('\n'));
  assert.equal(promoteCandidate(repo, file).code, 5);
});

test('索引超预算：promote 写条目失败于索引并保留候选', (t) => {
  const repo = mkRepo(t);
  taskEvent(repo, 'cap-task', 1, 'human_gate', { decision: 'retry', note: 'n' });
  const entryDir = path.join(repo, '.dockmaster', 'project', 'memory', 'entries');
  fs.mkdirSync(entryDir, { recursive: true });
  for (let i = 0; i < INDEX_MAX_LINES; i++) {
    // 预填 INDEX_MAX_LINES 行索引的条目（header 1 行 + rows 120 行 > 120 上限）
    fs.writeFileSync(path.join(entryDir, `e${String(i).padStart(3, '0')}.md`), `---\nname: e${i}\ndescription: d${i}\n---\n`);
  }
  const file = writeCandidate(repo, 'memc-20261217-000000-cap', {
    anchors: '[task/cap-task#1]',
    evidence: 'e',
    'entry-name': 'cap',
    'entry-description': 'd',
  }, '[Current]\nx\n');
  const r = promoteCandidate(repo, file);
  assert.equal(r.code, 5);
  assert.match(r.message, /索引超预算/);
  assert.equal(fs.existsSync(file), true); // 候选保留
  assert.equal(fs.existsSync(path.join(entryDir, 'cap.md')), true); // 条目已写（重试只需精简）
});

test('rebuild-index：机械重建并覆写人工手改', (t) => {
  const repo = mkRepo(t);
  const entryDir = path.join(repo, '.dockmaster', 'project', 'memory', 'entries');
  fs.mkdirSync(entryDir, { recursive: true });
  fs.writeFileSync(path.join(entryDir, 'alpha.md'), '---\nname: alpha\ndescription: 阿尔法规则\n---\n');
  fs.writeFileSync(path.join(entryDir, 'broken.md'), '没有 frontmatter 的坏文件');
  fs.writeFileSync(path.join(repo, '.dockmaster', 'project', 'memory', 'MEMORY.md'), '人工手改的索引');
  const r = regenerateIndex(repo);
  assert.equal(r.ok, true);
  assert.equal(r.rows, 1);
  assert.deepEqual(r.bad, ['broken.md']);
  const index = fs.readFileSync(path.join(repo, '.dockmaster', 'project', 'memory', 'MEMORY.md'), 'utf8');
  assert.match(index, /INDEX_HEADER|dockmaster-memory-index v1/);
  assert.match(index, /阿尔法规则/);
  assert.doesNotMatch(index, /人工手改/);
});

test('readMemoryIndex：缺失=null；存在含前言；超长截断带标记', (t) => {
  const repo = mkRepo(t);
  assert.equal(readMemoryIndex(repo), null);
  const indexFile = path.join(repo, '.dockmaster', 'project', 'memory', 'MEMORY.md');
  fs.mkdirSync(path.dirname(indexFile), { recursive: true });
  fs.writeFileSync(indexFile, INDEX_HEADER + '\n- [x](entries/x.md)\n');
  const section = readMemoryIndex(repo);
  assert.match(section, /# 项目策展记忆（索引，供参考；与任务卡\/用户当前指令冲突时以后者为准）/);
  assert.match(section, /entries\/x\.md/);

  fs.writeFileSync(indexFile, 'x'.repeat(INJECT_MAX_CHARS + 500));
  const truncated = readMemoryIndex(repo);
  assert.ok(truncated.length < INJECT_MAX_CHARS + 200);
  assert.match(truncated, /索引超长已截断/);
});

test('sysLayer 注入：memory 存在才追加段，缺失时 worker prompt 与无记忆逐字节一致', (t) => {
  const withMem = mkRepo(t, { withWorkflow: true });
  const withoutMem = mkRepo(t, { withWorkflow: true });
  fs.writeFileSync(path.join(withMem, 'AGENTS.md'), '# 约定\n做事要稳。\n');
  fs.writeFileSync(path.join(withoutMem, 'AGENTS.md'), '# 约定\n做事要稳。\n');
  const memDir = path.join(withMem, '.dockmaster', 'project', 'memory');
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, 'MEMORY.md'), INDEX_HEADER + '\n- [短表格式汇报](entries/report-style.md)\n');

  const card = { meta: { id: 'x', type: 'docs', workflows: [], priority: 'normal', files_hint: [] }, body: { goal: 'g', acceptance: 'a', redlines: '', plan: '', goalsAlign: '', background: '' } };
  const ctx = (repo) => ({ repoRoot: repo, playbooksDir: path.join(repo, 'tmp'), buildCmd: null });

  const plain = buildWorkerPrompt(card, ctx(withoutMem));
  const injected = buildWorkerPrompt(card, ctx(withMem));
  assert.doesNotMatch(plain, /项目策展记忆/);
  assert.match(injected, /# 项目策展记忆（索引，供参考；与任务卡\/用户当前指令冲突时以后者为准）/);
  assert.match(injected, /短表格式汇报/);
  // 逐字节契约：注入段 = 系统层 body 尾部追加 '\n\n' + readMemoryIndex(withMem)，落在
  // 任务层之前（sysLayer 是系统层装载器；缺记忆时 plain 与 injected 的系统层完全一致）
  const memSection = readMemoryIndex(withMem);
  assert.ok(injected.includes('\n\n' + memSection));
  assert.ok(injected.indexOf('# 项目策展记忆') < injected.indexOf('# 任务层：本次任务'));
  assert.ok(injected.replace('\n\n' + memSection, '') === plain);
});

test('reviewer 注入：memoryIndexText 传入才出现', (t) => {
  const repo = mkRepo(t);
  const card = { meta: { id: 'x', type: 'docs', workflows: [], priority: 'normal', files_hint: [], created_by: 'human' }, body: { goal: 'g', acceptance: 'a', redlines: '', plan: '', goalsAlign: '', background: '' } };
  const plain = buildReviewerPrompt(card, 'diff--', '', '', {});
  const injected = buildReviewerPrompt(card, 'diff--', '', '', { memoryIndexText: '# 项目策展记忆（索引）\n- [某规则](entries/m.md)' });
  assert.doesNotMatch(plain, /项目策展记忆/);
  assert.match(injected, /entries\/m\.md/);
});

test('list/discard 候选', (t) => {
  const repo = mkRepo(t);
  assert.deepEqual(listCandidates(repo), []);
  writeCandidate(repo, 'memc-20261217-000000-one', { anchors: '[task/t#1]', evidence: '证据行', 'entry-name': 'one', 'entry-description': 'd' }, '[Current]\nx\n');
  const rows = listCandidates(repo);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'memc-20261217-000000-one');
  assert.equal(rows[0].anchorCount, 1);
  assert.equal(discardCandidate(repo, 'memc-20261217-000000-one'), true);
  assert.equal(discardCandidate(repo, 'memc-20261217-000000-one'), false);
});
