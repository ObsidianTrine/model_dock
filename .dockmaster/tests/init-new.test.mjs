// init.mjs `new` 子命令端到端：新项目接入四步闭环 / 母仓保护 / 外来配置提示。
// init.mjs 顶层即执行 main()，无法进程内 import——统一 spawn 子进程，cwd 指向临时宿主仓。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INIT = path.resolve(HERE, '..', 'scripts', 'init.mjs');
const SKELETON = path.resolve(HERE, '..', 'templates', 'project-skeleton');

/** 造一个「刚拷完 .dockmaster/ 的宿主仓」：git 仓 + 骨架 + 母仓风味的项目面/运行期残留。 */
function makeHostRepo({ workflow = { version: 1, projectName: 'dockmaster', baseBranch: 'develop' } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-new-'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  fs.mkdirSync(path.join(dir, '.dockmaster', 'templates'), { recursive: true });
  fs.cpSync(SKELETON, path.join(dir, '.dockmaster', 'templates', 'project-skeleton'), { recursive: true });
  // 母仓风味残留：外来 workflow.json + 项目面旧物 + 运行期垃圾
  fs.mkdirSync(path.join(dir, '.dockmaster', 'project'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), `${JSON.stringify(workflow, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, '.dockmaster', 'project', 'goals.md'), '# 母仓目标（应被骨架替换）\n');
  fs.mkdirSync(path.join(dir, '.dockmaster', 'state', 'queue'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.dockmaster', 'state', 'queue', 'old-task.json'), '{}');
  fs.mkdirSync(path.join(dir, '.dockmaster', 'worktrees', 'stale-wt'), { recursive: true });
  return dir;
}

function rmRf(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('new --defaults：四步闭环（项目面重置 / 清运行期 / 重建配置 / 投影）', () => {
  const dir = makeHostRepo();
  try {
    const r = spawnSync(process.execPath, [INIT, 'new', '--defaults'], { cwd: dir, encoding: 'utf8' });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    assert.equal(r.status, 0, `new 应成功：${out.slice(-800)}`);

    // ① 项目面被骨架替换（母仓 goals 占位不在了）
    const goals = fs.readFileSync(path.join(dir, '.dockmaster', 'project', 'goals.md'), 'utf8');
    assert.ok(goals.includes('目标罗盘'), 'goals.md 应来自骨架');
    assert.ok(!goals.includes('母仓目标'), '母仓项目面内容应被移除');
    assert.ok(fs.existsSync(path.join(dir, '.dockmaster', 'project', 'gate', 'test-gate.mjs')), '骨架 gate 应落盘');

    // ② 运行期清空
    assert.deepEqual(fs.readdirSync(path.join(dir, '.dockmaster', 'state')), [], 'state/ 应清空');
    assert.deepEqual(fs.readdirSync(path.join(dir, '.dockmaster', 'worktrees')), [], 'worktrees/ 应清空');

    // ③ workflow.json 按目录名重建（母仓 projectName=dockmaster 不再继承）
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, '.dockmaster', 'workflow.json'), 'utf8'));
    assert.equal(cfg.projectName, path.basename(dir));
    assert.deepEqual(cfg.onboardingDocs, ['AGENTS.md']);
    assert.ok(cfg.engineGuard && Array.isArray(cfg.engineGuard.bannedLiterals), 'engineGuard 应派生');

    // ④ 宿主面：AGENTS.md 骨架 + 引擎技能投影（源是真引擎 skills/）
    assert.ok(fs.existsSync(path.join(dir, 'AGENTS.md')), 'AGENTS.md 骨架应生成');
    assert.ok(fs.existsSync(path.join(dir, '.agents', 'skills', 'dockmaster', 'SKILL.md')), '.agents 技能投影应落盘');
    assert.ok(fs.existsSync(path.join(dir, '.claude', 'skills', 'dockmaster', 'SKILL.md')), '.claude 技能投影应落盘');
    assert.ok(out.includes('新项目接入完成'), `应有收尾提示：${out.slice(-300)}`);
  } finally {
    rmRf(dir);
  }
});

test('new：在引擎母仓目录里跑会被拒（自举项目面保护）', () => {
  // 封闭式：fakeMother 自己 git init——findRepoRoot 经 git rev-parse 锚定到临时仓
  // （basename=dockmaster），守卫在 cmdNew 最前触发并退出 1。
  // 不依赖「脚本所属 checkout 恰好叫 Dockmaster」：在 worktree / 宿主仓跑测试时，
  // 非 git 目录会让 repoRoot 回落到真实 checkout，守卫不触发，new --defaults 会真的执行。
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-guard-'));
  const fakeMother = path.join(outer, 'dockmaster');
  fs.mkdirSync(path.join(fakeMother, '.dockmaster'), { recursive: true }); // 过 main() 的引擎存在性检查
  spawnSync('git', ['init', '-q'], { cwd: fakeMother });
  try {
    const r = spawnSync(process.execPath, [INIT, 'new', '--defaults'], { cwd: fakeMother, encoding: 'utf8' });
    assert.notEqual(r.status, 0, '母仓目录跑 new 应失败');
    assert.ok(`${r.stderr ?? ''}`.includes('母仓'), `应给母仓保护文案：${r.stderr ?? ''}`);
    assert.ok(!fs.existsSync(path.join(fakeMother, '.dockmaster', 'project')), '守卫必须先于任何写盘触发');
  } finally {
    rmRf(outer);
  }
});

test('init：外来配置（projectName ≠ 目录名）提示改用 new，且不改动配置', () => {
  const dir = makeHostRepo({ workflow: { version: 1, projectName: 'acme', baseBranch: 'main' } });
  try {
    const r = spawnSync(process.execPath, [INIT], { cwd: dir, encoding: 'utf8', input: '' });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    assert.equal(r.status, 0, `init 应成功：${out.slice(-800)}`);
    assert.ok(out.includes('init.mjs new'), '应提示 new 入口');
    assert.ok(out.includes('acme'), '应点出外来项目名');
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, '.dockmaster', 'workflow.json'), 'utf8'));
    assert.equal(cfg.projectName, 'acme', '已有配置必须原样保留');
    // 技能投影仍应发生（宿主扫描位不依赖 workflow.json）
    assert.ok(fs.existsSync(path.join(dir, '.agents', 'skills', 'dockmaster', 'SKILL.md')));
  } finally {
    rmRf(dir);
  }
});

test('new --defaults：宿主只有 main 分支——配置缺省 develop 且集成分支自动创建', () => {
  const dir = makeHostRepo();
  try {
    // 初始提交落在 main（symbolic-ref 定死，不赌各版 git 的 init 缺省名）——模拟「只有 main 的新项目」
    spawnSync('git', ['config', 'user.email', 'host@local'], { cwd: dir });
    spawnSync('git', ['config', 'user.name', 'host'], { cwd: dir });
    spawnSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'README.md'), '# host\n');
    spawnSync('git', ['add', '-A'], { cwd: dir });
    spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });

    const r = spawnSync(process.execPath, [INIT, 'new', '--defaults'], { cwd: dir, encoding: 'utf8' });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    assert.equal(r.status, 0, `new 应成功：${out.slice(-800)}`);

    const cfg = JSON.parse(fs.readFileSync(path.join(dir, '.dockmaster', 'workflow.json'), 'utf8'));
    assert.equal(cfg.baseBranch, 'develop', '新配置缺省基准应为 develop（不是当前分支 main）');
    assert.equal(
      spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/develop'], { cwd: dir, stdio: 'ignore' }).status,
      0,
      '集成分支 develop 应已自动创建',
    );
    assert.equal(
      spawnSync('git', ['rev-parse', 'develop'], { cwd: dir, encoding: 'utf8' }).stdout.trim(),
      spawnSync('git', ['rev-parse', 'main'], { cwd: dir, encoding: 'utf8' }).stdout.trim(),
      'develop 应自 main 创建（同 tip）',
    );
    assert.equal(
      spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim(),
      'develop',
      '主检出应切到 develop',
    );
  } finally {
    rmRf(dir);
  }
});

test('new --defaults：空宿主仓（无提交）——HEAD 指向 develop，首次提交即落集成分支', () => {
  const dir = makeHostRepo();
  try {
    spawnSync('git', ['config', 'user.email', 'host@local'], { cwd: dir });
    spawnSync('git', ['config', 'user.name', 'host'], { cwd: dir });
    spawnSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: dir });

    const r = spawnSync(process.execPath, [INIT, 'new', '--defaults'], { cwd: dir, encoding: 'utf8' });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    assert.equal(r.status, 0, `new 应成功：${out.slice(-800)}`);

    const cfg = JSON.parse(fs.readFileSync(path.join(dir, '.dockmaster', 'workflow.json'), 'utf8'));
    assert.equal(cfg.baseBranch, 'develop', '新配置缺省基准应为 develop');
    assert.equal(
      spawnSync('git', ['symbolic-ref', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim(),
      'refs/heads/develop',
      '空仓库应把 unborn HEAD 指到 develop',
    );
    // 首次提交直接落在集成分支上
    fs.writeFileSync(path.join(dir, 'first.txt'), 'first\n');
    spawnSync('git', ['add', '-A'], { cwd: dir });
    spawnSync('git', ['commit', '-q', '-m', 'first'], { cwd: dir });
    assert.equal(
      spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim(),
      'develop',
      '首次提交应落在 develop',
    );
  } finally {
    rmRf(dir);
  }
});
