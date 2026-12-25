// tests/helpers/port.mjs — 临时港夹具：mkdtemp 临时 git 仓 + 整目录拷贝 .dockmaster/scripts + 最小
// workflow.json。feature-branch 整合核心 / 合并队列 / 合并列车 / 编排器闭环的真实 git 拓扑
// 测试共用——不碰真实队列、真实 worktree，全部产物随临时港删除。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export function gitIn(dir, args) {
  return spawnSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).stdout.trim();
}

export function gitOk(dir, args) {
  return spawnSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).status === 0;
}

/**
 * 建临时港。opts.workflow 合并进 .dockmaster/workflow.json；opts.files 是初始提交额外带的文件
 * （相对路径 → 内容）；opts.testCmd 缺省是门禁桩 `node ../../../gate.cjs`（见 writeGate）。
 * opts.initialBranch 初始分支名（symbolic-ref 定死，不赌各版 git 的 init 缺省名；缺省 develop；
 * 想模拟「只有 main 的新宿主」配 'main' + workflow.baseBranch: undefined 去掉配置键）。
 * autoApprove 缺省关：卡落 awaiting-human 时 run 子进程会拉起一个 detached 的超时 sweep
 * （先睡满拍板窗口再扫）——测试不关心它，而它会在港被删掉之后醒来重建 .dockmaster/state，
 * 在 TMPDIR 里留下空壳。要测 sweep 的用例自己开（workflow.autoApprove = { enabled: true }）。
 */
export function makePort({ workflow = {}, files = {}, initialBranch = 'develop' } = {}) {
  const port = fs.mkdtempSync(path.join(os.tmpdir(), 'port-'));
  gitIn(port, ['init']);
  gitIn(port, ['symbolic-ref', 'HEAD', `refs/heads/${initialBranch}`]);
  gitIn(port, ['config', 'user.email', 'port@local']);
  gitIn(port, ['config', 'user.name', 'port-test']);
  fs.mkdirSync(path.join(port, '.dockmaster'), { recursive: true });
  fs.cpSync(path.join(REPO, '.dockmaster', 'scripts'), path.join(port, '.dockmaster', 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(port, '.dockmaster', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(port, '.dockmaster', 'workflows', 'feature-branch.md'), '# feature-branch（测试桩）\n\n临时港占位 playbook。\n');
  fs.writeFileSync(
    path.join(port, '.dockmaster', 'workflow.json'),
    JSON.stringify({ baseBranch: 'develop', productionBranch: 'main', testCmd: 'node ../../../gate.cjs', autoApprove: { enabled: false }, ...workflow }),
  );
  fs.writeFileSync(path.join(port, '.gitignore'), '.dockmaster/worktrees/\n.dockmaster/state/\nNOTES.md\n');
  fs.writeFileSync(path.join(port, 'AGENTS.md'), '# 临时港 AGENTS\n\n最小约定：仅用于测试。\n');
  fs.writeFileSync(path.join(port, 'package.json'), JSON.stringify({ name: 'port', version: '0.0.0', private: true }));
  fs.writeFileSync(path.join(port, 'README.md'), '# port\n');
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(port, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  writeGate(port);
  gitIn(port, ['add', '-A']);
  gitIn(port, ['commit', '-q', '-m', 'init']);
  return port;
}

/**
 * 门禁桩 gate.cjs（testCmd 在 worktree 内以 `node ../../../gate.cjs` 调用，临时集成分支同深度）：
 *   - gate-runs.txt：每跑一次追加一行（验证「一批一次门禁」「快捷路径不重跑」）；
 *   - 验证期间发现 .finish.lock 存在 → gate-lock-violations.txt 记一笔并以 3 退出
 *     （锁外验证的硬断言：整合测试窗口内不得持有整合锁；gate-allow-lock.flag 存在时放行——
 *     「复查连续失效回落锁内全量」那条路径本就持锁验证）；
 *   - 港口根下的开关注入：gate-fail.flag 直接失败；gate-fail-once.flag 让下一次门禁红一次
 *     （用后即焚——「这次红了、worker 修过就绿」的整合验证失败桩）；
 *   - 基准推进（模拟「门禁之后、整合之前别的任务先合入」，在主检出提交一笔）：gate-advance.flag
 *     推进一次即止；gate-advance-in.txt 写若干 worktree 目录名，门禁在其中跑过就推进（只动点名
 *     的那几张）；gate-advance-left.txt 写一个次数，此后每跑一次推进一次直到用完（不限 worktree
 *     ——「复查连续失效」的重试 / 回落路径用）；
 *   - gate-fail-when-both.txt 写两个相对 worktree 的文件名，同时存在即失败（「两绿合红」的语义
 *     冲突桩）；gate-require.txt 写若干相对 worktree 的文件名，缺任一即失败（「批验现场要先跑
 *     setupCmd」用）；gate-remove-during-batch.txt 写若干任务 id，门禁在批验现场
 *     （.merge-queue）跑时把它们的 worktree 与分支删掉（「验证期间被别处合并并清理」）；
 *     gate-plant-lock.flag 让这一轮门禁结束时在 worktrees/ 下落一把别人的活锁（「验证期间
 *     别的 finish 先拿到整合锁」——整合方等锁超时 die 的路径用）；gate-steal-batch.flag 让这一轮
 *     批验收尾时把批验现场锁换成别人（心跳陈旧）并把现场换成另一棵树（「等整合锁期间现场锁被
 *     接管」的路径用）；
 *   - gate-slow.flag 让门禁慢 1.5s（撑开并发窗口）。
 */
export function writeGate(port) {
  fs.writeFileSync(
    path.join(port, 'gate.cjs'),
    [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const { execFileSync } = require('node:child_process');",
      "const wt = process.cwd();",
      "const root = path.resolve(wt, '..', '..', '..');",
      "fs.appendFileSync(path.join(root, 'gate-runs.txt'), `${path.basename(wt)}\\n`);",
      "const flag = (n) => fs.existsSync(path.join(root, n));",
      "const lines = (n) => (fs.existsSync(path.join(root, n)) ? fs.readFileSync(path.join(root, n), 'utf8').split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean) : []);",
      "if (fs.existsSync(path.join(wt, '..', '.finish.lock')) && !flag('gate-allow-lock.flag')) {",
      "  fs.appendFileSync(path.join(root, 'gate-lock-violations.txt'), 'lock held during verification\\n');",
      "  process.exit(3);",
      "}",
      "if (flag('gate-fail.flag')) process.exit(1);",
      "if (flag('gate-fail-once.flag')) {",
      "  fs.rmSync(path.join(root, 'gate-fail-once.flag'));",
      "  console.log('gate: injected one-shot failure');",
      "  process.exit(1);",
      " }",
      "for (const f of lines('gate-require.txt')) {",
      "  if (!fs.existsSync(path.join(wt, f))) {",
      "    console.log(`gate: missing ${f} (setupCmd not run in this worktree?)`);",
      "    process.exit(2);",
      "  }",
      "}",
      "if (path.basename(wt) === '.merge-queue') {",
      "  for (const id of lines('gate-remove-during-batch.txt')) {",
      "    try {",
      "      const blocks = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: root, encoding: 'utf8' }).split('\\n\\n');",
      "      const hit = blocks.find((b) => b.split('\\n').some((l) => l === `worktree ${path.join(root, '.dockmaster', 'worktrees', id)}`));",
      "      if (!hit) continue; // 已被清理",
      "      const wtPath = hit.split('\\n').find((l) => l.startsWith('worktree ')).slice('worktree '.length);",
      "      const branch = (hit.split('\\n').find((l) => l.startsWith('branch ')) ?? '').slice('branch refs/heads/'.length);",
      "      if (branch) execFileSync('git', ['worktree', 'remove', '--force', wtPath], { cwd: root, stdio: 'pipe' });",
      "      if (branch) execFileSync('git', ['branch', '-D', branch], { cwd: root, stdio: 'pipe' });",
      "    } catch { /* 尽力而为：调用方按「分支已不在」处置 */ }",
      "  }",
      "}",
      "const advancers = lines('gate-advance-in.txt');",
      "const sleepMs = (n) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, n);",
      "let left = 0;",
      "try { left = Number.parseInt(fs.readFileSync(path.join(root, 'gate-advance-left.txt'), 'utf8').trim(), 10) || 0; } catch { left = 0; }",
      "if (flag('gate-advance.flag') || advancers.includes(path.basename(wt)) || left > 0) {",
      "  fs.rmSync(path.join(root, 'gate-advance.flag'), { force: true });",
      "  if (left > 0) fs.writeFileSync(path.join(root, 'gate-advance-left.txt'), String(left - 1));",
      "  // 并发 gate、别的整合方会同时往主检出写（撞 index.lock / 撞上进行中的合并 / 重负载下 git 变慢）：",
      "  // 等主检出空出来再提交，退避重试",
      "  let busyWaits = 0; // 等主检出空出来的次数（单独计，不占提交失败的重试预算）",
      "  let failures = 0;",
      "  const busy = () => fs.existsSync(path.join(root, '.git', 'index.lock')) || fs.existsSync(path.join(root, '.git', 'MERGE_HEAD'));",
      "  for (;;) {",
      "    if (busy()) {",
      "      if (busyWaits >= 600) throw new Error('gate: main checkout stays busy');",
      "      busyWaits += 1;",
      "      sleepMs(100);",
      "      continue;",
      "    }",
      "    try {",
      "      fs.writeFileSync(path.join(root, 'upstream.txt'), `upstream ${Date.now()}\\n`);",
      "      execFileSync('git', ['add', 'upstream.txt'], { cwd: root, stdio: 'pipe' });", // 只提交这一笔：计数文件保持未跟踪，主检出不脏
      "      execFileSync('git', ['commit', '-q', '-m', 'upstream change'], { cwd: root, stdio: 'pipe' });",
      "      break;",
      "    } catch (e) {",
      "      failures += 1;",
      "      if (failures >= 200) throw e;",
      "      sleepMs(100);",
      "    }",
      "  }",
      "}",
      // 批验结束时在 worktrees/ 下落一把「别人的活锁」（心跳新鲜）：模拟「验证期间别的 finish 先拿到锁」
      "if (flag('gate-plant-lock.flag')) {",
      "  fs.rmSync(path.join(root, 'gate-plant-lock.flag'), { force: true });",
      "  fs.writeFileSync(path.join(wt, '..', '.finish.lock'), JSON.stringify({ pid: 999999, task: 'other', time: new Date().toISOString(), beat: Date.now() }));",
      "}",
      // 批验收尾时模拟「现场锁被别的批接管」：锁文件换成别人（心跳已陈旧，方便原批重新拿回），现场换成另一棵树
      "if (path.basename(wt) === '.merge-queue' && flag('gate-steal-batch.flag')) {",
      "  fs.rmSync(path.join(root, 'gate-steal-batch.flag'), { force: true });",
      "  fs.writeFileSync(path.join(wt, '..', '.batch.lock'), JSON.stringify({ pid: 999999, task: 'other-batch', time: new Date().toISOString(), beat: Date.now() - 120000 }));",
      "  try { execFileSync('git', ['reset', '--hard', 'HEAD~1'], { cwd: wt, stdio: 'pipe' }); } catch { /* 尽力而为 */ }",
      "}",
      "const both = lines('gate-fail-when-both.txt');",
      "if (both.length >= 2 && both.every((n) => fs.existsSync(path.join(wt, n)))) process.exit(1);",
      "if (flag('gate-slow.flag')) sleepMs(1500);",
      '',
    ].join('\n'),
  );
}

/** 港口根下的文件行数（0 = 不存在）：门禁桩计数用。 */
export function portLines(port, name) {
  try {
    return fs.readFileSync(path.join(port, name), 'utf8').split('\n').filter((l) => l.trim()).length;
  } catch {
    return 0;
  }
}

export function portFlag(port, name, on) {
  const p = path.join(port, name);
  if (on) fs.writeFileSync(p, '');
  else fs.rmSync(p, { force: true });
}

/** 跑临时港里的 feature-branch.mjs（继承本进程 env，再叠加 extra）。返回 { status, out }。 */
export function runFb(port, args, extraEnv = {}) {
  const r = spawnSync(process.execPath, [path.join(port, '.dockmaster', 'scripts', 'feature-branch.mjs'), ...args], {
    cwd: port,
    encoding: 'utf8',
    env: { ...process.env, FINISH_LOCK_WAIT_SECONDS: '10', FINISH_COLLISION_POLL_MS: '100', ...extraEnv },
  });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

/** start 一个任务并在 worktree 内提交一个文件（只提交产出文件，NOTES.md 保持未跟踪）。 */
export function startAndCommit(port, id, fileName, content = `content of ${id}\n`) {
  const started = runFb(port, ['start', id]);
  if (started.status !== 0) throw new Error(`start ${id} failed:\n${started.out}`);
  const wt = path.join(port, '.dockmaster', 'worktrees', id);
  const abs = path.join(wt, fileName);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  gitIn(wt, ['add', fileName]);
  gitIn(wt, ['commit', '-q', '-m', `feat: ${id}`]);
  return wt;
}

/** 在主检出（基准分支 develop）上提交一个文件，模拟「别的任务先合并了」。 */
export function commitOnBase(port, fileName, content) {
  const abs = path.join(port, fileName);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  gitIn(port, ['add', '-A']);
  gitIn(port, ['commit', '-q', '-m', `base: ${fileName}`]);
}

/**
 * 只把一个文件提交到基准分支（主检出）——「别的任务先合入」的最小模拟。与 commitOnBase 的
 * add -A 不同：不吞港口根下的计数文件（gate-runs.txt 等）与卡源文件，主检出保持干净。
 * content 为 null 表示删除该文件。
 */
export function commitFileOnBase(port, fileName, content) {
  const abs = path.join(port, fileName);
  if (content === null) {
    gitIn(port, ['rm', '-q', '--', fileName]);
  } else {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    gitIn(port, ['add', '--', fileName]);
  }
  gitIn(port, ['commit', '-q', '-m', `base: ${fileName}`]);
}

/**
 * 删临时港。个别子进程（detached 的 digest flush 等）可能在删的过程中又往港里写：退避重试几次，
 * 仍删不掉就留给系统回收（不吞掉错误之外的东西，也不让测试因此失败）。
 */
export function cleanupPort(port) {
  for (let i = 0; ; i++) {
    try {
      fs.rmSync(port, { recursive: true, force: true });
      return;
    } catch {
      if (i >= 4) return; // Windows 偶发占用 / 残留进程续写：临时目录由系统回收
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (i + 1));
    }
  }
}

/** 读任务事件账（.dockmaster/state/logs/<id>/events.jsonl）并解析成对象数组。 */
export function readEventsOf(port, id) {
  try {
    return fs.readFileSync(path.join(port, '.dockmaster', 'state', 'logs', id, 'events.jsonl'), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

/** 跑临时港里的 orchestrator.mjs（继承本进程 env，再叠加 extra）。返回 { status, out }。 */
export function runOrch(port, args, extraEnv = {}) {
  const r = spawnSync(process.execPath, [path.join(port, '.dockmaster', 'scripts', 'orchestrator.mjs'), ...args], {
    cwd: port,
    encoding: 'utf8',
    timeout: extraEnv.__timeout ?? 240_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, FINISH_LOCK_WAIT_SECONDS: '10', FINISH_COLLISION_POLL_MS: '100', ...extraEnv },
  });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

/**
 * 提交一张合成卡到临时港队列（pending/）。hints 是字符串或数组（每项可用 | 再拆）。
 * mock worker（带 ORCH_MOCK_DELAY_MS 时）按任务 id 写 docs/notes-<id>.md——声明面写准它，
 * 既不过纯度门，又让各卡声明面互不相交。缺省 gate=L0（文档改动自动合并）。
 */
export function submitCard(port, { id, hints, gate = 'L0', priority = 'normal', extra = [], goal = '并发整合回归卡：验证港口闭环与合并列车自身健康，本卡无真实改动价值。' }) {
  const list = [hints].flat(2).flatMap((h) => String(h).split('|'));
  const file = path.join(port, `${id}.md`);
  fs.writeFileSync(
    file,
    [
      '---',
      `id: ${id}`,
      'type: docs',
      `priority: ${priority}`,
      `created_at: ${new Date().toISOString()}`,
      'created_by: human',
      'files_hint:',
      ...list.map((h) => `  - ${h}`),
      'workflows:',
      '  - feature-branch',
      `gate: ${gate}`,
      ...extra,
      '---',
      '',
      '# 目标',
      goal,
      '',
      '# 验收标准',
      `- node .dockmaster/scripts/orchestrator.mjs run ${id} --backend mock 退出码 0，卡应当落 merged（文档改动，自动合并）`,
      '',
    ].join('\n'),
  );
  const r = runOrch(port, ['submit', file]);
  if (r.status !== 0) throw new Error(`submit ${id} failed:\n${r.out}`);
  return r;
}

export const CARD_STATES = ['pending', 'running', 'reviewing', 'awaiting-human', 'merged', 'failed', 'blocked'];

/** 任务卡当前所在的状态目录名；不在队列返回 null。 */
export function cardState(port, id) {
  return CARD_STATES.find((s) => fs.existsSync(path.join(port, '.dockmaster', 'state', 'queue', s, `${id}.md`))) ?? null;
}

/**
 * 认领一张卡并（可选）在它的 worktree 里落一笔改动——模拟「交互 agent 经 feature-branch
 * start 认领、正在里面干活」的在途任务。content 为 null 只认领；commit 为 false 留作未提交改动。
 */
export function claimCard(port, id, fileName, content = null, { commit = true } = {}) {
  const started = runFb(port, ['start', id]);
  if (started.status !== 0) throw new Error(`start ${id} failed:\n${started.out}`);
  if (content === null) return;
  const wt = path.join(port, '.dockmaster', 'worktrees', id);
  const abs = path.join(wt, fileName);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  if (commit) {
    gitIn(wt, ['add', fileName]);
    gitIn(wt, ['commit', '-q', '-m', `feat: ${id}`]);
  }
}
