// portability-lint.mjs 单测：配置驱动模式、allowlist 豁免、基线棘轮。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lintEngine, checkAgainstBaseline, collectPatterns } from '../scripts/portability-lint.mjs';

function repoWith({ manifest, cfg, code }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portlint-'));
  fs.mkdirSync(path.join(dir, '.dockmaster', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.dockmaster', 'engine-manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify(cfg));
  fs.writeFileSync(path.join(dir, '.dockmaster', 'scripts', 'x.mjs'), code);
  return dir;
}

const manifest = {
  portabilityLint: {
    scope: ['.dockmaster/scripts/'],
    baseline: '.dockmaster/portability-baseline.json',
    deriveFromConfig: ['projectName', 'protectedPorts'],
    bannedPatterns: [],
  },
};

test('从 projectName / protectedPorts 派生模式', () => {
  const dir = repoWith({
    manifest,
    cfg: { projectName: 'acme', protectedPorts: ['9000'], engineGuard: { bannedLiterals: ['legacy'], allowlist: [] } },
    code: '// acme 9000 legacy\n',
  });
  const pats = collectPatterns(dir);
  assert.ok(pats.some((p) => p.id === 'config:projectName'));
  assert.ok(pats.some((p) => p.id === 'config:port:9000'));
  assert.ok(pats.some((p) => p.id === 'literal:legacy'));
});

test('allowlist 先抹除：兼容承诺不计入命中', () => {
  const dir = repoWith({
    manifest,
    cfg: {
      projectName: 'acme',
      protectedPorts: [],
      engineGuard: {
        bannedLiterals: ['acme'],
        allowlist: [{ id: 'legacy-env', pattern: 'ACME_[A-Z_]+' }],
      },
    },
    code: "const home = process.env.ACME_HOME;\n// acme leaked\n",
  });
  const { totals, hits } = lintEngine(dir);
  assert.equal(totals['literal:acme'], 1);
  assert.equal(hits.filter((h) => h.pattern === 'literal:acme').length, 1);
});

test('基线棘轮：超基线违规、等于基线通过', () => {
  const dir = repoWith({
    manifest,
    cfg: { projectName: 'acme', protectedPorts: [], engineGuard: { bannedLiterals: [], allowlist: [] } },
    code: '// acme\n',
  });
  const first = checkAgainstBaseline(dir);
  assert.equal(first.violations.length, 1);
  fs.writeFileSync(path.join(dir, '.dockmaster', 'portability-baseline.json'), JSON.stringify({ totals: first.totals }));
  const second = checkAgainstBaseline(dir);
  assert.equal(second.violations.length, 0);
  assert.equal(second.loosened.length, 0, '等于基线不判松');
});

test('基线棘轮双向：低于基线 = 棘轮已松，同样判红（下调后回绿）', () => {
  const dir = repoWith({
    manifest,
    cfg: { projectName: 'acme', protectedPorts: [], engineGuard: { bannedLiterals: [], allowlist: [] } },
    code: '// acme\n',
  });
  // 基线写 3（高于实况 1）：修复存量后忘了下调基线的典型现场
  fs.writeFileSync(path.join(dir, '.dockmaster', 'portability-baseline.json'), JSON.stringify({ totals: { 'config:projectName': 3 } }));
  const r = checkAgainstBaseline(dir);
  assert.equal(r.violations.length, 0, '超基线不误报');
  assert.equal(r.loosened.length, 1, '低于基线必须判松');
  assert.equal(r.loosened[0].pattern, 'config:projectName');
  assert.equal(r.loosened[0].count, 1);
  assert.equal(r.loosened[0].allowed, 3);
  // 跑 --update-baseline 等价动作（下调到实况）后回绿
  fs.writeFileSync(path.join(dir, '.dockmaster', 'portability-baseline.json'), JSON.stringify({ totals: r.totals }));
  const fixed = checkAgainstBaseline(dir);
  assert.equal(fixed.violations.length, 0);
  assert.equal(fixed.loosened.length, 0);
});

test('基线缺条目的新模式照走超基线违规，不误报 loosened', () => {
  const dir = repoWith({
    manifest,
    cfg: { projectName: 'acme', protectedPorts: [], engineGuard: { bannedLiterals: ['legacy'], allowlist: [] } },
    code: '// acme legacy\n',
  });
  // 基线只登记了 projectName；literal:legacy 无条目（缺省 0 → 走超基线违规路径）
  fs.writeFileSync(path.join(dir, '.dockmaster', 'portability-baseline.json'), JSON.stringify({ totals: { 'config:projectName': 1 } }));
  const r = checkAgainstBaseline(dir);
  assert.ok(r.violations.some((v) => v.pattern === 'literal:legacy'), '无基线条目的命中照常违规');
  assert.equal(r.loosened.length, 0, '缺条目（0 → count≥0）不得判松');
});
