// budget.mjs 单测：可计费口径、双会话累计、低油量软告警、网关实测账与跨午夜重锚。
// 2026-12-07 架构审查补齐——熔断是「不可关闭红线」，其判定口径（缓存读剔除、双会话不互相
// 覆盖、实测账只抬高基线）此前零单测，回归即意味着烧钱失控。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Budget, billableTokens } from '../scripts/orchestrator/budget.mjs';

/** 构造 Budget（wall 取大值，避免测试期间触发 wall 熔断/软告警）。 */
function mkBudget(maxTokens = 1_000_000, maxWallMinutes = 60, emit = () => {}) {
  return new Budget({ meta: { budget: { max_tokens: maxTokens, max_wall_minutes: maxWallMinutes } } }, emit);
}

test('billableTokens：(tokens_in − 缓存读) + tokens_out；缓存读缺失/非法按 0 退化为旧口径', () => {
  assert.equal(billableTokens(1000, 100, 900), 200);
  assert.equal(billableTokens(1000, 100), 1100);
  assert.equal(billableTokens(1000, 100, -5), 1100);
  assert.equal(billableTokens(1000, 100, NaN), 1100);
  // 缓存读大于输入（异常上报）不产生负数
  assert.equal(billableTokens(100, 50, 500), 50);
});

test('account：熔断用可计费口径，旧口径 tokens 保留缓存读', () => {
  const b = mkBudget(1000);
  b.account(1000, 100, 900);
  assert.equal(b.tokens, 1100); // 旧口径：缓存读计入
  assert.equal(b.billable, 200); // 熔断口径：剔除缓存读
  assert.equal(b.cacheRead, 900);
  assert.equal(b.tripped, false);
  b.account(1000, 100, 0);
  assert.equal(b.billable, 1100);
  assert.equal(b.tripped, true);
  assert.equal(b.tripReason.reason, 'max_tokens');
});

test('beginSession：多会话用量累加（历史 bug：300k+100k 两会话只记 300k）', () => {
  const b = mkBudget(10_000_000);
  b.account(300_000, 0);
  b.beginSession();
  assert.equal(b.committed, 300_000);
  assert.equal(b.billable, 300_000);
  b.account(100_000, 0);
  assert.equal(b.billable, 400_000);
  assert.equal(b.tokens, 400_000);
});

test('checkLowFuel：过 80% 触发一次（整数交叉相乘，规避 0.8 浮点误差）', () => {
  const events = [];
  const b = mkBudget(1000, 60, (e) => events.push(e));
  b.account(799, 0);
  assert.equal(b.lowFuel.tokens, false, '79.9% 不应触发');
  b.account(800, 0);
  assert.equal(b.lowFuel.tokens, true, '恰好 80% 必须触发');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'tokens');
  assert.equal(events[0].pct, 80);
  b.account(900, 0);
  assert.equal(events.length, 1, '只触发一次，不重复告警');
});

test('trip 幂等：只记第一次原因，并清理定时器', () => {
  const b = mkBudget(100);
  b.account(200, 0);
  assert.equal(b.tripped, true);
  const first = b.tripReason;
  b.trip('max_wall_minutes', '第二次');
  assert.equal(b.tripReason, first, 'tripReason 不被覆盖');
});

test('accountMeasured：首次采样固化基线，增量入账，非法值拒绝', () => {
  const b = mkBudget(1_000_000);
  assert.equal(b.accountMeasured(5000), true);
  assert.equal(b.measuredBaseline, 5000);
  assert.equal(b.measuredBillable, 0, '基线本身不算消耗');
  b.accountMeasured(5500);
  assert.equal(b.measuredBillable, 500);
  assert.equal(b.accountMeasured(-1), false);
  assert.equal(b.accountMeasured(NaN), false);
  assert.equal(b.measuredBillable, 500, '非法值不入账');
});

test('accountMeasured：跨午夜重锚——旧日消耗定格、carryover 接力，总账连续', () => {
  const b = mkBudget(1_000_000);
  b.accountMeasured(5000); // 基线
  b.accountMeasured(5500); // 当日 +500
  assert.equal(b.measuredBillable, 500);
  b.accountMeasured(100); // 采样跌破基线 = 新的一天（或网关重启）
  assert.equal(b.measuredBaseline, 100);
  assert.equal(b.measuredCarryover, 500);
  assert.equal(b.measuredBillable, 500, '旧日消耗定格，不清零');
  b.accountMeasured(300); // 新日 +200
  assert.equal(b.measuredBillable, 700, '总账跨日连续');
});

test('accountMeasured：实测账只抬高熔断基线，绝不回写自报账', () => {
  const b = mkBudget(1000);
  b.account(100, 0); // 自报 100
  b.accountMeasured(5000); // 基线
  b.accountMeasured(6001); // 实测增量 1001 > 1000 → 熔断
  assert.equal(b.tripped, true);
  assert.equal(b.tripReason.reason, 'max_tokens');
  assert.equal(b.billable, 100, '自报账不被实测覆盖');
  assert.equal(b.committed, 0);
});

test('实测账与自报账取 max：实测更小不放松熔断', () => {
  const b = mkBudget(1000);
  b.account(1200, 0); // 自报已超限 → 熔断
  assert.equal(b.tripped, true);
  b.accountMeasured(10); // 实测很小
  assert.equal(b.tripped, true, '熔断不因实测更小而恢复');
});
