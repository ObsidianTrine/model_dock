// eventfilter 单测：语义过滤判决解析（多个数组/解释文字/字符串内括号）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSemanticVerdict } from '../scripts/orchestrator/eventfilter.mjs';

test('parseSemanticVerdict：裸 JSON 数组', () => {
  assert.deepEqual(parseSemanticVerdict('[{"id":"a","action":"card"}]'), [{ id: 'a', action: 'card' }]);
});

test('parseSemanticVerdict：fenced block 包裹', () => {
  const t = '```json\n[{"id":"a","action":"drop","reason":"噪音"}]\n```';
  assert.deepEqual(parseSemanticVerdict(t), [{ id: 'a', action: 'drop', reason: '噪音' }]);
});

test('parseSemanticVerdict：两个数组夹解释文字，取第一个合法数组（实测失败形态）', () => {
  const t = '[{"id":"a","action":"card","reason":"真实改进"}]\n\nWait — I must output only the JSON array.\n\n[{"id":"a","action":"card","reason":"真实改进"}]';
  assert.deepEqual(parseSemanticVerdict(t), [{ id: 'a', action: 'card', reason: '真实改进' }]);
});

test('parseSemanticVerdict：字符串内含括号不影响配对', () => {
  const t = '说明 [x] 之后： [{"id":"a","action":"card","reason":"含 ] 和 [ 的文本"}] 结束';
  assert.deepEqual(parseSemanticVerdict(t), [{ id: 'a', action: 'card', reason: '含 ] 和 [ 的文本' }]);
});

test('parseSemanticVerdict：非 JSON 返回 null', () => {
  assert.equal(parseSemanticVerdict('我觉得都值得做。'), null);
  assert.equal(parseSemanticVerdict(''), null);
});
