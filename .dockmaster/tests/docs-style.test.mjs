// docs-style.test.mjs — docs-style V2 验证侧：docs-lint.mjs 规则 + prompt 式样模板注入。
// 覆盖：lint 各 kind 的必备节/内容义务/警告级、auto-detect、CLI 退出码；
// research/spec prompt 的追加式注入（模板缺失 = 与历史逐字节一致，零回归面）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { detectKind, lintText as lint } from '../scripts/docs-lint.mjs';
import { buildResearchPrompt, buildSpecPrompt } from '../scripts/orchestrator/prompt.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function mkRepo(t, { template = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't8-docs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.dockmaster', 'templates', 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify({ version: 1, projectName: 'fixture' }));
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# 约定\n做事要稳。\n');
  if (template) {
    fs.writeFileSync(path.join(dir, '.dockmaster', 'templates', 'docs', template.name), template.body);
  }
  return dir;
}

// ---- detectKind ----

test('detectKind：文件名自动识别 + 未知回落 null', () => {
  assert.equal(detectKind('CHANGELOG.md'), 'changelog');
  assert.equal(detectKind('2026-12-17-memory-design-outline.md'), 'design-outline');
  assert.equal(detectKind('README.md'), 'readme');
  assert.equal(detectKind('survey-research-notes.md'), 'research');
  assert.equal(detectKind('random.md'), null);
});

// ---- changelog ----

const CHANGELOG_OK = [
  '# Changelog',
  '## 未发布',
  '### Added',
  '- **港务状态板**（跨会话 30 秒全局感；动机：批示经验不回流） commit 431ead5',
].join('\n');

test('changelog：无任何段（未发布/版本都没有）= E；未发布段在且条目带引用 = 通过', () => {
  const bad = lint('# Changelog\n只有一句话，没有任何段。', 'changelog');
  assert.ok(bad.some((v) => v.level === 'error' && v.id === 'section-unreleased'));

  const good = lint(CHANGELOG_OK, 'changelog');
  assert.equal(good.filter((v) => v.level === 'error').length, 0);
  assert.equal(good.filter((v) => v.id === 'commit-ref').length, 0);
});

test('changelog：发布态合法——只有版本段（## [X.Y.Z]）无未发布段不报错（2026-12-17 实测误报修复）', () => {
  const released = lint('# Changelog\n## [1.0.0] - 2026-12-17\n\n### 新增\n\n- **某能力**（说明） commit abc1234', 'changelog');
  assert.equal(released.filter((v) => v.level === 'error' && v.id === 'section-unreleased').length, 0);
});

test('changelog：条目全部无 commit 引用 = warn（不阻断）', () => {
  const text = '# Changelog\n## 未发布\n### Added\n- **某能力**（说明）';
  const vs = lint(text, 'changelog');
  assert.equal(vs.filter((v) => v.level === 'error').length, 0);
  assert.ok(vs.some((v) => v.level === 'warn' && v.id === 'commit-ref'));
});

test('changelog：条目疑似内部函数名 = internal-jargon warn（docs-writing 条目翻译纪律）', () => {
  const withJargon = lint('# Changelog\n## 未发布\n### Fixed\n- **修复同步问题**（refreshBakedModelClients 按文件去重） commit abc1234', 'changelog');
  assert.ok(withJargon.some((v) => v.level === 'warn' && v.id === 'internal-jargon'));

  const clean = lint('# Changelog\n## 未发布\n### Fixed\n- **切换服务后模型列表自动同步**，默认模型跟随设置 commit abc1234', 'changelog');
  assert.equal(clean.filter((v) => v.id === 'internal-jargon').length, 0);
});

test('changelog：中文分类段为默认口径（有分类不警告，条目无分类段 = categories warn）', () => {
  // 中文分类（默认）+ 有 commit 引用 → 干净
  const zh = lint('# Changelog\n## 未发布\n### 新增\n- **港务状态板**（跨会话 30 秒全局感） commit 431ead5', 'changelog');
  assert.equal(zh.filter((v) => v.id === 'categories').length, 0);

  // 有条目但无任何分类段（中英文都算）→ categories warn
  const noCategory = lint('# Changelog\n## 未发布\n- 散落的条目没有归组 commit 431ead5', 'changelog');
  assert.ok(noCategory.some((v) => v.level === 'warn' && v.id === 'categories'));

  // 英文分类（Added）同样被认——存量条目不强制一次性转换
  const en = lint('# Changelog\n## 未发布\n### Added\n- **某能力**（说明） commit abc1234', 'changelog');
  assert.equal(en.filter((v) => v.id === 'categories').length, 0);
});

// ---- design-outline（核心流程内容义务） ----

const OUTLINE_FLOW = [
  '# 概要设计',
  '## 摘要',
  '一段话结论。',
  '## 现状与差距',
  '| 差距 | 现状 | 后果 |',
  '## 方案',
  '总体架构说明。',
  '## 核心流程',
  '输入 → [模块A.处理] → [模块B.决策] → 输出',
  '## 风险与开放问题',
  '风险表。',
].join('\n');

test('design-outline：缺必备节 = E；核心流程空节 = E；有流程 = 通过', () => {
  const missing = lint('# 概要设计\n## 方案\nx\n', 'design-outline');
  assert.ok(missing.filter((v) => v.level === 'error').length >= 3); // 摘要/现状/核心流程/风险
  assert.ok(missing.some((v) => v.id === 'section-flow'));

  const emptyFlow = lint(OUTLINE_FLOW.replace('输入 → [模块A.处理] → [模块B.决策] → 输出', '（待补）'), 'design-outline');
  assert.ok(emptyFlow.some((v) => v.id === 'flow-body' && v.level === 'error'));

  const good = lint(OUTLINE_FLOW, 'design-outline');
  assert.equal(good.filter((v) => v.level === 'error').length, 0);
});

// ---- research / readme / design-detail ----

test('research：五段必备；引用行缺日期 = warn', () => {
  const missing = lint('# 调研\n## 结论\nx\n', 'research');
  assert.ok(missing.filter((v) => v.level === 'error').length >= 3);

  const withNaiveCites = [
    '# 调研',
    '## 结论',
    'x [1]',
    '## 选项对比',
    '无',
    '## 引用',
    '- https://example.com/a — 来源',
    '- 2026-12-17 https://example.com/b — 来源',
    '## 建议',
    'x',
    '## 罗盘对齐',
    'x',
  ].join('\n');
  const vs = lint(withNaiveCites, 'research');
  assert.equal(vs.filter((v) => v.level === 'error').length, 0);
  assert.ok(vs.some((v) => v.level === 'warn' && v.id === 'cite-date'));
});

test('readme 与 design-detail：必备节判定', () => {
  assert.ok(lint('# 项目\n## 快速上手\n```bash\nrun\n```', 'readme').filter((v) => v.level === 'error').length === 0);
  assert.ok(lint('# 项目\n## 其他\nx', 'readme').some((v) => v.id === 'section-quickstart'));

  const detail = lint('# 详细设计\n## 现状\nx（moveCard()）\n## 方案\ny\n## 验收标准\n1. WHEN x THEN y\n', 'design-detail');
  assert.equal(detail.filter((v) => v.level === 'error').length, 0);
  assert.ok(lint('# 详细设计\n## 方案\ny\n', 'design-detail').some((v) => v.id === 'section-status'));
});

// ---- prompt 追加式注入（缺失 = 与历史逐字节一致） ----

test('research prompt：模板存在才追加式样段，且为「plain + 分隔 + 模板」的精确增量', (t) => {
  const plainRepo = mkRepo(t);
  const withRepo = mkRepo(t, { template: { name: 'research-report.tmpl', body: '## 结论\n义务：带来源标注。\n' } });

  const plain = buildResearchPrompt('调研 X', plainRepo, { goalsText: '' });
  const injected = buildResearchPrompt('调研 X', withRepo, { goalsText: '' });
  assert.doesNotMatch(plain, /式样参考/);
  assert.match(injected, /式样参考（templates\/docs\/research-report\.tmpl）/);
  const section = injected.slice(injected.indexOf('\n# 式样参考'));
  assert.equal(section.startsWith('\n# 式样参考'), true);
  assert.ok(section.includes('义务：带来源标注'));
});

test('spec prompt：design-detail 模板存在才追加式样段', (t) => {
  const plainRepo = mkRepo(t);
  const tmplBody = '## 现状（必填）\n义务：符号定位。\n';
  const withRepo = mkRepo(t, { template: { name: 'design-detail.tmpl', body: tmplBody } });

  const plain = buildSpecPrompt('加个特性', plainRepo, '', '', false);
  const injected = buildSpecPrompt('加个特性', withRepo, '', '', false);
  assert.doesNotMatch(plain, /式样参考/);
  assert.match(injected, /式样参考（templates\/docs\/design-detail\.tmpl）/);
  assert.ok(injected.includes(tmplBody));
});

// ---- CLI 退出码 ----

test('docs-lint CLI：违规 exit 1、通过 exit 0、用法错误 exit 2', (t) => {
  const orch = path.join(HERE, '..', 'scripts', 'docs-lint.mjs');
  const good = path.join(os.tmpdir(), `t8-lint-ok-${Date.now()}.md`);
  const bad = path.join(os.tmpdir(), `t8-lint-bad-${Date.now()}.md`);
  t.after(() => { fs.rmSync(good, { force: true }); fs.rmSync(bad, { force: true }); });
  fs.writeFileSync(good, CHANGELOG_OK);
  fs.writeFileSync(bad, '# Changelog\n只有一句话，没有任何段。');

  assert.equal(execFileSync('node', [orch, good, '--kind', 'changelog'], { encoding: 'utf8' }).includes('✓'), true);
  const exitBad = (() => { try { execFileSync('node', [orch, bad, '--kind', 'changelog'], { encoding: 'utf8' }); return 0; } catch (e) { return e.status; } })();
  assert.equal(exitBad, 1);
  const exitUsage = (() => { try { execFileSync('node', [orch], { encoding: 'utf8' }); return 0; } catch (e) { return e.status; } })();
  assert.equal(exitUsage, 2);
});
