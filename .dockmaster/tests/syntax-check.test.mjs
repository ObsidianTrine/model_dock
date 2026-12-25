// 引擎代码语法自检：manifest.engine.code 覆盖的 .mjs/.js 全部过 `node --check`。
// 现有测试按模块 import，未覆盖的入口脚本（CLI/宿主插件）语法错误会漏到运行期；
// 这里用 Node 自带解析器做一次穷举兜底，零第三方依赖。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, '.dockmaster', 'engine-manifest.json'), 'utf8'));
const CODE_RE = /\.(?:mjs|js|cjs)$/;

function collect(rel) {
  const abs = path.join(repoRoot, rel);
  if (!fs.existsSync(abs)) return [];
  if (fs.statSync(abs).isFile()) return CODE_RE.test(abs) ? [abs] : [];
  return fs.readdirSync(abs, { withFileTypes: true }).flatMap((ent) => collect(path.join(rel, ent.name)));
}

/** 异步跑 `node --check`，避免逐个 spawnSync 串行把门禁拖慢。 */
function check(file) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--check', file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('error', (e) => resolve({ ok: false, stderr: String(e) }));
    p.on('close', (code) => resolve({ ok: code === 0, stderr }));
  });
}

async function checkAll(files, limit = 8) {
  const results = new Array(files.length);
  let next = 0;
  async function worker() {
    while (next < files.length) {
      const i = next++;
      results[i] = { file: files[i], ...(await check(files[i])) };
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, files.length) }, worker));
  return results;
}

test('manifest.engine.code 下所有脚本通过 node --check', async () => {
  const files = [...new Set((manifest.engine.code ?? []).flatMap(collect))].sort();
  assert.ok(files.length > 0, 'engine.code 未收集到任何脚本');
  const failures = (await checkAll(files))
    .filter((r) => !r.ok)
    .map((r) => `${path.relative(repoRoot, r.file).replace(/\\/g, '/')}\n${r.stderr.trim()}`);
  assert.deepEqual(failures, [], `语法检查失败：\n${failures.join('\n\n')}`);
});
