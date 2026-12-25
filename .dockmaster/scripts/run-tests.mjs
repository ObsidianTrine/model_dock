#!/usr/bin/env node
// run-tests.mjs — 引擎自测入口（零依赖）：node .dockmaster/scripts/run-tests.mjs
// 收集 .dockmaster/tests/*.test.mjs 交给 node:test；不依赖 vitest/jest 等第三方框架。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const testsDir = path.join(HERE, '..', 'tests');
let files;
try {
  files = fs.readdirSync(testsDir).filter((n) => n.endsWith('.test.mjs')).map((n) => path.join(testsDir, n)).sort();
} catch {
  console.error(`✗ 未找到测试目录 ${testsDir}`);
  process.exit(1);
}
if (!files.length) {
  console.error(`✗ ${testsDir} 下没有 *.test.mjs`);
  process.exit(1);
}
// --coverage 把 Node 原生覆盖率开关透传给测试子进程（CI 用；不设阈值，只出报告）。
const coverage = process.argv.includes('--coverage');
const nodeArgs = [...(coverage ? ['--experimental-test-coverage'] : []), '--test', ...files];
const r = spawnSync(process.execPath, nodeArgs, { stdio: 'inherit' });
process.exit(r.status ?? 1);
