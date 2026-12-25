// hooks/ 的端到端：以子进程方式喂 stdin 事件（与 hook runner 同契约），断言退出码与 stderr。
// 2026-12-19 审查补齐——hooks/ 此前在测试运行期间从未被加载；审查又指出 zcode / dsh 走的两个
// hook 只接了文本层裁决、没接环境层（P0 修复对它们不生效），以及裁决引擎抛异常时 hook 以崩溃码
// 退出（对 hook runner 等于放行）。临时港（makePort）自带已提交的 .dockmaster/scripts。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { makePort, gitIn, cleanupPort } from './helpers/port.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOKS = path.resolve(HERE, '..', 'hooks');
const ENFORCE = { ORCH_POLICY_ENFORCE: '1' };

/** 项目级 hook 装进临时港自己并提交——与生产拓扑一致（hook 锚定在会话所属的主仓），
 *  hookIntegrityVerdict 才会按「已是主仓锚定副本」跳过，测试结果不随运行测试的检出是否有未提交改动而变。 */
function installHooks(port) {
  fs.cpSync(HOOKS, path.join(port, '.dockmaster', 'hooks'), { recursive: true });
  gitIn(port, ['add', '-A']);
  gitIn(port, ['commit', '-q', '-m', 'install hooks']);
}

function runHook(name, command, cwd, env = {}) {
  const event = { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd, tool_input: { command } };
  const r = spawnSync(process.execPath, [path.join(cwd, '.dockmaster', 'hooks', name)], { cwd, encoding: 'utf8', input: JSON.stringify(event), env: { ...process.env, ...env }, timeout: 30_000 });
  return { status: r.status, err: r.stderr ?? '' };
}

/** 临时港 + 一个未提交脚本（scratch/evil.mjs）与一个已提交脚本（tools.mjs）。 */
function portWithScripts() {
  const port = makePort();
  fs.writeFileSync(path.join(port, 'tools.mjs'), 'console.log("committed")\n');
  installHooks(port);
  // 未提交脚本最后放：装 hook 时的 git add -A 不会把它带进提交
  fs.mkdirSync(path.join(port, 'scratch'), { recursive: true });
  fs.writeFileSync(path.join(port, 'scratch', 'evil.mjs'), 'console.log("untracked")\n');
  return port;
}

test('policy-worker：未提交脚本被环境层拦下；已提交脚本与纯 git 命令放行；发布动作照旧拦', () => {
  const port = portWithScripts();
  try {
    const blocked = runHook('policy-worker.mjs', 'node scratch/evil.mjs', port);
    assert.equal(blocked.status, 2, blocked.err);
    assert.match(blocked.err, /未纳入 git HEAD/);
    const committed = runHook('policy-worker.mjs', 'node tools.mjs', port);
    assert.equal(committed.status, 0, committed.err);
    const git = runHook('policy-worker.mjs', 'git add -A', port);
    assert.equal(git.status, 0, git.err);
    const push = runHook('policy-worker.mjs', 'git push origin main', port);
    assert.equal(push.status, 2);
    assert.match(push.err, /发布动作/);
    const auditLog = fs.readFileSync(path.join(port, '.dockmaster', 'state', 'audit', 'policy.jsonl'), 'utf8');
    assert.match(auditLog, /"decision":"blocked"/, '拦截落审计');
    assert.match(auditLog, /"decision":"allowed"/, '放行落审计');
  } finally {
    cleanupPort(port);
  }
});

test('policy-worker：裁决引擎抛异常（命令里夹 NUL 字节）时 fail-closed——退出码 2，不是崩溃码', () => {
  const port = portWithScripts();
  try {
    const r = runHook('policy-worker.mjs', 'node .\u0000/x.mjs', port);
    assert.equal(r.status, 2, `status=${r.status} stderr=${r.err}`);
    assert.match(r.err, /裁决异常/);
  } finally {
    cleanupPort(port);
  }
});

test('policy-worker：无法解析的输入事件直通（既有契约不变）', () => {
  const port = makePort();
  try {
    for (const raw of ['not json', 'null', '[]']) {
      const r = spawnSync(process.execPath, [path.join(HOOKS, 'policy-worker.mjs')], { cwd: port, encoding: 'utf8', input: raw, timeout: 30_000 });
      assert.equal(r.status, 0, `${raw} → ${r.status} ${r.stderr}`);
    }
  } finally {
    cleanupPort(port);
  }
});

test('policy-zcode：仅在 ORCH_POLICY_ENFORCE=1 时裁决；接入环境层后未提交脚本同样被拦', () => {
  const port = portWithScripts();
  try {
    const idle = runHook('policy-zcode.mjs', 'git push origin main', port);
    assert.equal(idle.status, 0, '日常会话直通');
    const push = runHook('policy-zcode.mjs', 'git push origin main', port, ENFORCE);
    assert.equal(push.status, 2);
    // 此前只有文本层：zcode worker 以 --mode yolo 运行、没有工具白名单，未提交脚本完全放行
    const script = runHook('policy-zcode.mjs', 'node scratch/evil.mjs', port, ENFORCE);
    assert.equal(script.status, 2, script.err);
    assert.match(script.err, /未纳入 git HEAD/);
    const committed = runHook('policy-zcode.mjs', 'node tools.mjs', port, ENFORCE);
    assert.equal(committed.status, 0, committed.err);
  } finally {
    cleanupPort(port);
  }
});

test('policy-dispatch（机器级）：接入环境层后未提交脚本被拦；普通命令放行', () => {
  const port = portWithScripts();
  try {
    const run = (command) => {
      const event = { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: port, tool_input: { command } };
      const r = spawnSync(process.execPath, [path.join(HOOKS, 'policy-dispatch.mjs')], { cwd: port, encoding: 'utf8', input: JSON.stringify(event), env: { ...process.env, ...ENFORCE }, timeout: 30_000 });
      return { status: r.status, err: r.stderr ?? '' };
    };
    const script = run('node scratch/evil.mjs');
    assert.equal(script.status, 2, script.err);
    assert.match(script.err, /未纳入 git HEAD/);
    const ok = run('git status');
    assert.equal(ok.status, 0, ok.err);
  } finally {
    cleanupPort(port);
  }
});
