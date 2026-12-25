// claude-default-model.mjs 单测（2026-12-07 船东方案）：settings.json 读取、坏文件降级、优先级。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readClaudeSettingsModel, resolveClaudeDefaultModel } from '../scripts/orchestrator/claude-default-model.mjs';

function tempSettings(json) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cdm-')), 'settings.json');
  if (json !== undefined) fs.writeFileSync(f, typeof json === 'string' ? json : JSON.stringify(json));
  return f;
}

test('readClaudeSettingsModel：有 model 键 → base 名', () => {
  const f = tempSettings({ model: 'hs-deepseek-flash-latest', env: { ANTHROPIC_MODEL: 'hs-deepseek-flash-latest[1m]' } });
  const r = readClaudeSettingsModel(f);
  assert.deepEqual(r, { model: 'hs-deepseek-flash-latest', source: 'settings' });
});

test('readClaudeSettingsModel：无键/空串/坏 JSON/缺文件 → null（静默降级）', () => {
  assert.equal(readClaudeSettingsModel(tempSettings({ env: {} })), null);
  assert.equal(readClaudeSettingsModel(tempSettings({ model: '  ' })), null);
  assert.equal(readClaudeSettingsModel(tempSettings('not json')), null);
  assert.equal(readClaudeSettingsModel(path.join(os.tmpdir(), 'no-such-settings.json')), null);
});

test('resolveClaudeDefaultModel：settings 优先于网关（无网关配置也能出值）', async () => {
  const f = tempSettings({ model: 'from-settings' });
  const r = await resolveClaudeDefaultModel({ cfg: {}, settingsPath: f });
  assert.deepEqual(r, { model: 'from-settings', source: 'settings' });
});

test('resolveClaudeDefaultModel：settings 缺失 + 无网关 → null（不传 --model，行为不变）', async () => {
  const r = await resolveClaudeDefaultModel({ cfg: {}, settingsPath: path.join(os.tmpdir(), 'no-such.json') });
  assert.deepEqual(r, { model: null, source: null });
});
