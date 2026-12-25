#!/usr/bin/env node
// test-gate.mjs — 引擎健康门禁（workflow.json 的 testCmd 落点，通用：母仓与宿主骨架同款）。
//
// 串起引擎自测与各层自检：任一项非 0 即 RED。
// 未初始化 git 时跳过 init doctor（doctor 依赖 git 根定位），并在输出里明确告警；
// 初始化 git 后必须重跑本门禁。
// 项目自己的测试命令不要串在这里——worker 的验收走 workflow.json 的 testCmd；
// 想把「项目测试 + 引擎自检」一起跑，把项目测试命令加进下面的 checks 即可。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function hasGit() {
  const r = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: REPO, encoding: 'utf8' });
  return r.status === 0 && String(r.stdout).trim() === 'true';
}

const checks = [
  ['engine tests', '.dockmaster/scripts/run-tests.mjs', []],
  ['portability lint', '.dockmaster/scripts/portability-lint.mjs', []],
  ['skill doctor', '.dockmaster/scripts/skill-doctor.mjs', []],
  ['host drift', '.dockmaster/scripts/host-sync.mjs', ['--check']],
  ['metrics doctor', '.dockmaster/scripts/metrics.mjs', ['doctor']],
];
// 母仓专属：引擎版本 ↔ 根 package.json 镜像一致性。宿主项目没有这个镜像，
// 文件不存在即跳过（骨架复制本门禁后天然不带这一项）。
if (fs.existsSync(path.join(REPO, '.dockmaster', 'project', 'gate', 'version-sync.test.mjs'))) {
  checks.push(['version sync (母仓)', '.dockmaster/project/gate/version-sync.test.mjs', []]);
}

let red = false;
for (const [name, rel, args] of checks) {
  const script = path.join(REPO, rel);
  if (!fs.existsSync(script)) {
    console.error(`[gate] ${name}: MISSING ${rel}`);
    red = true;
    continue;
  }
  const r = spawnSync(process.execPath, [script, ...args], { cwd: REPO, stdio: 'inherit' });
  const ok = r.status === 0;
  console.log(`[gate] ${name}: ${ok ? 'PASS' : 'FAIL'}`);
  red ||= !ok;
}

if (hasGit()) {
  const doctor = path.join(REPO, '.dockmaster/scripts/init.mjs');
  const r = spawnSync(process.execPath, [doctor, 'doctor'], { cwd: REPO, stdio: 'inherit' });
  const ok = r.status === 0;
  console.log(`[gate] engine doctor: ${ok ? 'PASS' : 'FAIL'}`);
  red ||= !ok;
} else {
  console.warn('[gate] 未初始化 git，跳过 engine doctor；初始化 git 后必须重跑本门禁');
}

console.log(`[gate] RESULT: ${red ? 'RED' : 'GREEN'}`);
process.exit(red ? 1 : 0);
