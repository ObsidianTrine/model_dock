// status-snapshot.mjs — 港务状态板（<state>/memory/STATUS.md，T-8 阶段一）。
// 队列七目录 + events.jsonl 的可重建投影：事实源永远是队列与事件账，本文件只服务
// 「不依赖 VTS 常驻进程的 30 秒全局感」（新会话/新窗口开头看一眼）。损坏或过期用
// `orchestrator.mjs memory status --rebuild` 一键重建——重建即真相，无漂移积累。
//
// 写入纪律：正文逐字节比对去抖（内容没变不写盘，revision 不空转）+ lockio.writeLockAtomic
// 原子落盘（tmp+rename，半写不可能）。由 queue.mjs 的 moveCard 钩子在每次队列位移后调用
// ——尽力而为：内部全捕获，快照任何异常都不阻断状态机（与 syncSpecProgress 同地位）。
//
// 依赖防环：本模块被 queue.mjs 静态引入，只许依赖 events.mjs / lockio.mjs（单向链
// queue → status-snapshot → events → paths），禁止回引 queue.mjs / paths.mjs。目录布局
// 从调用方传入的 state 根推导（queue/ 与 logs/ 的兄弟目录 memory/），与 syncSpecProgress
// 的 `root/../specs` 推导同一惯例——演习临时港等测试夹具因此天然可用，不需要真实仓库根。
//
// failed 卡不上板：与「落位即离场」语义一致（merged/failed 都是终态，查询走队列 CLI 与
// 事件账），板上只保留需要行动的面（在途/待批示/受阻/待跑）与最近落位叙事。
//
// 零第三方依赖；纯 Node 标准库。

import fs from 'node:fs';
import path from 'node:path';
import { readEvents, toIsoLocal } from './events.mjs';
import { writeLockAtomic } from './lockio.mjs';

export const STATUS_FILENAME = 'STATUS.md';

const QUEUE_STATES = ['pending', 'running', 'reviewing', 'awaiting-human', 'merged', 'failed', 'blocked'];
const RECENT_MERGED_LIMIT = 8;

const memoryDirOf = (stateRoot) => path.join(stateRoot, 'memory');
const statusFileOf = (stateRoot) => path.join(memoryDirOf(stateRoot), STATUS_FILENAME);
const queueRootOf = (stateRoot) => path.join(stateRoot, 'queue');
const logsRootOf = (stateRoot) => path.join(stateRoot, 'logs');

/** 卡片一行摘要所需的极简 frontmatter 读取：--- 对之间的顶层 "key: value" 行。
 *  解析失败返回 {}（快照场景只降级为空字段，绝不抛——队列里允许存在人手改坏的卡）。 */
function readCardBrief(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!m) return {};
    const out = {};
    for (const line of m[1].split('\n')) {
      const fm = /^([A-Za-z_][\w-]*)\s*:\s*(.+)$/.exec(line);
      if (fm) out[fm[1]] = fm[2].trim();
    }
    return out;
  } catch {
    return {};
  }
}

function listIds(queueRootDir, state) {
  let names;
  try {
    names = fs.readdirSync(path.join(queueRootDir, state));
  } catch {
    return []; // 状态目录缺失（夹具只建了部分目录）：按空处理
  }
  return names.filter((f) => f.endsWith('.md')).sort().map((f) => f.slice(0, -3));
}

function readTaskEvents(stateRoot, taskId) {
  return readEvents(path.join(logsRootOf(stateRoot), taskId));
}

function lastOfType(evts, type) {
  for (let i = evts.length - 1; i >= 0; i--) if (evts[i].type === type) return evts[i];
  return null;
}

/** ISO8601 → 当日 HH:mm（板上在途卡用）；无时间成分返回占位。 */
function fmtClock(iso) {
  const m = /T(\d{2}:\d{2})/.exec(iso ?? '');
  return m ? m[1] : '--:--';
}

/** ISO8601 → 「MM-DD HH:mm」（最近落位行用）；空 ts 返回占位。 */
function fmtDayMin(iso) {
  const m = /(\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso ?? '');
  return m ? `${m[1]} ${m[2]}` : '—';
}

/** files_hint 内联数组的首项（分区示意）；标量/缺省回退占位。 */
function firstHint(brief) {
  const raw = String(brief.files_hint ?? '').replace(/^\[/, '').replace(/\]$/, '').split(',')[0] ?? '';
  const v = raw.trim().replace(/^["']|["']$/g, '');
  return v || '—';
}

function section(title, rows) {
  return [`## ${title}`, ...(rows.length ? rows : ['- （无）'])].join('\n');
}

/** 状态板正文（不含头部）。目录缺失 / 单卡读失败都降级为占位——构建本身绝不抛。 */
export function buildStatusBody(stateRoot) {
  const qroot = queueRootOf(stateRoot);
  const pending = [];
  const inflight = [];
  const awaiting = [];
  const blocked = [];
  const mergedRows = [];

  for (const state of QUEUE_STATES) {
    for (const id of listIds(qroot, state)) {
      const cardFile = path.join(qroot, state, `${id}.md`);
      const brief = readCardBrief(cardFile);
      const evts = readTaskEvents(stateRoot, id);
      if (state === 'pending') {
        pending.push(`- ${id} ｜ ${brief.type ?? '—'} ｜ ${brief.priority ?? 'normal'} ｜ 来源:${brief.created_by ?? brief.origin ?? '人工'}`);
      } else if (state === 'running' || state === 'reviewing') {
        let since = '—';
        try {
          since = fmtClock(toIsoLocal(fs.statSync(cardFile).mtime));
        } catch { /* 卡文件刚好被并发移走：留占位，下轮刷新自愈 */ }
        const backend = lastOfType(evts, 'worker_spawned')?.backend ?? '—';
        inflight.push(`- ${id}（${state}） ｜ ${brief.type ?? '—'} ｜ 分区:${firstHint(brief)} ｜ 船:${backend} ｜ 自:${since}`);
      } else if (state === 'awaiting-human') {
        const reason = lastOfType(evts, 'awaiting_human')?.reason ?? '—';
        awaiting.push(`- ${id} ｜ gate:${brief.gate ?? '—'} ｜ 原因:${reason}`);
      } else if (state === 'blocked') {
        const b = lastOfType(evts, 'blocked') ?? {};
        const hint = b.hint ? ` ｜ hint:${b.hint}` : '';
        blocked.push(`- ${id} ｜ 原因:${b.reason ?? '—'}${hint}`);
      } else if (state === 'merged') {
        const m = lastOfType(evts, 'merged');
        mergedRows.push({
          id,
          ts: m?.ts ?? '',
          auto: m?.auto ? '(auto)' : '',
          commit: String(m?.merge_commit ?? '').slice(0, 7) || '—',
        });
      }
    }
  }
  // 新者在前：ts 降序；同 ts（毫秒内连发）按 id 稳定排序，避免逐次刷新行序抖动
  mergedRows.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : a.id.localeCompare(b.id)));

  const out = [
    section('在途（running + reviewing）', inflight),
    '',
    section('待批示（awaiting-human）', awaiting),
    '',
    section('受阻（blocked）', blocked),
    '',
    section('待跑（pending）', pending),
    '',
    section(`最近落位（≤${RECENT_MERGED_LIMIT} 条，新在前）`,
      mergedRows.slice(0, RECENT_MERGED_LIMIT).map((r) => `- ${fmtDayMin(r.ts)} ${r.id} ｜ merged${r.auto} ｜ ${r.commit}`)),
    '',
    '## 指针',
    '- 该干什么 → project/goals.md「当前主题」；事项台账 → project/TODOList.md',
  ];
  return out.join('\n') + '\n';
}

function renderDoc(body, revision) {
  // marker 行后直接接正文（不留空行）：正文逐字节去抖依赖「marker 消费后剩余 = body」
  // 的严格对齐，多一个空行就会让去抖永远失配（每次都当内容变化写盘）。
  return [
    '# 港务状态板（可重建投影）',
    '',
    '> 事实源：queue 七目录 + logs/<task-id>/events.jsonl。本文件损坏或过期时运行',
    '> `node .dockmaster/scripts/orchestrator.mjs memory status --rebuild` 重建（重建即真相）。',
    `<!-- updated: ${toIsoLocal()} revision: ${revision} -->`,
    body,
  ].join('\n');
}

/**
 * 刷新状态板（moveCard 钩子与 `memory status --rebuild` 的共同入口）。
 * 去抖口径：与上次落盘的正文逐字节比对，相同即跳过（revision 不空转）；marker 缺失
 * 视为损坏/初装，按重建处理。内部全捕获，永不抛。
 * @returns {{ok:boolean, written:boolean, skipped:boolean, revision?:number, error?:string}}
 */
export function refreshStatusSnapshot(stateRoot, { force = false } = {}) {
  try {
    const file = statusFileOf(stateRoot);
    const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const marker = /<!-- updated:[^\n]*revision:\s*(\d+)[^\n]*-->\n/.exec(prev);
    const prevRev = marker ? Number.parseInt(marker[1], 10) : 0;
    const prevBody = marker ? prev.slice(marker.index + marker[0].length) : '';
    const body = buildStatusBody(stateRoot);
    if (!force && marker && prevBody === body) {
      return { ok: true, written: false, skipped: true, revision: prevRev };
    }
    const doc = renderDoc(body, prevRev + 1);
    fs.mkdirSync(memoryDirOf(stateRoot), { recursive: true });
    const written = writeLockAtomic(file, doc);
    return written
      ? { ok: true, written: true, skipped: false, revision: prevRev + 1 }
      : { ok: false, written: false, skipped: false, error: '原子写失败（目标被占用且重试无效）' };
  } catch (e) {
    return { ok: false, written: false, skipped: false, error: e?.message ?? String(e) };
  }
}
