// ship-selfcheck.test.mjs — 任务卡机器自检清单执行器回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runChecklist } from '../scripts/ship-selfcheck.mjs';

function tmpRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-selfcheck-'));
  const write = (rel, text) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text, 'utf8');
  };
  write('src/old-name.js', 'export const oldName = 1;\n');
  write('src/ok.mjs', 'export const ok = 1;\n');
  write('src/bad.mjs', 'const broken = ;\n');
  write('page.html', '<div class="a"><img src="./local.png"></div>\n');
  write('external.html', '<a href="https://cdn.example.com/x">x</a>\n');
  write('styles.css', 'body { color: red; }\n');
  write('bad.css', 'body { color: red;\n');
  write('small.txt', 'tiny');
  write('big.txt', 'x'.repeat(4096));
  return dir;
}

test('grepZero / countAtLeast / countEqual / tagBalance / fileSize / noExternalRefs', () => {
  const root = tmpRepo();
  const results = runChecklist(
    {
      checks: [
        { type: 'grepZero', pattern: 'oldName', paths: ['src/'] },
        { type: 'countAtLeast', pattern: 'const', min: 3, paths: ['src/*'] },
        { type: 'countEqual', pattern: 'tiny', count: 1, paths: ['small.txt'] },
        { type: 'tagBalance', open: '<div', close: '</div>', paths: ['page.html'] },
        { type: 'fileSizeMaxKB', maxKB: 1, paths: ['small.txt'] },
        { type: 'noExternalRefs', paths: ['page.html'] },
      ],
    },
    { root },
  );
  assert.deepEqual(results.map((r) => r.ok), [false, true, true, true, true, true]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('jsSyntax / cssBraces 能抓出坏文件', () => {
  const root = tmpRepo();
  const results = runChecklist(
    {
      checks: [
        { type: 'jsSyntax', paths: ['src/ok.mjs'] },
        { type: 'jsSyntax', paths: ['src/bad.mjs'] },
        { type: 'cssBraces', paths: ['styles.css'] },
        { type: 'cssBraces', paths: ['bad.css'] },
      ],
    },
    { root },
  );
  assert.deepEqual(results.map((r) => r.ok), [true, false, true, false]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('外部引用 allow 列表生效', () => {
  const root = tmpRepo();
  const results = runChecklist(
    { checks: [{ type: 'noExternalRefs', paths: ['external.html'], allow: ['cdn.example.com'] }] },
    { root },
  );
  assert.equal(results[0].ok, true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('缺 paths 的 grep/count/tagBalance 判失败；清单非法抛错', () => {
  const root = tmpRepo();
  const results = runChecklist(
    { checks: [{ type: 'grepZero', pattern: 'x' }, { type: 'countEqual', pattern: 'x', count: 1 }] },
    { root },
  );
  assert.deepEqual(results.map((r) => r.ok), [false, false]);
  assert.throws(() => runChecklist({ nope: true }, { root }), /清单必须是数组/);
  fs.rmSync(root, { recursive: true, force: true });
});
