// format-check.test.mjs — format-check 纯函数单测（不执行 git/clang-format）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, filterFormatFiles } from '../scripts/format-check.mjs';

test('parseArgs：默认检查、--fix/--all/--base/--files/未知参数', () => {
  assert.deepEqual(parseArgs([]), { fix: false, all: false, base: null, files: null, help: false });
  assert.equal(parseArgs(['--fix']).fix, true);
  assert.equal(parseArgs(['--all']).all, true);
  assert.equal(parseArgs(['--base', 'develop']).base, 'develop');
  assert.deepEqual(parseArgs(['--files', 'a.cpp,b.h']).files, ['a.cpp', 'b.h']);
  assert.match(parseArgs(['--nope']).error, /未知参数/);
});

test('filterFormatFiles：只留 C 族并尊重 codeExts', () => {
  const files = ['a.cpp', 'b.h', 'c.py', 'd.pro', 'e.CC', 'dir/f.hpp', 'a.cpp'];
  assert.deepEqual(filterFormatFiles(files), ['a.cpp', 'b.h', 'e.CC', 'dir/f.hpp']);
  assert.deepEqual(filterFormatFiles(files, { codeExts: ['.cpp', '.h'] }), ['a.cpp', 'b.h']);
  assert.deepEqual(filterFormatFiles(['x.py'], { codeExts: ['.py'] }), []);
});
