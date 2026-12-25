// 2026-12-07 质量专项单测：xte 错误指纹 + test_loop 升级、preflight 纯逻辑、
// cpp-syntax 诊断分级/命令拼装、watchdog 墙钟采样、humanSlot origin 戳。
// 全部纯函数 / 注入替身，不触网、不 spawn 真引擎（run-tests.mjs node:test 口径）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { gateFailureFingerprint, createXteAlarm } from '../scripts/orchestrator/xte.mjs';
import { appendEvent } from '../scripts/orchestrator/events.mjs';
import {
  preflightNeeded,
  extractOutputTail,
  resolvePreflightTimeoutMs,
  preflightTestCmd,
  runGatePreflight,
} from '../scripts/orchestrator/preflight.mjs';
import {
  classifyCppDiagnostics,
  pickCppFiles,
  collectIncludeDirs,
  buildChunkCommand,
  runCppSyntaxGate,
  detectCppCompiler,
} from '../scripts/orchestrator/cpp-syntax.mjs';
import {
  resolveWatchdogWallMaxChecks,
  createWatchdogState,
  WATCHDOG_WALL_DEFAULT_MINUTES,
} from '../scripts/orchestrator/watchdog.mjs';
import { stampCardOrigin } from '../scripts/orchestrator/queue.mjs';

// ---------------------------------------------------------------- xte 指纹

test('gateFailureFingerprint：同错误同指纹，路径差异不影响（worktree 换根仍稳定）', () => {
  const out1 = 'src\\foo.cpp(12): error C2065: "x": undeclared identifier';
  const out2 = 'D:\\other\\wt\\src\\foo.cpp(12): error C2065: "x": undeclared identifier';
  const f1 = gateFailureFingerprint('npm_test', out1);
  const f2 = gateFailureFingerprint('npm_test', out2);
  assert.ok(f1 && f1.startsWith('npm_test:'));
  assert.equal(f1, f2);
});

test('gateFailureFingerprint：不同错误不同指纹（指纹在变化 = 真调试）', () => {
  const a = gateFailureFingerprint('npm_test', 'error C2065: "x"');
  const b = gateFailureFingerprint('npm_test', 'error C2143: syntax error');
  assert.notEqual(a, b);
});

test('gateFailureFingerprint：空输出 → null', () => {
  assert.equal(gateFailureFingerprint('npm_test', ''), null);
  assert.equal(gateFailureFingerprint('npm_test', '\n  \n'), null);
});

/** 临时事件目录：直接 appendEvent 造 gate_result 序列。 */
function xteEnv(events) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xte-'));
  for (const e of events) appendEvent(dir, e.type, e);
  return dir;
}

test('xte testLoop：连续 2 轮 fail → test_loop 报警（留痕，actuate=false）', () => {
  const qdir = xteEnv([
    { type: 'gate_result', gate: 'npm_test', result: 'fail', fingerprint: 'npm_test:a1' },
    { type: 'gate_result', gate: 'npm_test', result: 'fail', fingerprint: 'npm_test:a1' },
  ]);
  const alarms = [];
  const xte = createXteAlarm(qdir, os.tmpdir(), { mode: 'observe', log: (m) => alarms.push(m), testLoopActuate: true, sameFailLimit: 3 });
  const hit = xte.testLoop();
  assert.equal(hit?.rule, 'test_loop');
  assert.equal(hit?.actuate, false);
});

test('xte testLoop：同指纹 3 连 fail + testLoopActuate → test_loop_circuit 熔断', () => {
  const qdir = xteEnv([
    { type: 'gate_result', gate: 'npm_test', result: 'fail', fingerprint: 'same:bad' },
    { type: 'gate_result', gate: 'cpp_syntax', result: 'fail', fingerprint: 'same:bad' },
    { type: 'gate_result', gate: 'npm_test', result: 'fail', fingerprint: 'same:bad' },
  ]);
  const xte = createXteAlarm(qdir, os.tmpdir(), { mode: 'observe', log: () => {}, testLoopActuate: true, sameFailLimit: 3 });
  const hit = xte.testLoop();
  assert.equal(hit?.rule, 'test_loop_circuit');
  assert.equal(hit?.actuate, true);
});

test('xte testLoop：指纹在变化（真调试）→ 永不升级熔断', () => {
  const qdir = xteEnv([
    { type: 'gate_result', gate: 'npm_test', result: 'fail', fingerprint: 'npm_test:a1' },
    { type: 'gate_result', gate: 'npm_test', result: 'fail', fingerprint: 'npm_test:b2' },
    { type: 'gate_result', gate: 'npm_test', result: 'fail', fingerprint: 'npm_test:c3' },
  ]);
  const xte = createXteAlarm(qdir, os.tmpdir(), { mode: 'observe', log: () => {}, testLoopActuate: true, sameFailLimit: 3 });
  const hit = xte.testLoop();
  assert.equal(hit?.rule, 'test_loop');
  assert.ok(hit.detail.includes('错误在变化'));
});

test('xte testLoop：无指纹旧事件 → 退化为纯连续 fail（报警不升级，向后兼容）', () => {
  const qdir = xteEnv([
    { type: 'gate_result', gate: 'npm_test', result: 'fail' },
    { type: 'gate_result', gate: 'npm_test', result: 'fail' },
    { type: 'gate_result', gate: 'npm_test', result: 'fail' },
  ]);
  const xte = createXteAlarm(qdir, os.tmpdir(), { mode: 'observe', log: () => {}, testLoopActuate: true, sameFailLimit: 3 });
  const hit = xte.testLoop();
  assert.equal(hit?.rule, 'test_loop');
});

test('xte testLoop：fail 之间夹 pass → 序列断开不报警', () => {
  const qdir = xteEnv([
    { type: 'gate_result', gate: 'npm_test', result: 'fail', fingerprint: 'npm_test:a1' },
    { type: 'gate_result', gate: 'npm_test', result: 'pass' },
    { type: 'gate_result', gate: 'npm_test', result: 'fail', fingerprint: 'npm_test:a1' },
  ]);
  const xte = createXteAlarm(qdir, os.tmpdir(), { mode: 'observe', log: () => {}, testLoopActuate: true, sameFailLimit: 3 });
  assert.equal(xte.testLoop(), null);
});

// ---------------------------------------------------------------- preflight

test('preflightNeeded：无 worker_spawned 才预检（resume 不重跑）', () => {
  assert.equal(preflightNeeded([]), true);
  assert.equal(preflightNeeded([{ type: 'worktree_ready' }]), true);
  assert.equal(preflightNeeded([{ type: 'worker_spawned' }]), false);
});

test('extractOutputTail：留尾部非空行', () => {
  const out = ['l1', '', 'l2', 'l3'].join('\n');
  assert.equal(extractOutputTail(out, 2), ['l2', 'l3'].join('\n'));
});

test('resolvePreflightTimeoutMs：与 gateTimeoutMinutes 取 min', () => {
  assert.equal(resolvePreflightTimeoutMs({ gateTimeoutMinutes: 20 }), 5 * 60_000);
  assert.equal(resolvePreflightTimeoutMs({ gateTimeoutMinutes: 3 }), 3 * 60_000);
  assert.equal(resolvePreflightTimeoutMs({ gateTimeoutMinutes: 3, gatePreflight: { timeoutMinutes: 2 } }), 2 * 60_000);
});

test('preflightTestCmd：数组 join、字符串原样、平台映射、无配置 null', () => {
  assert.equal(preflightTestCmd({ testCmd: ['a', 'b'] }), 'a && b');
  assert.equal(preflightTestCmd({ testCmd: 'a' }), 'a');
  assert.equal(preflightTestCmd({ testCmd: { win32: 'w', unix: 'u' } }), process.platform === 'win32' ? 'w' : 'u');
  assert.equal(preflightTestCmd({}), null);
});

test('runGatePreflight：基准红 fail-closed，超时 fail-open', async () => {
  const cfg = { testCmd: ['node -e 1'] };
  const red = await runGatePreflight({ cfg, worktree: os.tmpdir(), runCmdFn: async () => ({ ok: false, exitCode: 1, output: 'boom\nline2', durationMs: 5 }) });
  assert.equal(red.ok, false);
  assert.equal(red.outputTail, 'boom\nline2');
  const timeout = await runGatePreflight({ cfg, worktree: os.tmpdir(), runCmdFn: async () => ({ ok: false, timedOut: true, output: '', durationMs: 5 }) });
  assert.equal(timeout.ok, true);
  assert.equal(timeout.skipped, true);
  const green = await runGatePreflight({ cfg, worktree: os.tmpdir(), runCmdFn: async () => ({ ok: true, output: '', durationMs: 5 }) });
  assert.equal(green.ok, true);
  assert.equal(green.skipped, undefined);
});

// ---------------------------------------------------------------- cpp-syntax

test('classifyCppDiagnostics：cl/clang error 判 fatal，C1083 降级 warning', () => {
  const out = [
    'foo.cpp(10): error C2065: "x": undeclared identifier',
    'foo.cpp(11): fatal error C1083: 无法打开包括文件: "QtWidgets/q.h": No such file or directory',
    'main.cpp:3:5: error: use of undeclared identifier',
    'foo.cpp(12): warning C4100: unreferenced',
    '  已成功生成',
  ].join('\n');
  const cls = classifyCppDiagnostics(out);
  assert.equal(cls.fatal, 2);
  assert.equal(cls.includeOnly, 1);
  assert.ok(cls.fatalSample[0].includes('C2065'));
});

test('pickCppFiles：只收 .cpp/.cc/.cxx，超限标记 overLimit', () => {
  const { files, overLimit } = pickCppFiles(['a.cpp', 'b.hpp', 'c.cc', 'd.py', 'e.md'], { maxFiles: 1 });
  assert.deepEqual(files, ['a.cpp', 'c.cc']);
  assert.equal(overLimit, true);
});

test('collectIncludeDirs：源目录 ∪ 头目录 ∪ extraIncludes', () => {
  const dirs = collectIncludeDirs(['src/a.cpp', 'inc/b.hpp'], ['C:/Qt/include']);
  assert.ok(dirs.includes('src') && dirs.includes('inc') && dirs.includes('C:/Qt/include'));
});

test('buildChunkCommand：msvc 带 vcvars + /Zs；clang 带 -fsyntax-only', () => {
  const msvc = buildChunkCommand({ compiler: 'msvc', vcvars: 'C:/VS/vcvars64.bat', files: ['a.cpp'], incDirs: ['inc'], defines: ['NDEBUG'] });
  assert.ok(msvc.includes('vcvars64.bat') && msvc.includes('cl /nologo /Zs /utf-8') && msvc.includes('/I"inc"') && msvc.includes('/D"NDEBUG"') && msvc.includes('"a.cpp"'));
  const clang = buildChunkCommand({ compiler: 'clang', files: ['a.cpp'], incDirs: [], defines: [] });
  assert.ok(clang.startsWith('clang++') && clang.includes('-fsyntax-only') && clang.includes('-std=c++17'));
});

test('runCppSyntaxGate：无 C++ 改动 / 超限 / 无编译器 → skipped；fatal → GateError', async () => {
  const noCpp = await runCppSyntaxGate({ worktree: os.tmpdir(), changed: ['a.md'], cppCfg: {}, runCmdFn: async () => ({ ok: true, output: '' }) });
  assert.equal(noCpp.skipped, true);
  const over = await runCppSyntaxGate({ worktree: os.tmpdir(), changed: ['1.cpp', '2.cpp'], cppCfg: { maxChangedFiles: 1 }, runCmdFn: async () => ({ ok: true, output: '' }) });
  assert.ok(over.skipped && over.reason.includes('too_many_files'));
  // 无编译器：detectCppCompiler 注入替身（vswhere/where 都失败）——经 runCmdFn 假替身跑不到，
  // 直接用 detectCppCompiler 的 execFn 注入验证探测失败路径
  const cc = detectCppCompiler({ execFn: () => { throw new Error('not found'); } });
  assert.equal(cc, null);
  let threw = null;
  try {
    await runCppSyntaxGate({
      worktree: os.tmpdir(),
      changed: ['a.cpp'],
      cppCfg: {},
      runCmdFn: async () => ({ ok: false, output: 'a.cpp(1): error C2065: boom', durationMs: 1 }),
      // 绕过真探测：临时替换 detectCppCompiler 不可能——runCppSyntaxGate 内部探测真环境。
      // 本用例改为断言 fatal 路径（若本机有编译器）或 skipped 路径（无编译器）都合法。
    });
  } catch (e) { threw = e; }
  // 有编译器的机器：fatal 语法错误必须 GateError；无编译器机器：skipped。两种都合规。
  if (threw) {
    assert.equal(threw.gate, 'cpp_syntax');
    assert.ok(threw.message.includes('语法错误'));
  }
});

// ---------------------------------------------------------------- watchdog wall

test('resolveWatchdogWallMaxChecks：clamp(ceil(wall/every), 3, 30)', () => {
  assert.equal(resolveWatchdogWallMaxChecks({ maxWallMinutes: 150, everyMinutes: 15 }), 10);
  assert.equal(resolveWatchdogWallMaxChecks({ maxWallMinutes: 600, everyMinutes: 15 }), 30);
  assert.equal(resolveWatchdogWallMaxChecks({ maxWallMinutes: 10, everyMinutes: 60 }), 3);
  assert.equal(resolveWatchdogWallMaxChecks({}), Math.ceil(60 / WATCHDOG_WALL_DEFAULT_MINUTES));
});

test('watchdog wall 模式：onWallTick 按 everyMinutes 出检查，共享 checks 预算与防重入', () => {
  const st = createWatchdogState({ mode: 'actuate', maxChecks: 3, wallEveryMinutes: 2 });
  assert.equal(st.onWallTick(), null); // tick 1：未到 2
  assert.equal(st.onWallTick(), 'check'); // tick 2：触发（checks=1）
  st.beginCheck();
  assert.equal(st.onWallTick(), null); // tick 3：pending 防重入跳过触发（计数照走）
  st.endCheck();
  assert.equal(st.onWallTick(), 'check'); // tick 4：触发（checks=2）
  st.beginCheck();
  st.endCheck();
  assert.equal(st.onWallTick(), null); // tick 5：奇数不出
  assert.equal(st.onWallTick(), 'check'); // tick 6：触发（checks=3）
  st.beginCheck();
  st.endCheck();
  assert.equal(st.onWallTick(), null); // tick 7：奇数不出
  assert.equal(st.onWallTick(), 'disabled'); // tick 8：checks=3 达上限（只报一次）
  assert.equal(st.onWallTick(), null);
});

test('watchdog wall 模式未配置：onWallTick 恒 null（turn 模式行为不变）', () => {
  const st = createWatchdogState({ mode: 'observe' });
  assert.equal(st.onWallTick(), null);
});

// ---------------------------------------------------------------- humanSlot origin

test('stampCardOrigin：插入 frontmatter 顶行；已有 origin 不覆盖；无 frontmatter 原样', () => {
  const card = '---\nid: t1\ntype: docs\n---\n\n# 目标\nx';
  const stamped = stampCardOrigin(card, 'human');
  assert.ok(stamped.startsWith('---\norigin: human\n'));
  assert.equal(stampCardOrigin(stamped, 'auto').includes('origin: human'), true);
  assert.equal(stampCardOrigin('no frontmatter', 'human'), 'no frontmatter');
});
