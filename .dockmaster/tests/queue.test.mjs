// queue.mjs 单测：YAML 子集解析、任务卡校验、验收质量 L0、文件系统状态机、调度定序。
// 2026-12-07 架构审查补齐——状态机是编排闭环的地基（fs.rename 原子迁移 + 白名单跳变），
// 此前零单测；验收锚点正则与项目布局联动后同样需要回归网。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  STATES,
  DEFAULT_BUDGET,
  parseYamlSubset,
  parseCard,
  splitAcceptanceItems,
  validateCard,
  checkAcceptanceQuality,
  ensureQueue,
  cardPath,
  findCard,
  moveCard,
  listCards,
  pickNextCard,
} from '../scripts/orchestrator/queue.mjs';

function tmpQueue() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-'));
  ensureQueue(dir);
  return dir;
}

const CARD = (id, extra = '') => `---
id: ${id}
type: bugfix
priority: normal
files_hint: [src/**]
workflows: [feature-branch]
${extra}---
# 目标
修掉 ${id}。

# 验收标准
- pytest tests/test_x.py 全绿
`;

// ---------------------------------------------------------------------------
// YAML 子集
// ---------------------------------------------------------------------------

test('parseYamlSubset：标量 / 一层嵌套 / 块数组 / 内联数组 / 行尾注释', () => {
  const out = parseYamlSubset([
    'id: fix-a',
    'count: 12',
    'ratio: 1.5',
    'flag: true',
    'none: null',
    'quoted: "带 空格"',
    'budget:            # 嵌套一层',
    '  max_turns: 30',
    '  max_tokens: 1000',
    'files_hint:',
    '  - src/**',
    '  - docs/**',
    'workflows: [feature-branch, code-review]',
    'tail: value   # 行尾注释',
  ].join('\n'));
  assert.equal(out.id, 'fix-a');
  assert.equal(out.count, 12);
  assert.equal(out.ratio, 1.5);
  assert.equal(out.flag, true);
  assert.equal(out.none, null);
  assert.equal(out.quoted, '带 空格');
  assert.deepEqual(out.budget, { max_turns: 30, max_tokens: 1000 });
  assert.deepEqual(out.files_hint, ['src/**', 'docs/**']);
  assert.deepEqual(out.workflows, ['feature-branch', 'code-review']);
  assert.equal(out.tail, 'value');
});

test('parseYamlSubset：无法解析的行抛可操作报错（带行号），绝不静默吞错', () => {
  assert.throws(() => parseYamlSubset('id: a\n这不是键值行'), /第 2 行无法解析/);
  assert.throws(() => parseYamlSubset('  orphan: x'), /第 1 行缩进无归属/);
});

// ---------------------------------------------------------------------------
// 任务卡解析与校验
// ---------------------------------------------------------------------------

test('parseCard：frontmatter + 五段正文；未识别段落并入 background', () => {
  const { meta, body } = parseCard(`---
id: fix-a
type: bugfix
---
# 目标
修掉它。

# 验收标准
- pytest 全绿

# 红线
不改协议。

# 航次计划
先读代码。

# 背景补充
一些上下文。
`);
  assert.equal(meta.id, 'fix-a');
  assert.equal(body.goal, '修掉它。');
  assert.equal(body.acceptance, '- pytest 全绿');
  assert.equal(body.redlines, '不改协议。');
  assert.equal(body.plan, '先读代码。');
  assert.match(body.background, /背景补充/);
});

test('parseCard：缺 frontmatter 抛错', () => {
  assert.throws(() => parseCard('# 目标\nx'), /缺少 frontmatter/);
});

test('validateCard：缺省回落（gate=L3、priority=normal、budget 全字段）', () => {
  const meta = validateCard({ id: 'fix-a', type: 'bugfix', files_hint: ['src/**'], workflows: ['feature-branch'] });
  assert.equal(meta.gate, 'L3');
  assert.equal(meta.priority, 'normal');
  assert.equal(meta.fastlane, false);
  assert.equal(meta.scratch_only, false);
  assert.deepEqual(meta.budget, DEFAULT_BUDGET);
});

test('validateCard：非法值逐项拦截（id / type / priority / gate=L2 / files_hint / workflows / budget）', () => {
  const base = { id: 'fix-a', type: 'bugfix', files_hint: ['src/**'], workflows: ['feature-branch'] };
  assert.throws(() => validateCard({ ...base, id: 'Fix_A' }), /id "Fix_A" 不合法/);
  assert.throws(() => validateCard({ ...base, type: 'chore' }), /type "chore" 不合法/);
  assert.throws(() => validateCard({ ...base, priority: 'urgent' }), /priority "urgent" 不合法/);
  // L2 是核心路径（永人工），不允许声明
  assert.throws(() => validateCard({ ...base, gate: 'L2' }), /gate "L2" 不合法/);
  assert.throws(() => validateCard({ ...base, files_hint: [] }), /files_hint 必须是非空数组/);
  assert.throws(() => validateCard({ ...base, workflows: [] }), /workflows 必须是非空数组/);
  // 熔断不可关闭：预算必须正整数
  assert.throws(() => validateCard({ ...base, budget: { max_turns: 0 } }), /budget.max_turns 必须是正整数/);
});

test('validateCard：files_hint 清洗反引号包装（planner 产出曾把 glob 包进反引号）', () => {
  const meta = validateCard({
    id: 'fix-a', type: 'bugfix', workflows: ['feature-branch'],
    files_hint: ['`src/presets/**`', '"docs/**"', '  '],
  });
  assert.deepEqual(meta.files_hint, ['src/presets/**', 'docs/**']);
  assert.throws(
    () => validateCard({ id: 'x', type: 'bugfix', workflows: ['w'], files_hint: ['`', '""'] }),
    /清洗后为空/,
  );
});

test('validateCard：fastlane / scratch_only 非法值按 false 处理并告警（豁免面写错回严管）', () => {
  const meta = validateCard({
    id: 'fix-a', type: 'bugfix', files_hint: ['src/**'], workflows: ['w'],
    fastlane: 'yes', scratch_only: 1,
  });
  assert.equal(meta.fastlane, false);
  assert.equal(meta.scratch_only, false);
});

// ---------------------------------------------------------------------------
// 验收标准
// ---------------------------------------------------------------------------

test('splitAcceptanceItems：列表项 / 有序项 / 缩进续行并入上一条 / 无列表退化非空行', () => {
  assert.deepEqual(splitAcceptanceItems('- a\n- b'), ['a', 'b']);
  assert.deepEqual(splitAcceptanceItems('1. a\n2) b'), ['a', 'b']);
  // 缩进续行并入上一条目（此前被静默丢弃，长断言拆行会三方一起漏算）
  assert.deepEqual(splitAcceptanceItems('- 第一条\n  续行内容\n- 第二条'), ['第一条 续行内容', '第二条']);
  assert.deepEqual(splitAcceptanceItems('裸行一\n裸行二'), ['裸行一', '裸行二']);
  assert.deepEqual(splitAcceptanceItems(''), []);
});

test('checkAcceptanceQuality：scanner 豁免 / 空验收拦 / 有锚点放行 / 无锚点拦', () => {
  assert.equal(checkAcceptanceQuality({ acceptance: '' }, { created_by: 'scanner' }).ok, true);
  assert.equal(checkAcceptanceQuality({ acceptance: '' }, {}).ok, false);
  assert.equal(checkAcceptanceQuality({ acceptance: '- pytest tests/test_x.py 全绿' }, {}).ok, true);
  assert.equal(checkAcceptanceQuality({ acceptance: '- GET /health 应返回 200' }, {}).ok, true);
  const bad = checkAcceptanceQuality({ acceptance: '- 测试全绿' }, {});
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /没有任何一条含可机器检查的锚点/);
  assert.ok(bad.hint);
});

test('checkAcceptanceQuality：路径锚点扩展名随 layout.codeExts 联动', () => {
  // C++ 布局：tests/ 下的 .cpp 路径锚应被认（默认 node-ts 形态只认 js/ts 系 + py/go 历史锚）
  const layout = { codeExts: ['.cpp', '.h', '.pro'] };
  assert.equal(checkAcceptanceQuality({ acceptance: '- tests/udp_group.cpp 编译通过' }, {}, layout).ok, true);
});

test('checkAcceptanceQuality：项目根下的代码路径即锚点（2026-12-07 修正：本仓 C++/Qt 写不出路径锚）', () => {
  // 此前路径锚硬要求含 test|tests|spec|src|scripts 段——app/udp_group.cpp 永不命中
  const layout = { codeRoots: ['app/', 'tools/'], codeExts: ['.cpp', '.h', '.pro', '.py'] };
  assert.equal(checkAcceptanceQuality({ acceptance: '- app/udp_group.cpp 的序号累加改为按包内消息条数' }, {}, layout).ok, true);
  assert.equal(checkAcceptanceQuality({ acceptance: '- tools/server/mock.h 的 static_assert 长度守卫保持' }, {}, layout).ok, true);
  // 扩展名不在 codeExts 内的路径（如 makefile.win32）不算代码路径锚——它由命令锚/行为断言词兜
  assert.equal(checkAcceptanceQuality({ acceptance: '- tools/server/Makefile 的 BASE_DIR 同步' }, {}, layout).ok, false);
  // 未配置 codeRoots 时不启用该锚（缺省行为不变）
  assert.equal(checkAcceptanceQuality({ acceptance: '- app/udp_group.cpp 的序号累加改为按包内消息条数' }, {}, { codeExts: ['.cpp'] }).ok, false);
});

test('checkAcceptanceQuality：命令锚补齐 C/C++/Python/Windows 工具链（2026-12-07）', () => {
  for (const item of [
    '- nmake release 通过',
    '- qmake 重新生成 Makefile',
    '- python parse_records.py <文件> 产出 JSON',
    '- ctest --test-dir build 全绿',
    '- cmake --build build 成功',
  ]) {
    assert.equal(checkAcceptanceQuality({ acceptance: item }, {}).ok, true, item);
  }
});

// ---------------------------------------------------------------------------
// 状态机
// ---------------------------------------------------------------------------

test('ensureQueue / cardPath / findCard / listCards', () => {
  const root = tmpQueue();
  for (const s of STATES) assert.ok(fs.existsSync(path.join(root, s)), s);
  fs.writeFileSync(cardPath(root, 'pending', 'fix-a'), CARD('fix-a'));
  assert.deepEqual(findCard(root, 'fix-a'), { state: 'pending', path: cardPath(root, 'pending', 'fix-a') });
  assert.equal(findCard(root, 'nope'), null);
  assert.deepEqual(listCards(root, 'pending'), ['fix-a']);
  assert.deepEqual(listCards(root, 'merged'), []);
});

test('moveCard：白名单内迁移落盘；非法跳变与终态再迁移抛错', () => {
  const root = tmpQueue();
  fs.writeFileSync(cardPath(root, 'pending', 'fix-a'), CARD('fix-a'));
  moveCard(root, 'fix-a', 'pending', 'running');
  assert.ok(fs.existsSync(cardPath(root, 'running', 'fix-a')));
  assert.ok(!fs.existsSync(cardPath(root, 'pending', 'fix-a')));
  // pending 不能直接跳 reviewing
  fs.writeFileSync(cardPath(root, 'pending', 'fix-b'), CARD('fix-b'));
  assert.throws(() => moveCard(root, 'fix-b', 'pending', 'reviewing'), /非法状态迁移 pending → reviewing/);
  // 未知目标状态
  assert.throws(() => moveCard(root, 'fix-b', 'pending', 'archived'), /未知的目标队列状态/);
  // 终态不可再迁移
  fs.writeFileSync(cardPath(root, 'merged', 'fix-c'), CARD('fix-c'));
  assert.throws(() => moveCard(root, 'fix-c', 'merged', 'running'), /非法状态迁移 merged → running/);
  // 源卡不存在
  assert.throws(() => moveCard(root, 'ghost', 'pending', 'running'), /任务卡不存在/);
});

test('pickNextCard：priority 优先、skipIds 排除、损坏卡跳过不阻塞队列', () => {
  const root = tmpQueue();
  fs.writeFileSync(cardPath(root, 'pending', 'a-low'), CARD('a-low', 'priority: low\n'));
  fs.writeFileSync(cardPath(root, 'pending', 'b-high'), CARD('b-high', 'priority: high\n'));
  fs.writeFileSync(cardPath(root, 'pending', 'c-normal'), CARD('c-normal', 'priority: normal\n'));
  fs.writeFileSync(cardPath(root, 'pending', 'd-broken'), '这不是任务卡');

  assert.equal(pickNextCard(root).id, 'b-high');
  assert.equal(pickNextCard(root, { skipIds: new Set(['b-high']) }).id, 'c-normal');
  // 损坏卡留在原地等人工修，不阻塞调度
  assert.ok(fs.existsSync(cardPath(root, 'pending', 'd-broken')));
  // 全部跳过 → null
  assert.equal(pickNextCard(root, { skipIds: new Set(['a-low', 'b-high', 'c-normal']) }), null);
});
