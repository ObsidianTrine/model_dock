// orchestrator.mjs 顶层即执行 main()，无法进程内 import 做行为测试；这几条不变量只能以源码文本
// 断言钉住。来源：2026-12-19 审查的变异检验——删掉调用点的 readonly、去掉 await，全量用例仍全绿。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.resolve(HERE, '..', 'scripts', 'orchestrator.mjs'), 'utf8');

test('联网会话（web: true）一律显式带 readonly: true——不认 web 的后端（zcode / dsh）靠它才落只读档', () => {
  const spawns = [...SRC.matchAll(/backend\.spawn\(\{[\s\S]*?\}\)/g)].map((m) => m[0]);
  const web = spawns.filter((s) => /web:\s*true/.test(s));
  assert.ok(web.length >= 3, `应能找到联网会话的 spawn（找到 ${web.length} 处）`);
  for (const s of web) {
    assert.match(s, /readonly:\s*true/, `联网会话缺 readonly: true：\n${s}`);
  }
});

test('cmdRun 里装依赖被 await——同步形态会冻结任务锁的心跳，装依赖超 60 秒即被别的进程判陈接管', () => {
  const calls = SRC.split('\n').map((text, i) => [i + 1, text]).filter(([, text]) => /installWorkspaceDeps\(/.test(text) && !/^\s*(\/\/|import|function)\b/.test(text));
  assert.ok(calls.length >= 1, '应能找到装依赖的调用点');
  for (const [line, text] of calls) {
    assert.match(text, /await installWorkspaceDeps\(/, `L${line} 未 await：${text.trim()}`);
  }
});
