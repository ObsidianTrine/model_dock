// gates.mjs 单测：glob 语义、门禁跳过/阻断、配置显式化后的行为。
// 2026-12-07 架构审查补齐——门禁是「改动能否自动合并」的唯一机器判据，此前零单测；
// 同时固化两处 glob 语义修正（`**\/*.py` 不匹配根级文件、Windows 反斜杠模式永不命中）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  GateError,
  DEFAULT_GATE_TIMEOUT_MS,
  globToRegExp,
  changedFiles,
  runArgvTreeSafe,
  gateTscBuild,
  gateLint,
  gateTypecheck,
  gateUiCheck,
  gatePortScan,
  gateNativeScan,
  gateScopePurity,
  gateCliEntry,
} from '../scripts/orchestrator/gates.mjs';

/** 临时 git 仓库：develop 基线 + feat 分支上的一批改动。 */
function gitRepoWithDiff(featureFiles = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gates-'));
  const g = (...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  g('init', '-q');
  g('symbolic-ref', 'HEAD', 'refs/heads/develop'); // 固定基线分支名，避开 init 默认分支差异
  g('config', 'user.name', 'test');
  g('config', 'user.email', 'test@example.invalid');
  const write = (rel, text) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  };
  write('README.md', 'base\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'feat');
  for (const [rel, text] of Object.entries(featureFiles)) write(rel, text);
  g('add', '-A');
  g('commit', '-q', '-m', 'feature');
  return dir;
}

// ---------------------------------------------------------------------------
// glob 语义
// ---------------------------------------------------------------------------

test('globToRegExp：* 单段内 / ** 跨段 / ? 单字符 / 字面点转义', () => {
  assert.ok(globToRegExp('src/*.ts').test('src/a.ts'));
  assert.ok(!globToRegExp('src/*.ts').test('src/a/b.ts'), '* 不跨段');
  assert.ok(globToRegExp('src/**').test('src/a/b/c.ts'));
  assert.ok(globToRegExp('src/?.ts').test('src/a.ts'));
  assert.ok(!globToRegExp('src/?.ts').test('src/ab.ts'), '? 只吃一个字符');
  // 字面点必须转义（否则 a.ts 会匹配 aXts）
  assert.ok(!globToRegExp('a.ts').test('aXts'));
  assert.ok(globToRegExp('a.ts').test('a.ts'));
});

test('globToRegExp：**/ 匹配零或多层目录（2026-12-07 修正：此前不匹配根级文件）', () => {
  const re = globToRegExp('**/*.py');
  assert.ok(re.test('x.py'), '根级必须命中');
  assert.ok(re.test('a/x.py'));
  assert.ok(re.test('a/b/c/x.py'));
  assert.ok(!re.test('a/x.ts'));
});

test('globToRegExp：Windows 反斜杠模式归一为正斜杠（2026-12-07 修正：此前永不命中）', () => {
  assert.ok(globToRegExp('src\\**').test('src/a/b.ts'));
  assert.ok(globToRegExp('app\\**\\*.cpp').test('app/src/udp_group.cpp'));
});

test('globToRegExp：空/异常模式不抛错', () => {
  assert.ok(!globToRegExp('').test('anything'));
  assert.ok(!globToRegExp(undefined).test('anything'));
});

// ---------------------------------------------------------------------------
// 未配置 = 跳过（不读脚本锚定配置）
// ---------------------------------------------------------------------------

test('命令类门禁：未配置（null/空）一律 skipped，不读脚本锚定配置', async () => {
  for (const gate of [gateTscBuild, gateLint, gateTypecheck, gateUiCheck]) {
    const r = await gate(process.cwd(), null);
    assert.equal(r.ok, true);
    assert.equal(r.skipped, true);
  }
});

test('DEFAULT_GATE_TIMEOUT_MS 与 workflow.json gateTimeoutMinutes 缺省值一致（20 分钟）', () => {
  assert.equal(DEFAULT_GATE_TIMEOUT_MS, 20 * 60_000);
});

test('gateNativeScan：非 npm 系 packageManager 直接跳过', () => {
  const repo = gitRepoWithDiff({ 'a.txt': 'x' });
  const r = gateNativeScan(repo, 'develop', null);
  assert.equal(r.skipped, true);
  assert.equal(r.checked, false);
});

test('gatePortScan：端口清单为空 = 跳过', () => {
  const repo = gitRepoWithDiff({ 'src/a.ts': 'x' });
  const r = gatePortScan(repo, 'develop', [], { codeRoots: ['src/'] });
  assert.equal(r.skipped, true);
});

// ---------------------------------------------------------------------------
// 基于真实 diff 的门禁
// ---------------------------------------------------------------------------

test('changedFiles：返回 develop...HEAD 的改动面，NOTES.md 豁免', () => {
  const repo = gitRepoWithDiff({ 'src/a.ts': 'x', 'docs/b.md': 'y', 'NOTES.md': 'z' });
  const changed = changedFiles(repo, 'develop').sort();
  assert.deepEqual(changed, ['docs/b.md', 'src/a.ts']);
});

test('gatePortScan：代码根新增行让服务监听受保护端口 → GateError（红线，不可调试）', () => {
  const repo = gitRepoWithDiff({
    'src/server.ts': "server.listen('8080');\n",
    'docs/ports.md': '服务监听 8080 端口的历史说明\n', // 文档提及不算红线
  });
  assert.throws(
    () => gatePortScan(repo, 'develop', ['8080'], { codeRoots: ['src/'], docRoots: ['docs/'] }),
    (e) => e instanceof GateError && e.gate === 'port_scan',
  );
});

test('gatePortScan：测试根/文档根的新增行不触发红线', () => {
  const repo = gitRepoWithDiff({
    'test/port.test.ts': "expect(server.listen('8080')).toBeDefined();\n",
    'docs/ports.md': '服务监听 8080\n',
  });
  const r = gatePortScan(repo, 'develop', ['8080'], { codeRoots: ['src/'], testRoots: ['test/'], docRoots: ['docs/'] });
  assert.equal(r.ok, true);
});

test('gateScopePurity：缺省只警告；opts.block=true 时越界抛 GateError', () => {
  const repo = gitRepoWithDiff({ 'src/a.ts': 'x', 'other/b.ts': 'y' });
  const warn = gateScopePurity(repo, ['src/**'], 'develop');
  assert.equal(warn.ok, true);
  assert.deepEqual(warn.outside, ['other/b.ts']);

  assert.throws(
    () => gateScopePurity(repo, ['src/**'], 'develop', { block: true }),
    (e) => e instanceof GateError && e.gate === 'scope_purity',
  );
  // 全部在声明范围内 → block 模式也不抛
  const clean = gateScopePurity(repo, ['src/**', 'other/**'], 'develop', { block: true });
  assert.deepEqual(clean.outside, []);
});

test('gateScopePurity：files_hint 用 **/ 前缀时根级改动不再被误判越界', () => {
  const repo = gitRepoWithDiff({ 'root.py': 'x' });
  assert.deepEqual(gateScopePurity(repo, ['**/*.py'], 'develop').outside, []);
});

test('gateCliEntry：返回被触及的 corePaths 条目（文件条目与目录条目都按路径段前缀），未触及返回空', () => {
  const repo = gitRepoWithDiff({ 'src/core.ts': 'x' });
  assert.deepEqual(gateCliEntry(repo, 'develop', ['src/core.ts', 'src/other.ts']), ['src/core.ts']);
  assert.deepEqual(gateCliEntry(repo, 'develop', []), []);
  // 目录条目罩住其下文件（与 classifyChange / hitsCoreOrRelease 同口径；此前精确相等，目录条目永不命中）
  assert.deepEqual(gateCliEntry(repo, 'develop', ['src/', 'docs/']), ['src/']);
});

// ---------------------------------------------------------------------------
// 超时树杀
// ---------------------------------------------------------------------------

test('runArgvTreeSafe：超时按进程树终止并 resolve（不残留孙进程）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gates-to-'));
  const r = await Promise.race([
    runArgvTreeSafe([process.execPath, '-e', 'setTimeout(() => {}, 10000)'], { cwd: dir, timeoutMs: 300 }),
    new Promise((res) => setTimeout(() => res({ __hung: true }), 10_000)),
  ]);
  assert.ok(!r.__hung, '超时后必须自行 resolve（killTree 生效），否则孙进程会锁住 worktree');
  assert.equal(r.timedOut, true);
  assert.equal(r.status, null);
});
