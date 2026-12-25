// push-gate.mjs 的命令解析单测（2026-12-19 审查补齐：hooks/ 此前在测试运行期间从未被加载）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { parsePushSegment } from '../hooks/push-gate.mjs';

test('parsePushSegment：git -c / --config-env 临时配置一律 defer——裸 push 的目标判定另起 git config，看不到它', () => {
  // 审查实测：特性分支上 `git -c push.default=matching push` 会把 develop 一并推到远端，
  // 而闸门按「只推当前分支」判 pass-unprotected 放行。
  assert.match(parsePushSegment('git -c push.default=matching push', {}).deferReason, /临时配置/);
  assert.match(parsePushSegment('git -c remote.origin.mirror=true push', {}).deferReason, /临时配置/);
  assert.match(parsePushSegment('git --config-env=PUSH_DEFAULT=x push', {}).deferReason, /临时配置/);
  assert.match(parsePushSegment('git --config-env PUSH_DEFAULT push', {}).deferReason, /临时配置/);
});

test('parsePushSegment：普通 push 不受影响，非 push 不归本函数', () => {
  const plain = parsePushSegment('git push origin feature/x', {});
  assert.equal(plain.deferReason, null);
  assert.deepEqual(plain.args, ['origin', 'feature/x']);
  assert.equal(parsePushSegment('git -c push.default=matching status', {}), null);
  assert.equal(parsePushSegment('git commit -m x', {}), null);
});
