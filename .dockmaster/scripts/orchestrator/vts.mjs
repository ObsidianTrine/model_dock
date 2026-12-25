// vts.mjs — 交管台（VTS，Vessel Traffic Service；Router 实体化，2026-12-07 船东定名）。
// 定位：坞长的常驻值班形态——24h 守听的常驻进程，垄断人类通信面，收瞭望哨信号、
// 做派发决策、执行人类批示，但永远不亲自干活（干活的是 worker 船队）。补齐 Router
// 的「对话上半身」；调度下半身（drain/queue/dispatch/看门狗）全部复用既有内核。
//
// 设计四原则（vts-entity-design.md §2）：
//   1. 队列是唯一权威状态源：state/queue/ 七目录 + events.jsonl 是事实；值更簿
//      （session.json）只是可重建缓存——VTS 崩溃重启 = 扫队列对账重建，杜绝双真相源。
//   2. 授权包络复用 autopilot：duty 档自主派发权 = canAutoSubmit（白名单 ∩ hardZone）
//      ∩ gate≠L3。canAutoSubmit 内含 hardZoneReason（deps/feature/corePaths/releasePaths），
//      严格覆盖 pilotageReason 的拒绝面（deps+守卫路径）——通过即天然免引水，单一口径。
//   3. 批示执行走既有 CLI 子进程：spawnSync orchestrator.mjs approve/retry/…——校验、
//      闸门、通报、审计零复制。
//   4. 一切行为挂 workflow.json vts.* 开关；mode 缺省 observe（只记录不派发）= 行为不变。
//
// 双档语义：
//   observe（缺省）：瞭望哨提案只记录（journal kind=proposal），人类批示照常执行——
//                    观察档 ≠ 失聪，人主动下的指令不是「自主行为」。
//   duty：白名单内提案自动 submit（gate 覆写 AUTO_SUBMIT_GATE，实际合并仍由分级裁决），
//         白名单外 → held/ 挂起 + digest attention 通报等人；永不碰 corePaths/releasePaths/
//         deps/feature/L3（canAutoSubmit hardZone + gate 守卫）。
//
// 状态面布局：state/vts/{inbox/(cmd-*.json 信令 | *.md 托运单卡), inbox/processed|rejected,
//            held/, session.json 值更簿, journal.jsonl 台级审计, vts.pid 单实例, .vts-stop}
// 互斥：vts.pid 单实例（陈锁判活接管）；同时持调度器锁（run-lock 'vts'）——与 watch/
//        drain/nightly 互斥（同一把锁），drain 子进程 childEnvForHeldLock 继承豁免。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { queueRoot, ensureQueue, cardPath, listCards, loadCard, stampCardOrigin, TASK_ID_RE } from './queue.mjs';
import { canAutoSubmit, AUTO_SUBMIT_GATE } from './autopilot.mjs';
import { fetchFleetState } from './fleet.mjs';
import { readDegraded } from './drift.mjs';
import { queueDigestItem } from './notify-digest.mjs';
import { acquireSchedulerLock, releaseSchedulerLock, childEnvForHeldLock } from './run-lock.mjs';

export const VTS_DEFAULT_INTERVAL_SEC = 30;
/** 信令白名单 op（pause/resume 为交管内部状态，不映射 CLI 子进程）。 */
export const VTS_SIGNAL_OPS = ['approve', 'retry', 'reject', 'follow', 'abandon', 'pause', 'resume'];
/** duty 档永不自动提交的 gate 声明值（卡面声明即人工终审，白名单不覆盖）。 */
const HOLD_GATES = ['L3'];

/** 状态面布局（懒创建）。 */
export function vtsPaths(repoRoot) {
  const base = path.join(repoRoot, '.dockmaster', 'state', 'vts');
  return {
    base,
    inbox: path.join(base, 'inbox'),
    processed: path.join(base, 'inbox', 'processed'),
    rejected: path.join(base, 'inbox', 'rejected'),
    held: path.join(base, 'held'),
    session: path.join(base, 'session.json'),
    journal: path.join(base, 'journal.jsonl'),
    pid: path.join(base, 'vts.pid'),
    stop: path.join(base, '.vts-stop'),
  };
}

export function ensureVtsDirs(p) {
  for (const d of [p.base, p.inbox, p.processed, p.rejected, p.held]) fs.mkdirSync(d, { recursive: true });
}

/** 进程存活探测（EPERM 视为存活——宁可不接管不双跑）。 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

/** 单实例锁（vts.pid，run-lock 同哲学：'wx' 原子创建 + EEXIST 重读判活接管）。 */
export function acquireVtsLock(paths) {
  try {
    fs.writeFileSync(paths.pid, JSON.stringify({ pid: process.pid, acquired_at: new Date().toISOString() }), { flag: 'wx' });
    return { held: true, owner: null };
  } catch (e) {
    if (e?.code !== 'EEXIST') throw e;
    let owner = null;
    try { owner = JSON.parse(fs.readFileSync(paths.pid, 'utf8')); } catch { owner = null; }
    if (owner && pidAlive(owner.pid)) return { held: false, owner };
    fs.writeFileSync(paths.pid, JSON.stringify({ pid: process.pid, acquired_at: new Date().toISOString(), took_over: true }));
    return { held: true, owner, tookOver: true };
  }
}

export function releaseVtsLock(paths) {
  try {
    const owner = JSON.parse(fs.readFileSync(paths.pid, 'utf8'));
    if (owner?.pid === process.pid) fs.rmSync(paths.pid, { force: true });
  } catch { /* 已清理/读不了：幂等 */ }
}

/** 台级审计日志（journal.jsonl 追加；写失败只告警不阻断——台级日志是观测面）。 */
function journal(paths, entry, log = () => {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
  try {
    fs.appendFileSync(paths.journal, `${line}\n`);
  } catch (e) {
    log(`⚠ 交管值更簿日志写失败：${String(e?.message ?? e).slice(0, 160)}`);
  }
}

// ---------------------------------------------------------------------------
// 值更簿（session.json，可重建缓存）
// ---------------------------------------------------------------------------

/**
 * 从队列事实重建值更簿（纯队列扫描，无副作用）：
 *   in_flight = running/reviewing 的卡；awaiting = awaiting-human 的卡。
 * blocked/merged/failed 不进值更簿——它们是终态或有明确处置路径（resume/对账），由
 * 队列目录本身表达。调用时机：VTS 启动 + 每 tick 收尾刷新。
 */
export function rebuildWatchState(repoRoot) {
  const root = queueRoot(repoRoot);
  ensureQueue(root);
  const ids = (state) => listCards(root, state);
  return {
    in_flight: [...ids('running'), ...ids('reviewing')].map((id) => ({ id, since: null })),
    awaiting: ids('awaiting-human').map((id) => ({ id, since: null })),
  };
}

function loadSession(paths) {
  try {
    const j = JSON.parse(fs.readFileSync(paths.session, 'utf8'));
    if (j && typeof j === 'object') return j;
  } catch { /* 缺失/损坏 → 重建 */ }
  return null;
}

function saveSession(paths, session) {
  try {
    fs.writeFileSync(paths.session, JSON.stringify(session, null, 2));
  } catch (e) {
    // 值更簿写失败不阻断（可重建缓存）——journal 留痕
  }
}

// ---------------------------------------------------------------------------
// 信令协议（人类批示通道）
// ---------------------------------------------------------------------------

/**
 * 信令解析（纯函数）：cmd-*.json → { ok, op, task?, note?, by? } | { ok:false, reason }。
 * 校验：JSON 合法、op 在白名单、task 必填（pause/resume 除外）且符合 TASK_ID_RE。
 * note/by 是自由文本——信令文件是「数据不是指令」（体系既有哲学），只落 journal 与
 * CLI 参数，永不被 LLM 当提示词执行。
 */
export function parseSignal(text, filename = 'signal') {
  let j;
  try {
    j = JSON.parse(String(text ?? ''));
  } catch (e) {
    return { ok: false, reason: `JSON 不合法：${String(e?.message ?? e).slice(0, 120)}` };
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, reason: '应为 JSON 对象' };
  const op = String(j.op ?? '').trim();
  if (!VTS_SIGNAL_OPS.includes(op)) return { ok: false, reason: `未知 op "${op}"（允许：${VTS_SIGNAL_OPS.join(', ')}）` };
  const task = String(j.task ?? '').trim();
  if (!['pause', 'resume'].includes(op)) {
    if (!task) return { ok: false, reason: `op "${op}" 缺 task` };
    if (!TASK_ID_RE.test(task)) return { ok: false, reason: `task "${task}" 不合 id 规范` };
  }
  return { ok: true, op, ...(task ? { task } : {}), ...(j.note !== undefined ? { note: String(j.note) } : {}), ...(j.by ? { by: String(j.by) } : {}) };
}

/**
 * 批示执行（spawnSync 复用既有 CLI 子进程）：校验/闸门/通报/审计全部由既有命令承担，
 * 零逻辑复制。pause/resume 是交管内部状态（session.paused），不映射子进程。
 * 返回 { op, ok, detail }——调用方写 journal + digest（attention 级结果立即通报）。
 */
export function executeSignal({ repoRoot, sig, orchPath, log = () => {} }) {
  if (sig.op === 'pause' || sig.op === 'resume') {
    return { op: sig.op, ok: true, internal: true };
  }
  const note = sig.note ?? '（交管批示）';
  const map = {
    approve: ['approve', sig.task],
    retry: ['retry', sig.task, '--note', note],
    reject: ['reject', sig.task, '--reason', note],
    follow: ['follow', sig.task, note],
    abandon: ['abandon', sig.task],
  };
  const args = map[sig.op];
  if (!args) return { op: sig.op, ok: false, detail: `未知 op "${sig.op}"` };
  // 无外层 timeout：approve/finish 有自己的内部超时（P0 修复口径），spawnSync timeout
  // 只杀直接子进程会孤儿化孙进程（Windows 锁 worktree 高频坑，gates.mjs 同款教训）
  const r = spawnSync(process.execPath, [orchPath, ...args], { cwd: repoRoot, encoding: 'utf8' });
  const ok = r.status === 0;
  const tail = String(r.stdout ?? '').split(/\r?\n/).filter((l) => l.trim()).slice(-3).join(' | ');
  if (!ok) log(`⚠ 批示 ${sig.op} ${sig.task ?? ''} 退出码 ${r.status ?? 'ERR'}：${tail.slice(0, 200)}`);
  return { op: sig.op, ok, detail: tail.slice(0, 300) };
}

// ---------------------------------------------------------------------------
// duty 档派发决策（纯函数）
// ---------------------------------------------------------------------------

/**
 * duty 档决策（纯函数）：一张瞭望哨收到的卡该自动提交、挂起还是仅记录。
 * 授权单一口径 = canAutoSubmit（白名单 ∩ hardZoneReason；hardZone 严格覆盖 pilotage
 * 拒绝面——deps + corePaths/releasePaths，且额外挡 feature 上游管线），再加卡面 gate
 * 守卫（L3 = 声明人工终审，白名单不覆盖）。
 * observe 档不走本函数（一律只记录）。
 */
export function dutyDecide(meta, cfg) {
  if ((HOLD_GATES).includes(String(meta.gate ?? ''))) {
    return { action: 'held', reason: `卡面 gate=${meta.gate}（声明人工终审，永不自动派发）` };
  }
  const verdict = canAutoSubmit(meta, cfg);
  if (verdict.ok) return { action: 'submit', reason: '白名单内（canAutoSubmit 通过）' };
  return { action: 'held', reason: verdict.reason ?? '白名单外' };
}

// ---------------------------------------------------------------------------
// 主循环
// ---------------------------------------------------------------------------

/** 信令 → CLI 参数映射的用前校验在 executeSignal；本函数只落盘信令文件（vts tell 用）。 */
export function writeSignal(paths, sig) {
  ensureVtsDirs(paths);
  const name = `cmd-${Date.now()}-${Math.floor(Math.random() * 1000)}.json`;
  const file = path.join(paths.inbox, name);
  fs.writeFileSync(file, JSON.stringify(sig, null, 2));
  return file;
}

function moveFile(from, toDir, base) {
  let dest = path.join(toDir, base);
  if (fs.existsSync(dest)) dest = path.join(toDir, `${Date.now()}-${base}`);
  fs.renameSync(from, dest);
  return dest;
}

function inboxFiles(dir) {
  try {
    // 三类前缀分通道：cmd-* 信令（人类批示）、event-* 瞭望哨事件（hook/CI）、其余 .md 托运单卡
    return fs.readdirSync(dir).filter((f) => f.endsWith('.md') || ((f.startsWith('cmd-') || f.startsWith('event-')) && f.endsWith('.json')));
  } catch {
    return [];
  }
}

/**
 * 单 tick（单相循环，顺序固定防踩踏）：
 *   ① 信令（可 pause 打断后续）→ ② 海况 → ③ 托运单卡（observe 记录 / duty submit|held）
 *   → ④ duty 且非 paused：spawnSync drain（供给闸/humanSlot 在 drain 内生效）
 *   → ⑤ 值更簿刷新落盘。返回 { signals, cards, storm, drained } 供测试断言。
 */
export async function vtsTick({ repoRoot, paths, cfg, session, opts, log, lastStormKeyRef = { key: null } }) {
  const orchPath = path.join(repoRoot, '.dockmaster', 'scripts', 'orchestrator.mjs');
  ensureVtsDirs(paths);
  const out = { signals: 0, cards: 0, storm: false, drained: false, events: 0 };
  // ---- ① 信令（人类批示最高优先；pause 可打断后续一切派发动作）
  for (const f of inboxFiles(paths.inbox).filter((n) => n.startsWith('cmd-'))) {
    const full = path.join(paths.inbox, f);
    let text = '';
    try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
    const sig = parseSignal(text, f);
    if (!sig.ok) {
      journal(paths, { kind: 'signal_rejected', file: f, reason: sig.reason }, log);
      moveFile(full, paths.rejected, f);
      out.signals += 1;
      continue;
    }
    if (sig.op === 'pause' || sig.op === 'resume') {
      session.paused = sig.op === 'pause';
      saveSession(paths, session);
      journal(paths, { kind: 'signal', op: sig.op, by: sig.by ?? 'shipowner' }, log);
      log(session.paused ? '⏸ 交管暂停新派发（在途任务不中断）——resume 恢复。' : '▶ 交管恢复派发。');
    } else {
      const r = executeSignal({ repoRoot, sig, orchPath, log });
      journal(paths, { kind: 'signal', op: sig.op, task: sig.task ?? null, ok: r.ok, by: sig.by ?? 'shipowner', detail: r.detail ?? '' }, log);
      queueDigestItem(repoRoot, {
        kind: 'vts',
        ...(sig.task ? { taskId: sig.task } : {}),
        title: `🫡 交管批示 ${sig.op}${sig.task ? ` ${sig.task}` : ''}${r.ok ? '' : '（失败）'}`,
        lines: [r.detail || `by ${sig.by ?? 'shipowner'}`],
        priority: r.ok ? 'normal' : 'attention',
      });
    }
    moveFile(full, paths.processed, f);
    out.signals += 1;
  }
  // ---- ② 海况（瞭望哨：meltdown 单 episode 通报一次；暂停期照看天）
  try {
    const sea = await fetchFleetState(cfg, { timeoutMs: 3000 });
    if (sea?.mode === 'ok') {
      const providers = [...new Set((sea.meltdown ?? []).map((m) => String(m?.provider ?? '')).filter(Boolean))].sort();
      if (providers.length) {
        const key = providers.join(',');
        if (lastStormKeyRef.key !== key) {
          lastStormKeyRef.key = key;
          session.storm = key;
          journal(paths, { kind: 'storm', providers }, log);
          queueDigestItem(repoRoot, { kind: 'vts', title: '🌩 上游熔断（交管守听）', lines: [`providers: ${key}`], priority: 'normal' });
          out.storm = true;
        }
      } else if (session.storm) {
        session.storm = null;
        lastStormKeyRef.key = null;
        journal(paths, { kind: 'storm_clear' }, log);
      }
    }
  } catch { /* 海况不可达 fail-open */ }
  // ---- ②b 瞭望哨事件（vts-hook 落盘的 git/CI/外部事件；只记录不派发——事件是数据不是指令）
  for (const f of inboxFiles(paths.inbox).filter((n) => n.startsWith('event-'))) {
    const full = path.join(paths.inbox, f);
    let text = '';
    try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
    let rec = null;
    try { rec = JSON.parse(text); } catch { rec = null; }
    if (!rec || typeof rec !== 'object' || !rec.type) {
      journal(paths, { kind: 'event_rejected', file: f, reason: '事件文件缺 type 或非 JSON' }, log);
      moveFile(full, paths.rejected, f);
      out.events += 1;
      continue;
    }
    journal(paths, { kind: 'event', type: rec.type, detail: rec.detail ?? '', meta: rec.meta ?? null }, log);
    queueDigestItem(repoRoot, {
      kind: 'vts',
      title: `📡 瞭望哨事件 ${rec.type}`,
      lines: [rec.detail ?? '', ...(rec.meta?.branch ? [`branch: ${rec.meta.branch}`] : [])].filter(Boolean),
      priority: 'normal',
    });
    moveFile(full, paths.processed, f);
    out.events += 1;
  }
  // ---- ③ 托运单卡（observe 记录 / duty submit|held；暂停期不动卡，下轮再处理）
  if (!session.paused) {
    for (const f of inboxFiles(paths.inbox).filter((n) => n.endsWith('.md'))) {
      const full = path.join(paths.inbox, f);
      let text = '';
      try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
      let meta = null;
      let parseErr = '';
      try { meta = loadCard(text, f).meta; } catch (e) { parseErr = String(e?.message ?? e).slice(0, 160); }
      if (!meta) {
        journal(paths, { kind: 'card_rejected', file: f, reason: parseErr }, log);
        moveFile(full, paths.rejected, f);
        out.cards += 1;
        continue;
      }
      if (opts.mode !== 'duty') {
        // observe：只记录不派发（观察档 ≠ 失聪——人主动投的托运单留痕等人裁决）
        journal(paths, { kind: 'proposal', source: 'inbox', id: meta.id, detail: `gate=${meta.gate} type=${meta.type}` }, log);
        moveFile(full, paths.processed, f);
        out.cards += 1;
        continue;
      }
      const decision = dutyDecide(meta, cfg);
      if (decision.action === 'submit') {
        const existingRoot = queueRoot(repoRoot);
        if (fs.existsSync(cardPath(existingRoot, 'pending', meta.id)) || listCards(existingRoot, 'pending').includes(meta.id)) {
          journal(paths, { kind: 'card_duplicate', id: meta.id, file: f }, log);
          moveFile(full, paths.rejected, f);
          out.cards += 1;
          continue;
        }
        fs.writeFileSync(cardPath(existingRoot, 'pending', meta.id), stampCardOrigin(text, 'auto').replace(/^gate:.*$/m, `gate: ${AUTO_SUBMIT_GATE}`));
        journal(paths, { kind: 'dispatch', id: meta.id, gate: AUTO_SUBMIT_GATE, reason: decision.reason }, log);
        queueDigestItem(repoRoot, { kind: 'vts', taskId: meta.id, title: `⛵ 交管自动派工 ${meta.id}`, lines: [decision.reason], priority: 'normal' });
        moveFile(full, paths.processed, f);
      } else {
        journal(paths, { kind: 'held', id: meta.id, reason: decision.reason }, log);
        queueDigestItem(repoRoot, { kind: 'vts', taskId: meta.id, title: `⏸ 提案挂起待批示 ${meta.id}`, lines: [decision.reason], priority: 'attention' });
        moveFile(full, paths.held, f);
      }
      out.cards += 1;
    }
    // ---- ④ duty 档派发：spawnSync drain 子进程（childEnvForHeldLock 继承锁豁免；
    //         供给闸/humanSlot/风暴闸全部在 drain 内生效——交管不重造调度）
    if (opts.mode === 'duty') {
      const pendingCount = listCards(queueRoot(repoRoot), 'pending').length;
      if (pendingCount > 0) {
        const drainArgs = ['drain', '--workers', String(opts.workers ?? 1)];
        const perCycle = cfg?.autopilot?.autoDrainPerCycle;
        if (Number.isInteger(perCycle) && perCycle > 0) drainArgs.push('--max', String(perCycle));
        if (opts.backend) drainArgs.push('--backend', opts.backend);
        const env = { ...process.env, ...childEnvForHeldLock() }; // 继承父锁语义（run-lock 约定，watch 同款）
        const r = spawnSync(process.execPath, [orchPath, ...drainArgs], { cwd: repoRoot, stdio: 'inherit', env });
        journal(paths, { kind: 'drain', pending: pendingCount, exit: r.status ?? 'ERR' }, log);
        out.drained = true;
      }
    }
  }
  // ---- ⑤ 值更簿刷新（从队列事实重建——session 的 in_flight/awaiting 永远以队列为准）
  const rebuilt = rebuildWatchState(repoRoot);
  session.in_flight = rebuilt.in_flight;
  session.awaiting = rebuilt.awaiting;
  session.last_tick = new Date().toISOString();
  saveSession(paths, session);
  return out;
}

/**
 * 交管主循环：pid 单实例 + 调度器锁（与 watch/drain/nightly 互斥）+ 值更簿重建 +
 * tick 循环（stop 文件 / drift 降级 / maxCycles 退出）。
 * opts: { mode('observe'|'duty'), intervalMs, maxCycles, workers, backend, log }
 * 返回 { cycles, signals, cards, refused? }。
 */
export async function startVtsDaemon({ repoRoot, cfg, mode = 'observe', intervalMs = VTS_DEFAULT_INTERVAL_SEC * 1000, maxCycles = Infinity, workers = 1, backend = undefined, log = console.log } = {}) {
  const paths = vtsPaths(repoRoot);
  ensureVtsDirs(paths);
  // 单实例（vts.pid）
  const lock = acquireVtsLock(paths);
  if (!lock.held) {
    log(`⏸ 交管已在值更（pid=${lock.owner?.pid ?? '?'}）——不双跑。`);
    return { refused: true };
  }
  if (lock.tookOver) log(`⚠ 接管陈锁：上次交管（pid=${lock.owner?.pid ?? '?'}）已死。`);
  // 调度器互斥（与 watch/drain/nightly 同一把锁——验收 6：VTS 值更期间它们不并发派发）
  const sched = acquireSchedulerLock(repoRoot, 'vts');
  if (!sched.held) {
    releaseVtsLock(paths);
    log(`⏸ 调度器已在运行（pid=${sched.owner?.pid ?? '?'}，${sched.owner?.cmd ?? ''}）——交管不并发（VTS 与 watch 二选一）。`);
    return { refused: true };
  }
  try { fs.rmSync(paths.stop, { force: true }); } catch { /* 忽略 */ }
  // 值更簿：可重建缓存——启动即从队列事实重建（不信任旧文件内容，只保留 mode/paused 语义位）
  const prev = loadSession(paths);
  const session = {
    watch_id: `${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}-${Math.floor(Math.random() * 0xffff).toString(16)}`,
    mode,
    started_at: new Date().toISOString(),
    paused: prev?.paused === true,
    storm: null,
    in_flight: [],
    awaiting: [],
    last_tick: null,
  };
  const rebuilt = rebuildWatchState(repoRoot);
  session.in_flight = rebuilt.in_flight;
  session.awaiting = rebuilt.awaiting;
  saveSession(paths, session);
  journal(paths, { kind: 'handover', watch_id: session.watch_id, mode, in_flight: rebuilt.in_flight.length, awaiting: rebuilt.awaiting.length, took_over: lock.tookOver === true }, log);
  log(`════════ 交管开始值更（mode=${mode}，每 ${Math.round(intervalMs / 1000)}s 守听，max-cycles ${maxCycles === Infinity ? '∞' : maxCycles}）════════`);
  log(`批示：orchestrator.mjs vts tell <op> [task] [note]；停止：touch ${paths.stop}（或 Ctrl-C）。`);
  log(`在途 ${rebuilt.in_flight.length} · 待批 ${rebuilt.awaiting.length}（值更簿已从队列事实重建）。`);
  const lastStormKeyRef = { key: null };
  let cycles = 0;
  let totals = { signals: 0, cards: 0 };
  try {
    for (;;) {
      cycles += 1;
      if (fs.existsSync(paths.stop)) {
        fs.rmSync(paths.stop, { force: true });
        log('检测到 .vts-stop——交管收更退出。');
        break;
      }
      const degraded = readDegraded(repoRoot);
      if (degraded) {
        log(`⛔ drift 降级中（${degraded.reason ?? ''}）——交管自动收更（与 watch 同款语义；drift --clear 恢复）。`);
        journal(paths, { kind: 'exit_drift', degraded: degraded.reason ?? '' }, log);
        break;
      }
      const out = await vtsTick({ repoRoot, paths, cfg, session, opts: { mode, workers, backend }, log, lastStormKeyRef });
      totals.signals += out.signals;
      totals.cards += out.cards;
      if (cycles >= maxCycles) break;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  } finally {
    journal(paths, { kind: 'handover_end', watch_id: session.watch_id, cycles }, log);
    saveSession(paths, session);
    releaseSchedulerLock(repoRoot);
    releaseVtsLock(paths);
  }
  log(`════════ 交管收更：${cycles} 轮守听，批示 ${totals.signals}，卡 ${totals.cards} ════════`);
  return { cycles, ...totals };
}
