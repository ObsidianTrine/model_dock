// spawn-support.mjs 单测：worker 子进程 env 构造与 stdin 投递（2026-12-19 审查收口的回归锚）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Writable, PassThrough } from 'node:stream';

import { workerEnv, writePrompt, controlPlaneEnvNames } from '../scripts/orchestrator/backends/spawn-support.mjs';
import { claudeSpawnInvocation, buildClaudeArgs, RESEARCH_TOOLS } from '../scripts/orchestrator/backends/claude-headless.mjs';
import { codexSpawnInvocation, buildCodexArgs } from '../scripts/orchestrator/backends/codex-headless.mjs';
import { dshSpawnInvocation } from '../scripts/orchestrator/backends/dsh-headless.mjs';
import { zcodeWorkerEnv } from '../scripts/orchestrator/backends/zcode-headless.mjs';

const CONTROL_PLANE = [
  'AGENTS_LARK_VERIFICATION_TOKEN', 'AGENTS_LARK_SIGN_SECRET', 'AGENTS_NIGHTLY_WEBHOOK', 'AGENTS_ORCH_WEBHOOK',
  'ORCH_SEA_ADMIN_TOKEN', 'ORCH_GATEWAY_ADMIN_TOKEN', 'ORCH_SCHED_LOCK_HELD',
];

test('workerEnv：剔除控制面变量、保留其余环境、envPatch 后叠加；前缀随 envPrefix 走', () => {
  const env = { PATH: '/usr/bin', ANTHROPIC_BASE_URL: 'https://gateway.invalid', ...Object.fromEntries(CONTROL_PLANE.map((k) => [k, 'secret'])) };
  const out = workerEnv({ TIER_TOKEN: 'k' }, { env, envPrefix: 'AGENTS' });
  assert.equal(out.PATH, '/usr/bin');
  assert.equal(out.ANTHROPIC_BASE_URL, 'https://gateway.invalid', '模型凭据不在剔除之列');
  assert.equal(out.TIER_TOKEN, 'k', 'envPatch 叠加在后');
  for (const k of CONTROL_PLANE) assert.equal(k in out, false, `${k} 不得下传 worker`);
  assert.deepEqual(controlPlaneEnvNames('AGENTS').sort(), [...CONTROL_PLANE].sort());

  // 自定义前缀：审批凭据与 webhook 的名字跟着 workflow.json 的 envPrefix 走
  assert.ok(controlPlaneEnvNames('DEMO').includes('DEMO_LARK_VERIFICATION_TOKEN'));
  const custom = workerEnv(undefined, { env: { ...env, DEMO_LARK_VERIFICATION_TOKEN: 't' }, envPrefix: 'DEMO' });
  assert.equal('DEMO_LARK_VERIFICATION_TOKEN' in custom, false);
  assert.equal('DEMO_LARK_SIGN_SECRET' in custom, false);

  // envPatch 里点名要带的变量以调用方为准
  const explicit = workerEnv({ ORCH_SCHED_LOCK_HELD: '1' }, { env: {}, envPrefix: 'AGENTS' });
  assert.equal(explicit.ORCH_SCHED_LOCK_HELD, '1');
});

test('各后端的 spawn 实参：环境经 workerEnv 构造，没有 envPatch 时同样剔控制面变量', () => {
  const saved = { held: process.env.ORCH_SCHED_LOCK_HELD, token: process.env.AGENTS_LARK_VERIFICATION_TOKEN };
  process.env.ORCH_SCHED_LOCK_HELD = '1';
  process.env.AGENTS_LARK_VERIFICATION_TOKEN = 'secret';
  try {
    const base = { cwd: '/repo', envPatch: { TIER_TOKEN: 'k' } };
    const envs = {
      claude: claudeSpawnInvocation('linux', [], base).options.env,
      codex: codexSpawnInvocation('linux', 'codex', [], base).options.env,
      dsh: dshSpawnInvocation('linux', 'dsh', [], base).options.env,
    };
    for (const [name, env] of Object.entries(envs)) {
      assert.equal('ORCH_SCHED_LOCK_HELD' in env, false, `${name}：调度锁豁免标记不下传`);
      assert.equal('AGENTS_LARK_VERIFICATION_TOKEN' in env, false, `${name}：审批凭据不下传`);
      assert.equal(env.TIER_TOKEN, 'k', `${name}：tier 凭据照常透传`);
      assert.ok(env.PATH, `${name}：其余环境保留`);
    }
    // 此前没有 envPatch 时 options.env 不设、整份 process.env 靠继承——现在同样显式构造
    for (const env of [claudeSpawnInvocation('linux', [], { cwd: '/repo' }).options.env, codexSpawnInvocation('linux', 'codex', [], { cwd: '/repo' }).options.env, dshSpawnInvocation('linux', 'dsh', [], { cwd: '/repo' }).options.env]) {
      assert.equal('ORCH_SCHED_LOCK_HELD' in env, false);
    }
  } finally {
    if (saved.held === undefined) delete process.env.ORCH_SCHED_LOCK_HELD; else process.env.ORCH_SCHED_LOCK_HELD = saved.held;
    if (saved.token === undefined) delete process.env.AGENTS_LARK_VERIFICATION_TOKEN; else process.env.AGENTS_LARK_VERIFICATION_TOKEN = saved.token;
  }
});

test('联网只读会话显式带 readonly：不认 web 的后端也落只读档', () => {
  // claude：web 与 readonly 同给时仍是联网只读白名单（无 acceptEdits、无 worker 工具族）
  const claude = buildClaudeArgs({ maxTurns: 5, readonly: true, web: true });
  const tools = claude.slice(claude.indexOf('--allowedTools') + 1, claude.indexOf('--allowedTools') + 1 + RESEARCH_TOOLS.length);
  assert.deepEqual(tools, RESEARCH_TOOLS);
  assert.equal(claude.includes('acceptEdits'), false);
  // codex：只读沙箱 + 联网
  const codex = buildCodexArgs({ readonly: true, web: true, lastMessageFile: '/tmp/last.md' });
  assert.deepEqual(codex.slice(codex.indexOf('-s'), codex.indexOf('-s') + 2), ['-s', 'read-only']);
  assert.ok(codex.includes('tools.web_search=true'));
});

test('writePrompt：CLI 未读完 stdin 就退出（EPIPE）不再崩进程；只记录、由 close 给出结局', async () => {
  // 2026-12-19 审查实测：prompt 超过管道缓冲且 CLI 未读完就退出时，裸 write 的 EPIPE 是未捕获异常。
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const { noted, status, stderr } = await new Promise((resolve) => {
    let noted = null;
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c; });
    writePrompt(child, 'x'.repeat(200_000), (e) => { noted = e; });
    child.on('close', (code) => setTimeout(() => resolve({ noted, status: code, stderr }), 50));
  });
  assert.ok(noted, 'EPIPE 必须被记录，而不是外抛');
  assert.match(noted.message, /stdin/);
  assert.equal(status, 0, '结局仍由 close 给出（退出码原样）——不能被 stdin 的错误抢跑成启动失败');
});

test('writePrompt：stdin 出错不丢 CLI 的诊断——退出码与 stderr 照常交给 close（审查：抢跑 reject 会让 429 等 stderr 丢失、卡直接落 blocked）', async () => {
  const child = spawn(process.execPath, ['-e', 'console.error("rate limited 429"); process.exit(7)'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const seen = await new Promise((resolve) => {
    let stderrTail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { stderrTail = (stderrTail + c).slice(-4000); });
    writePrompt(child, 'x'.repeat(200_000), (err) => { stderrTail = `${stderrTail}\n${err.message}`.trim(); });
    child.on('close', (code) => setTimeout(() => resolve({ code, stderrTail }), 50));
  });
  assert.equal(seen.code, 7, '退出码由 close 给出');
  assert.match(seen.stderrTail, /rate limited 429/, 'CLI 的 stderr 诊断保留');
  assert.match(seen.stderrTail, /stdin/, 'stdin 的错误也记在同一处');
});

test('zcodeWorkerEnv：zcode worker 的环境——剔控制面变量、强制红线开关、再叠加 envPatch', () => {
  const saved = process.env.ORCH_SCHED_LOCK_HELD;
  process.env.ORCH_SCHED_LOCK_HELD = '1';
  try {
    const env = zcodeWorkerEnv({ TIER_TOKEN: 'k' }, { env: { ...process.env, AGENTS_LARK_VERIFICATION_TOKEN: 't' }, envPrefix: 'AGENTS' });
    assert.equal(env.ORCH_POLICY_ENFORCE, '1', '红线开关必须注入——zcode worker 是 yolo，hook 是它唯一的防线');
    assert.equal('ORCH_SCHED_LOCK_HELD' in env, false);
    assert.equal('AGENTS_LARK_VERIFICATION_TOKEN' in env, false);
    assert.equal(env.TIER_TOKEN, 'k');
    // envPatch 不得覆盖红线开关（以本后端决定为准）
    assert.equal(zcodeWorkerEnv({ ORCH_POLICY_ENFORCE: '0' }, { env: {} }).ORCH_POLICY_ENFORCE, '1');
  } finally {
    if (saved === undefined) delete process.env.ORCH_SCHED_LOCK_HELD; else process.env.ORCH_SCHED_LOCK_HELD = saved;
  }
});

test('writePrompt：正常管道不报错；没有 stdin 的子进程不抛', async () => {
  const stdin = new PassThrough();
  let called = null;
  writePrompt({ stdin }, 'hello', (e) => { called = e; });
  stdin.resume();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(called, null);
  assert.equal(stdin.writableEnded, true, '写入端已半关');
  // 流自身报错（非 EPIPE 的任意错误）同样只走 reject
  const broken = new Writable({ write(_c, _enc, cb) { cb(Object.assign(new Error('boom'), { code: 'EIO' })); } });
  const err = await new Promise((resolve) => writePrompt({ stdin: broken }, 'x', resolve));
  assert.match(err.message, /EIO/);
  writePrompt({ stdin: null }, 'x', () => { assert.fail('没有 stdin 不该报错'); });
});
