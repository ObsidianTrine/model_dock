// 入口层（intent/planner 契约）单测：澄清块解析、罗盘对齐段、意图文本上限。
// 2026-12-08 入口层优化配套回归网（intent 澄清环 / goals 对照 / 长意图）。
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { buildPlannerPrompt, parseClarifyBlock, parseAnswerBlock, sanitizeIntent } from '../scripts/orchestrator/prompt.mjs';
import { parseCard, renderCardDigest } from '../scripts/orchestrator/queue.mjs';

const emptyRepo = () => fs.mkdtempSync(path.join(os.tmpdir(), 'intent-entry-'));

test('parseClarifyBlock：解析 ≤3 问并剥序号；无块返回 []', () => {
  const text = [
    '```agents-clarify',
    '1. 目标平台是 A 还是 B？',
    '- 需要保留旧接口吗？',
    '3. 验收口径以谁为准？',
    '4. 第四问应被截断',
    '```',
  ].join('\n');
  assert.deepEqual(parseClarifyBlock(text), ['目标平台是 A 还是 B？', '需要保留旧接口吗？', '验收口径以谁为准？']);
  assert.deepEqual(parseClarifyBlock('没有澄清块'), []);
});

test('parseCard：罗盘对齐段落入 body.goalsAlign，不再混进 background', () => {
  const text = ['---', 'id: fix-a', 'type: bugfix', '---', '# 目标', '修掉它。', '', '# 验收标准', '- node --test 全绿', '', '# 罗盘对齐', '对齐目标 2。', '', '# 背景', '一些上下文。'].join('\n');
  const { body } = parseCard(text);
  assert.equal(body.goalsAlign, '对齐目标 2。');
  assert.doesNotMatch(body.background, /罗盘对齐/);
});

test('buildPlannerPrompt：goals 注入罗盘段与模板；answers 注入后禁止再澄清', () => {
  const repo = emptyRepo();
  const plain = buildPlannerPrompt('修个东西', repo);
  assert.doesNotMatch(plain, /# 罗盘对齐/);
  assert.match(plain, /agents-clarify/);
  assert.match(plain, /agents-answer/);
  const withGoals = buildPlannerPrompt('修个东西', repo, { goalsText: '目标一：稳定', answers: '用 A' });
  assert.match(withGoals, /## 项目罗盘/);
  assert.match(withGoals, /# 罗盘对齐/);
  assert.match(withGoals, /## 人工澄清回答/);
  assert.match(withGoals, /禁止再输出澄清块/);
});

test('sanitizeIntent：上限可放宽（--from-file 长文档路径）', () => {
  const long = '甲'.repeat(600);
  assert.equal(sanitizeIntent(long).length, 500);
  assert.equal(sanitizeIntent(long, 2000).length, 600);
});


test('parseAnswerBlock：解析问答块；无块返回空串', () => {
  const text = ['先解释一下。', '', '```agents-answer', '结论：可以这样构建。', '', '依据：AGENTS.md。', '```'].join('\n');
  assert.equal(parseAnswerBlock(text), '结论：可以这样构建。\n\n依据：AGENTS.md。');
  assert.equal(parseAnswerBlock('没有回答块'), '');
});

test('renderCardDigest：人看摘要（目标/范围/验收/原始需求），不输出 YAML', () => {
  const meta = { id: 'fix-x', type: 'bugfix', gate: 'L3', priority: 'normal', files_hint: ['src/a.mjs', 'src/b.mjs'] };
  const body = {
    goal: '修复 X。',
    acceptance: '- node --test 全绿\n- 输出包含 OK',
    redlines: '',
    goalsAlign: '对齐目标 1。',
    background: '# 背景\n原始需求：修 X。\n更多背景',
    plan: '',
  };
  const digest = renderCardDigest(meta, body);
  assert.match(digest, /fix-x/);
  assert.match(digest, /修复 X/);
  assert.match(digest, /src\/a\.mjs/);
  assert.match(digest, /node --test 全绿/);
  assert.match(digest, /对齐目标 1/);
  assert.match(digest, /原始需求：修 X/);
  assert.doesNotMatch(digest, /---/);
});
