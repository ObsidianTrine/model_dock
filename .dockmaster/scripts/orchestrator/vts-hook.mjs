// vts-hook.mjs — 交管瞭望哨的 git hook / 外部事件通道（2026-12-07 P2 触发源接入）。
// 定位：把「仓库里发生的事」变成交管值更簿里的一条守听记录——零长连接（hook 落文件，
// 交管下一 tick 消费），纯增量只照亮不派发（事件是数据不是指令；是否开工单仍归瞭望哨
// 卡通道与人类批示，DeepSeek 注意力哲学：尽可能少占用人类注意力）。
//
// 用法：
//   vts-hook.mjs post-commit                          post-commit hook 入口（记录提交）
//   vts-hook.mjs event --kind ci --detail "..."       通用事件写入（CI 结果 / 外部系统）
//   vts-hook.mjs hook install|uninstall|status        维护 .git/hooks/post-commit 标记块
//
// 事件文件：.dockmaster/state/vts/inbox/event-<kind>-<ts>-<sha8>.json
//   { source:'hook', type, detail, meta, ts } —— VTS 瞭望哨消费后移 processed/ 并写
//   journal（kind=event）+ digest（normal 优先级）。重复投递按文件名唯一化，无去重负担。
//
// hook install 语义：.git/hooks/post-commit 追加「>>> dockmaster-vts <<<」标记块（幂等：
// 已有标记块跳过）；uninstall 只删标记块，hook 其余内容一个不动。本机 .git/hooks 不入库
// ——搬机后重跑 install 即可（与 .claude/settings.json 的 host-sync 同哲学）。

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HOOK_BEGIN = '# >>> dockmaster-vts (auto block, do not edit manually) >>>';
const HOOK_END = '# <<< dockmaster-vts <<<';

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** 仓库根（git hooks 的 cwd 即 worktree 根；兜底 git rev-parse）。 */
function findRoot() {
  try {
    return git(['rev-parse', '--show-toplevel']);
  } catch {
    return process.cwd();
  }
}

/** 组装事件记录（纯函数，测试用）。 */
export function buildEventRecord({ type, detail, meta } = {}) {
  const k = String(type ?? '').trim();
  if (!k) throw new Error('事件 type 必填（如 git_commit / ci_result）');
  return {
    source: 'hook',
    type: k,
    ...(detail ? { detail: String(detail).slice(0, 300) } : {}),
    ...(meta && typeof meta === 'object' && !Array.isArray(meta)
      ? { meta: Object.fromEntries(Object.entries(meta).map(([k2, v]) => [k2, String(v).slice(0, 120)])) }
      : {}),
    ts: new Date().toISOString(),
  };
}

/** 事件落盘（信令通道复用：event-*.json 与 cmd-*.json 同目录不同前缀，交管分通道消费）。 */
export function writeEventFile(repoRoot, record) {
  const paths = (() => {
    // vtsPaths 需要 repoRoot；懒 import 规避 CLI 无关依赖——直接实现同布局
    const base = path.join(repoRoot, '.dockmaster', 'state', 'vts', 'inbox');
    fs.mkdirSync(base, { recursive: true });
    return base;
  })();
  const sha8 = Math.random().toString(16).slice(2, 10);
  const name = `event-${record.type}-${Date.now()}-${sha8}.json`;
  const file = path.join(paths, name);
  fs.writeFileSync(file, JSON.stringify(record, null, 2));
  return file;
}

/** post-commit 事件记录（当前 HEAD hash/分支/标题）。 */
export function buildPostCommitRecord() {
  const hash = git(['log', '-1', '--format=%H']);
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const subject = git(['log', '-1', '--format=%s']);
  return buildEventRecord({ type: 'git_commit', detail: subject, meta: { hash: hash.slice(0, 12), branch } });
}

function hookBlock(repoRoot) {
  const orchHook = path.join(repoRoot, '.dockmaster', 'scripts', 'orchestrator', 'vts-hook.mjs');
  return [HOOK_BEGIN, `node "${orchHook}" post-commit`, HOOK_END, ''].join('\n');
}

/** 安装 post-commit 标记块（幂等：已有块跳过；hook 文件缺省创建并补 shebang）。 */
export function installHook(repoRoot) {
  const hookPath = path.join(repoRoot, '.git', 'hooks', 'post-commit');
  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  let text = '';
  try { text = fs.readFileSync(hookPath, 'utf8'); } catch { text = '#!/bin/sh\n'; }
  if (text.includes(HOOK_BEGIN)) return { ok: true, changed: false, reason: '标记块已存在（幂等跳过）' };
  if (!text.startsWith('#!')) text = '#!/bin/sh\n' + text;
  fs.writeFileSync(hookPath, text.replace(/\n*$/, '\n') + '\n' + hookBlock(repoRoot));
  return { ok: true, changed: true };
}

/** 卸载标记块（其余内容一个不动；无块 = 幂等成功）。 */
export function uninstallHook(repoRoot) {
  const hookPath = path.join(repoRoot, '.git', 'hooks', 'post-commit');
  let text = '';
  try { text = fs.readFileSync(hookPath, 'utf8'); } catch { return { ok: true, changed: false, reason: 'hook 文件不存在' }; }
  if (!text.includes(HOOK_BEGIN)) return { ok: true, changed: false, reason: '标记块不存在' };
  const cleaned = text
    .replace(new RegExp(`\\n?${HOOK_BEGIN.replace(/[()]/g, '\\$&')}[\\s\\S]*?${HOOK_END.replace(/[()]/g, '\\$&')}\\n?`, 'g'), '\n')
    .replace(/\n{3,}/g, '\n\n');
  fs.writeFileSync(hookPath, cleaned);
  return { ok: true, changed: true };
}

/** hook 状态。 */
export function hookStatus(repoRoot) {
  const hookPath = path.join(repoRoot, '.git', 'hooks', 'post-commit');
  let text = '';
  try { text = fs.readFileSync(hookPath, 'utf8'); } catch { return { installed: false, reason: 'hook 文件不存在' }; }
  return { installed: text.includes(HOOK_BEGIN), path: hookPath };
}

/** CLI 入口（git hook / 人 / CI 脚本调用）。 */
export function main(argv = process.argv.slice(2)) {
  const sub = String(argv[0] ?? '');
  const repoRoot = findRoot();
  if (sub === 'hook') {
    const action = String(argv[1] ?? 'status');
    if (action === 'install') {
      const r = installHook(repoRoot);
      console.log(`${r.changed ? '✓' : '·'} post-commit hook：${r.reason ?? (r.changed ? '已安装标记块' : '')}`);
      return 0;
    }
    if (action === 'uninstall') {
      const r = uninstallHook(repoRoot);
      console.log(`${r.changed ? '✓' : '·'} post-commit hook：${r.reason ?? (r.changed ? '标记块已移除' : '')}`);
      return 0;
    }
    const st = hookStatus(repoRoot);
    console.log(`post-commit hook：${st.installed ? '已安装（交管瞭望哨在线）' : '未安装'}${st.path ? `（${st.path}）` : ''}`);
    return 0;
  }
  if (sub === 'post-commit') {
    const rec = buildPostCommitRecord();
    const f = writeEventFile(repoRoot, rec);
    console.log(`📡 交管事件已投递：${path.basename(f)}（${rec.type} ${rec.meta?.hash ?? ''}）`);
    return 0;
  }
  if (sub === 'event') {
    const get = (k) => {
      const i = argv.indexOf(`--${k}`);
      return i >= 0 ? argv[i + 1] : undefined;
    };
    const meta = {};
    const metaIdx = argv.indexOf('--meta');
    if (metaIdx >= 0 && argv[metaIdx + 1]) {
      for (const pair of String(argv[metaIdx + 1]).split(',')) {
        const [k, ...rest] = pair.split('=');
        if (k && rest.length) meta[k.trim()] = rest.join('=');
      }
    }
    const rec = buildEventRecord({ type: get('kind'), detail: get('detail'), meta });
    const f = writeEventFile(repoRoot, rec);
    console.log(`📡 交管事件已投递：${path.basename(f)}（${rec.type}）`);
    return 0;
  }
  console.error('用法：vts-hook.mjs post-commit | event --kind <kind> [--detail "..."] [--meta k=v,k2=v2] | hook install|uninstall|status');
  return 1;
}

/** 直跑判定：本文件被 node 直接执行（而非被 import）时进 CLI。 */
function isMain() {
  try {
    return import.meta.url === pathToFileURL(process.argv[1] ?? '').href;
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exit(main());
}
