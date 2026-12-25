// workflow.schema.json ↔ KNOWN_TOP_LEVEL_KEYS 同步守卫 + 本仓 workflow.json 键集校验。
// 2026-12-07 架构审查：schema 此前只声明约 40% 的实际键（缺 scheduling/worker/review/tiers/
// budgetProfiles/… 共 33 个），根 additionalProperties: true，且**没有任何机器校验**——
// 真正把关的是 workflow-config.mjs 里手写的 KNOWN_TOP_LEVEL_KEYS。两份清单各写各的，
// 必然漂移：schema 漏的键在编辑器里没提示，KNOWN 漏的键静默关闭功能。
// 这里用一条测试把两份清单锁成同一集合（零依赖，纯集合运算）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KNOWN_TOP_LEVEL_KEYS } from '../scripts/workflow-config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AGENTS = path.resolve(HERE, '..');
const schema = JSON.parse(fs.readFileSync(path.join(AGENTS, 'workflow.schema.json'), 'utf8').replace(/^\uFEFF/, ''));
const schemaKeys = new Set(Object.keys(schema.properties ?? {}));

test('schema.properties 与 KNOWN_TOP_LEVEL_KEYS 是同一集合（双清单防漂移）', () => {
  const known = new Set(KNOWN_TOP_LEVEL_KEYS);
  const onlyInKnown = [...known].filter((k) => !schemaKeys.has(k)).sort();
  const onlyInSchema = [...schemaKeys].filter((k) => !known.has(k)).sort();
  assert.deepEqual(onlyInKnown, [], `只在 KNOWN_TOP_LEVEL_KEYS、schema 漏声明：${onlyInKnown.join(', ')}`);
  assert.deepEqual(onlyInSchema, [], `只在 schema、KNOWN_TOP_LEVEL_KEYS 漏登记：${onlyInSchema.join(', ')}`);
});

test('schema 根 additionalProperties=false（拼写错误在编辑器与校验器里即报错）', () => {
  assert.equal(schema.additionalProperties, false);
});

test('本仓 workflow.json 的顶层键全部在 schema 与 KNOWN 清单内', () => {
  const wfPath = path.join(AGENTS, 'workflow.json');
  if (!fs.existsSync(wfPath)) return; // 引擎被单独拷走时跳过
  const wf = JSON.parse(fs.readFileSync(wfPath, 'utf8').replace(/^\uFEFF/, ''));
  const unknown = Object.keys(wf).filter((k) => !schemaKeys.has(k)).sort();
  assert.deepEqual(unknown, [], `workflow.json 含未声明的顶层键：${unknown.join(', ')}`);
});
