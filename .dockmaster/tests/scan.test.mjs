// scan 信号源纯函数单测：依赖审计 JSON 解析（不可用 ≠ 无漏洞）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAuditJson } from '../scripts/orchestrator/scan.mjs';

test('parseAuditJson：npm ENOLOCK 报错必须判不可用，不当 clean', () => {
  const r = parseAuditJson({ error: { code: 'ENOLOCK', summary: 'This command requires an existing lockfile.' } }, 'npm-audit');
  assert.equal(r.ok, false);
  assert.match(r.reason, /ENOLOCK/);
});

test('parseAuditJson：npm 空漏洞表才是 clean', () => {
  const r = parseAuditJson({ vulnerabilities: {}, metadata: { vulnerabilities: { total: 0 } } }, 'npm-audit');
  assert.equal(r.ok, true);
  assert.deepEqual(r.names, []);
});

test('parseAuditJson：npm 漏洞条目与总数', () => {
  const r = parseAuditJson({ vulnerabilities: { lodash: { severity: 'high' }, a: { severity: 'low' } }, metadata: { vulnerabilities: { total: 2 } } }, 'npm-audit');
  assert.equal(r.ok, true);
  assert.deepEqual(r.names, ['a', 'lodash']);
  assert.equal(r.total, 2);
  assert.match(r.items, /lodash\(high\)/);
});

test('parseAuditJson：pip-audit 包数组', () => {
  const r = parseAuditJson([{ name: 'requests', vulns: [{ id: 'CVE-1' }] }, { name: 'ok', vulns: [] }], 'pip-audit');
  assert.equal(r.ok, true);
  assert.deepEqual(r.names, ['requests']);
  assert.equal(r.goalLabel, 'pip-audit');
});

test('parseAuditJson：pip-audit 2.x {dependencies:[...]} 对象口径', () => {
  const r = parseAuditJson({ dependencies: [{ name: 'pytz', version: '2026.6', vulns: [] }, { name: 'tqdm', version: '4.70.1', vulns: [{ id: 'CVE-2' }] }], fixes: [] }, 'pip-audit');
  assert.equal(r.ok, true);
  assert.deepEqual(r.names, ['tqdm']);
  assert.equal(r.goalLabel, 'pip-audit');
});

test('parseAuditJson：pip 模式非数组判不可用；npm 缺字段判不可用', () => {
  assert.equal(parseAuditJson({ foo: 1 }, 'pip-audit').ok, false);
  assert.equal(parseAuditJson({ foo: 1 }, 'npm-audit').ok, false);
});


test('scanTests：files_hint 随项目布局（测试根 + 代码根）', async () => {
  const { scanTests } = await import('../scripts/orchestrator/scan.mjs');
  const r = await scanTests(process.cwd(), 'python -c "import sys; sys.exit(2)"', {
    layout: { codeRoots: ['app/'], testRoots: ['qa/'] },
  });
  assert.equal(r.length, 1);
  assert.deepEqual(r[0].files_hint, ['qa/**', 'app/**']);
});


test('scanTodo：codeRoots 支持单文件（根目录脚本覆盖）', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { scanTodo } = await import('../scripts/orchestrator/scan.mjs');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-roots-'));
  fs.writeFileSync(path.join(repo, 'root_script.py'), '# TODO: 根目录脚本也要被扫到\n');
  const cards = scanTodo(repo, {
    layout: { codeRoots: ['root_script.py'], codeExts: ['.py'], commentSyntax: ['#'] },
  });
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].files_hint, ['root_script.py']);
});


test('scanTodo：TODO 文本提到的真实文件纳入 files_hint，幻影路径忽略', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { scanTodo } = await import('../scripts/orchestrator/scan.mjs');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-hints-'));
  fs.writeFileSync(path.join(repo, 'note.py'), '# TODO: 修复 target.py 的时间域；不要信 ghost.py\n');
  fs.writeFileSync(path.join(repo, 'target.py'), '# target\n');
  const cards = scanTodo(repo, {
    layout: { codeRoots: ['note.py'], codeExts: ['.py'], commentSyntax: ['#'] },
  });
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].files_hint, ['note.py', 'target.py']);
  assert.match(cards[0].goal, /时间域/);
});


test('scanTests：文件根的 files_hint 是精确路径，不是 file.py/**', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { scanTests } = await import('../scripts/orchestrator/scan.mjs');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-testhint-'));
  fs.writeFileSync(path.join(repo, 'root.py'), 'print(1)\n');
  const r = await scanTests(repo, 'python -c "import sys; sys.exit(2)"', {
    layout: { codeRoots: ['root.py'], testRoots: [] },
  });
  assert.deepEqual(r[0].files_hint, ['root.py']);
});


test('scanKnownIssues：级别映射 priority，跳过已闭环/暂缓', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { scanKnownIssues } = await import('../scripts/orchestrator/scan.mjs');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-ki-'));
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'x.py'), '# x\n');
  fs.mkdirSync(path.join(repo, 'docs'));
  fs.writeFileSync(path.join(repo, 'docs', 'ki.md'), [
    '| ID | 级别 | 位置 | 一句话 | 状态 |',
    '|---|---|---|---|---|',
    '| DEMO-01 | P1 | src/x.py | 高优修复 >1s | 未修 | feature | 产物逐字节一致 |',
    '| DEMO-02 | P3 | src/x.py | 低优修复 | 待办 |',
    '| DEMO-03 | P2 | src/x.py | 已完成 | 已闭环 |',
    '| DEMO-04 | P2 | src/x.py | 暂缓项 | 暂缓 |',
  ].join('\n'));
  const cards = scanKnownIssues(repo, { knownIssuesDoc: 'docs/ki.md', layout: { codeRoots: ['src/'], codeExts: ['.py'] } });
  assert.equal(cards.length, 2);
  assert.equal(cards[0].priority, 'high');
  assert.equal(cards[0].type, 'feature');
  assert.match(cards[0].goal, />1s/);
  assert.match(cards[0].acceptance, /产物逐字节一致/);
  assert.equal(cards[1].priority, 'low');
  assert.deepEqual(cards[0].files_hint, ['src/x.py']);
});
