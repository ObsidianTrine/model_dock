// backend-cli-probe.test.mjs — 回归：PATH 上的 CLI 探测必须能找到 Windows .cmd 包装。
// 2026-12-11 回归背景：DEP0190 修复把探测改成 shellCommandline 单串后漏传 shell，
// Windows 上 spawnSync 把 "claude --version" 当成可执行文件名 → ENOENT → available=false，
// drain 预检直接拒绝启动。本用例在临时 PATH 上放假 CLI，由子进程调用三个探测函数。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKENDS = path.join(HERE, '..', 'scripts', 'orchestrator', 'backends');
const NAMES = ['claude', 'codex', 'dsh'];

function installFakeCli(dir, name) {
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, `${name}.cmd`), '@echo off\r\necho 9.9.9\r\nexit /b 0\r\n');
  } else {
    fs.writeFileSync(path.join(dir, name), '#!/bin/sh\necho 9.9.9\n', { mode: 0o755 });
  }
}

test('CLI 可用性探测命中 PATH 包装（Windows .cmd 回归）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dockmaster-cli-probe-'));
  try {
    for (const name of NAMES) installFakeCli(dir, name);

    const modules = Object.fromEntries(NAMES.map((name) => [
      name,
      pathToFileURL(path.join(BACKENDS, `${name}-headless.mjs`)).href,
    ]));
    const code = [
      `const mods = ${JSON.stringify(modules)};`,
      'const out = {};',
      'for (const [name, href] of Object.entries(mods)) {',
      '  const mod = await import(href);',
      '  out[name] = mod[name + "Available"]();',
      '}',
      'console.log("PROBE:" + JSON.stringify(out));',
    ].join('\n');

    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'PATH') delete env[key];
      if (/^ORCH_(CLAUDE|CODEX|DSH)_CLI$/.test(key)) delete env[key];
    }
    env.PATH = [process.env.PATH ?? process.env.Path ?? '', dir].filter(Boolean).join(path.delimiter);

    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      encoding: 'utf8',
      env,
      timeout: 30_000,
    });
    assert.equal(r.status, 0, `child failed: ${r.stderr}`);
    const marker = (r.stdout || '').split(/\r?\n/).find((line) => line.startsWith('PROBE:'));
    assert.ok(marker, `child stdout missing PROBE marker:\n${r.stdout}\n${r.stderr}`);
    assert.deepEqual(JSON.parse(marker.slice('PROBE:'.length)), { claude: true, codex: true, dsh: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
