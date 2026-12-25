// 引擎文档本地链接自检：manifest.engine.docs 里的 Markdown，相对链接必须命中同仓文件。
// project/、state/、worktrees/ 是宿主/运行期数据，不作为引擎文档的必达目标。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, '.dockmaster', 'engine-manifest.json'), 'utf8'));

function collect(rel) {
  const abs = path.join(repoRoot, rel);
  if (!fs.existsSync(abs)) return [];
  if (fs.statSync(abs).isFile()) return abs.endsWith('.md') ? [abs] : [];
  return fs.readdirSync(abs, { withFileTypes: true }).flatMap((ent) => collect(path.join(rel, ent.name)));
}

/** 大小写精确比对：Windows/macOS 默认不区分大小写，existsSync 会放过错误大小写的链接。 */
function caseExactExists(abs) {
  const rel = path.relative(repoRoot, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return true;
  let cur = repoRoot;
  for (const seg of rel.split(path.sep)) {
    let entries;
    try {
      entries = fs.readdirSync(cur);
    } catch {
      return false;
    }
    if (!entries.includes(seg)) return false;
    cur = path.join(cur, seg);
  }
  return true;
}

test('引擎文档本地链接全部可解析（含大小写精确）', () => {
  const files = [...new Set((manifest.engine.docs ?? []).flatMap(collect))];
  const broken = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      let target = m[1];
      if (/^(https?:|mailto:|#|<)/i.test(target)) continue;
      target = target.split('#')[0].split('?')[0];
      if (!target) continue;
      const abs = path.resolve(path.dirname(file), target);
      const rel = path.relative(repoRoot, abs).replace(/\\/g, '/');
      if (rel.startsWith('.dockmaster/project/') || rel.startsWith('.dockmaster/state/') || rel.startsWith('.dockmaster/worktrees/')) continue;
      if (!fs.existsSync(abs)) broken.push(`${path.relative(repoRoot, file).replace(/\\/g, '/')} -> ${m[1]}`);
      else if (!caseExactExists(abs)) broken.push(`${path.relative(repoRoot, file).replace(/\\/g, '/')} -> ${m[1]}（大小写与磁盘不一致）`);
    }
  }
  assert.deepEqual(broken, [], `断链：\n${broken.join('\n')}`);
});
