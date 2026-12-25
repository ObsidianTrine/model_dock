// init.mjs 引擎锁落位：init / new 只补缺不重签，upgrade 以引擎源的锁为基线。
// 2026-12-19 审查回归——此前 init / new / upgrade 都顺手重签，任何一次 init 都会把引擎面漂移
// 洗成新基线（cmdRefreshLock 的注释写明重签「刻意不做成 init 的副作用」，实现却违背了它）。
// init.mjs 顶层即执行 main()，统一 spawn 子进程，cwd 指向临时宿主仓。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { verifyLock } from '../scripts/lib/lock.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INIT = path.resolve(HERE, '..', 'scripts', 'init.mjs');
const SKELETON = path.resolve(HERE, '..', 'templates', 'project-skeleton');

const runInit = (cwd, args, input = '') => {
  const r = spawnSync(process.execPath, [INIT, ...args], { cwd, encoding: 'utf8', input });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
};

/** 带最小引擎面（两个引擎文件 + manifest）的临时宿主仓；带骨架时才能跑 new。 */
function makeHost({ skeleton = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-lock-'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  fs.mkdirSync(path.join(dir, '.dockmaster', 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.dockmaster', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.dockmaster', 'scripts', 'a.mjs'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(dir, '.dockmaster', 'hooks', 'h.mjs'), 'export const h = 1;\n');
  fs.writeFileSync(path.join(dir, '.dockmaster', 'engine-manifest.json'), `${JSON.stringify({
    name: 'demo-engine', version: '0.0.1', descriptorVersion: 2,
    engine: { code: ['.dockmaster/scripts/', '.dockmaster/hooks/'] },
    project: { config: ['.dockmaster/workflow.json'] },
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), `${JSON.stringify({ version: 1, projectName: 'demo-project', baseBranch: 'main' }, null, 2)}\n`);
  if (skeleton) fs.cpSync(SKELETON, path.join(dir, '.dockmaster', 'templates', 'project-skeleton'), { recursive: true });
  return dir;
}

const lockFile = (dir) => path.join(dir, '.dockmaster', 'engine.lock.json');

test('锁缺失时 init 生成；锁已在时 init 只校验不重签——漂移被点名、留给 refresh-lock', () => {
  const dir = makeHost();
  try {
    const first = runInit(dir, ['init'], '\n');
    assert.equal(first.status, 0, first.out);
    assert.match(first.out, /已生成引擎锁/, '首次落位：锁缺失才生成');
    const signed = fs.readFileSync(lockFile(dir), 'utf8');

    // 引擎面被改动后跑 init：锁必须原样保留（此前会被重签洗白）
    fs.appendFileSync(path.join(dir, '.dockmaster', 'scripts', 'a.mjs'), '// tampered\n');
    const again = runInit(dir, ['init'], '\n');
    assert.equal(again.status, 0, again.out);
    assert.match(again.out, /引擎锁漂移.*未重签/, `应点名漂移且不重签：${again.out}`);
    assert.equal(fs.readFileSync(lockFile(dir), 'utf8'), signed, 'init 不得重签引擎锁');

    const doc = runInit(dir, ['doctor']);
    assert.match(doc.out, /engine\.lock\].*漂移/, 'doctor 应把漂移判红');
    assert.notEqual(doc.status, 0, '漂移下 doctor 非 0');

    const clean = runInit(dir, ['refresh-lock']);
    assert.equal(clean.status, 0, clean.out);
    const doc2 = runInit(dir, ['doctor']);
    assert.match(doc2.out, /engine\.lock\].*一致/, `显式重签后一致：${doc2.out}`);

    // 一致状态下再跑 init：只报一致，不动文件
    const resigned = fs.readFileSync(lockFile(dir), 'utf8');
    const idle = runInit(dir, ['init'], '\n');
    assert.match(idle.out, /引擎锁与引擎文件一致/);
    assert.equal(fs.readFileSync(lockFile(dir), 'utf8'), resigned);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('new 不重签引擎锁：漂移的引擎拷贝接入后 doctor 仍判红', () => {
  const dir = makeHost({ skeleton: true });
  try {
    assert.equal(runInit(dir, ['refresh-lock']).status, 0);
    const signed = fs.readFileSync(lockFile(dir), 'utf8');
    fs.appendFileSync(path.join(dir, '.dockmaster', 'hooks', 'h.mjs'), '// tampered\n');
    const r = runInit(dir, ['new', '--defaults']);
    assert.equal(r.status, 0, r.out);
    assert.equal(fs.readFileSync(lockFile(dir), 'utf8'), signed, 'new 不得把引擎拷贝的漂移洗成新基线');
    assert.match(r.out, /引擎锁漂移.*未重签/, r.out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upgrade：基线取自引擎源的锁（只按目标重算 manifest 哈希），升级后锁与目标一致；源漂移或没有锁则拒绝，且不动目标', () => {
  const src = makeHost();
  const dst = makeHost();
  const drifted = makeHost();
  const lockless = makeHost();
  /** 目录树指纹（不含 .git）：被拒的升级不得改动目标的任何文件。 */
  const treeHash = (dir) => {
    const h = createHash('sha256');
    const walk = (cur, rel) => {
      for (const name of fs.readdirSync(cur).sort()) {
        if (rel === '' && name === '.git') continue;
        const abs = path.join(cur, name);
        const r = rel ? `${rel}/${name}` : name;
        if (fs.statSync(abs).isDirectory()) walk(abs, r);
        else h.update(`${r}\0${fs.readFileSync(abs)}\0`);
      }
    };
    walk(dir, '');
    return h.digest('hex');
  };
  try {
    assert.equal(runInit(src, ['refresh-lock']).status, 0);
    // 目标的 project 段与源不同：合并后的 manifest 是另一份，而锁把 manifest 自身也哈希了
    const dstManifestPath = path.join(dst, '.dockmaster', 'engine-manifest.json');
    const dstManifest = JSON.parse(fs.readFileSync(dstManifestPath, 'utf8'));
    dstManifest.project = { config: ['.dockmaster/workflow.json'], code: ['.dockmaster/project/gate/'] };
    fs.writeFileSync(dstManifestPath, `${JSON.stringify(dstManifest, null, 2)}\n`);

    const up = runInit(dst, ['upgrade', '--from', src]);
    assert.equal(up.status, 0, up.out);
    assert.match(up.out, /基线取自引擎源/);
    const after = JSON.parse(fs.readFileSync(dstManifestPath, 'utf8'));
    assert.deepEqual(after.project, dstManifest.project, 'project 段保留目标自己的');
    assert.deepEqual(after.engine, JSON.parse(fs.readFileSync(path.join(src, '.dockmaster', 'engine-manifest.json'), 'utf8')).engine, '引擎面取源的');
    // 审查 R1 回归：原样照抄源的锁时，manifest 哈希必不同，升级后 doctor 必红
    const v = verifyLock(dst, after);
    assert.equal(v.ok, true, `升级后锁必须与目标一致：missing=${v.missing} changed=${v.changed} extra=${v.extra}`);
    assert.match(runInit(dst, ['doctor']).out, /engine\.lock\].*一致/);
    const srcLock = JSON.parse(fs.readFileSync(lockFile(src), 'utf8'));
    const dstLock = JSON.parse(fs.readFileSync(lockFile(dst), 'utf8'));
    const manifestRel = '.dockmaster/engine-manifest.json';
    const { [manifestRel]: srcMan, ...srcRest } = srcLock.files;
    const { [manifestRel]: dstMan, ...dstRest } = dstLock.files;
    assert.deepEqual(dstRest, srcRest, '文件条目原样取自引擎源');
    assert.notEqual(dstMan, srcMan, 'manifest 的哈希按目标重算');

    // 引擎源改过未重签：拒绝；校验发生在任何写入之前，目标一个字节都不动
    assert.equal(runInit(drifted, ['refresh-lock']).status, 0);
    fs.appendFileSync(path.join(drifted, '.dockmaster', 'scripts', 'a.mjs'), '// unreviewed\n');
    const before = treeHash(dst);
    const bad = runInit(dst, ['upgrade', '--from', drifted]);
    assert.notEqual(bad.status, 0, '源自身漂移必须拒绝');
    assert.match(bad.out, /引擎源自身的锁与引擎文件不一致/);
    assert.equal(treeHash(dst), before, '被拒的升级不得改动目标');

    // 引擎源没有锁：不是完整的发行面，拒绝
    assert.equal(runInit(lockless, ['refresh-lock']).status, 0);
    fs.unlinkSync(lockFile(lockless));
    const noLock = runInit(dst, ['upgrade', '--from', lockless]);
    assert.notEqual(noLock.status, 0, '没有锁的引擎源必须拒绝');
    assert.match(noLock.out, /没有 engine\.lock\.json/);
    assert.equal(treeHash(dst), before);
  } finally {
    for (const d of [src, dst, drifted, lockless]) fs.rmSync(d, { recursive: true, force: true });
  }
});
