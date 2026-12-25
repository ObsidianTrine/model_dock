// governance.mjs — 人类干预台账（2026-12-08：从「人工纠错」到「制度学习」的采集层）。
// 目标：Dockmaster 的终态是 agent 全自动，人只做监督与例外处理；每一次人工动作都是
// 校准系统「哪里还不该自动化」的标签。本模块把人改卡/改规格/否决提案/闸门批示/中途
// 指令落成带原因码的 JSONL 台账，供 metrics 治理报告与后续规则蒸馏消费。
//
// 设计红线：
//   - 台账只追加不修改（append-only），失败不阻断主流程（调用方 try/catch）；
//   - 原因码受控词表，自由文本进 detail（≤200 字符），保证可聚合；
//   - 快照只存哈希，不存卡/规格正文（privacy 口径与 metrics 一致）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 干预类型（受控词表）：意图纠正 / 闸门批示 / 规格编辑 / 提案否决 / 中途指令。 */
export const INTERVENTION_KINDS = ['intent_correction', 'gate_override', 'spec_edit', 'proposal_reject_reason', 'follow_up'];

/** 原因码（受控词表）：自由文本统一归 other，原文进 detail。 */
export const REASON_CODES = ['missing_context', 'wrong_scope', 'weak_acceptance', 'design_flaw', 'risk', 'style', 'duplicate', 'low_value', 'other'];

/** 自由文本 → 受控原因码；空值返回 null。 */
export function normalizeReason(reason) {
  const r = String(reason ?? '').trim().toLowerCase();
  if (!r) return null;
  return REASON_CODES.includes(r) ? r : 'other';
}

/** 干预台账路径（metrics 状态目录；gitignored）。 */
export function interventionsPath(repoRoot) {
  return path.join(repoRoot, '.dockmaster', 'state', 'metrics', 'interventions.jsonl');
}

/**
 * 追加一条干预记录。未知 kind 抛错（调用方应在 try/catch 里调用，台账失败不阻断业务）。
 * 字段：ts/kind/actor/decision/reason/changed/task_id/target_id/detail。
 */
export function recordIntervention(repoRoot, rec = {}) {
  const kind = String(rec.kind ?? '');
  if (!INTERVENTION_KINDS.includes(kind)) {
    throw new Error(`未知干预类型 "${kind}"；允许 ${INTERVENTION_KINDS.join(' | ')}`);
  }
  const entry = {
    ts: new Date().toISOString(),
    kind,
    actor: rec.actor ?? 'human',
    ...(rec.task_id ? { task_id: String(rec.task_id) } : {}),
    ...(rec.target_id ? { target_id: String(rec.target_id) } : {}),
    ...(rec.decision ? { decision: String(rec.decision) } : {}),
    ...(rec.reason ? { reason: normalizeReason(rec.reason) } : {}),
    ...(rec.changed !== undefined && rec.changed !== null ? { changed: rec.changed === true } : {}),
    ...(rec.detail ? { detail: String(rec.detail).slice(0, 200) } : {}),
  };
  const file = interventionsPath(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
  return entry;
}

/** 读干预台账：{ present, entries }。缺失 ≠ 无干预（present=false 让指标层标 unknown）。 */
export function readInterventions(repoRoot) {
  let text = '';
  try {
    text = fs.readFileSync(interventionsPath(repoRoot), 'utf8');
  } catch {
    return { present: false, entries: [] };
  }
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const x = JSON.parse(line);
      if (x && typeof x.kind === 'string') entries.push(x);
    } catch {
      /* 坏行跳过：台账损坏不阻断指标报告 */
    }
  }
  return { present: true, entries };
}

const sha256 = (text) => crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');

/** 草稿快照路径（只存哈希，不存正文）。 */
export function draftSnapshotPath(repoRoot, id) {
  return path.join(repoRoot, '.dockmaster', 'state', 'metrics', 'draft-snapshots', `${id}.json`);
}

/** 落草稿时打快照基线；人工在提交前改了草稿 → diffDraftSnapshot 能识别。 */
export function saveDraftSnapshot(repoRoot, id, text) {
  const file = draftSnapshotPath(repoRoot, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ id, sha256: sha256(text), at: new Date().toISOString() }), 'utf8');
}

/** 与基线比：{ known, changed }；无基线时 known=false（不猜）。 */
export function diffDraftSnapshot(repoRoot, id, text) {
  try {
    const snap = JSON.parse(fs.readFileSync(draftSnapshotPath(repoRoot, id), 'utf8'));
    return { known: true, changed: snap.sha256 !== sha256(text) };
  } catch {
    return { known: false, changed: null };
  }
}

export function removeDraftSnapshot(repoRoot, id) {
  try { fs.rmSync(draftSnapshotPath(repoRoot, id), { force: true }); } catch { /* 清理失败不阻断 */ }
}

/** 规格三件套快照（specs/<id>/.snapshot.json，只存哈希）。 */
const SPEC_FILES = ['requirements.md', 'design.md', 'tasks.md'];

export function snapshotSpecFiles(dir) {
  const files = {};
  for (const f of SPEC_FILES) {
    try { files[f] = sha256(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { /* 缺文件不记 */ }
  }
  fs.writeFileSync(path.join(dir, '.snapshot.json'), JSON.stringify({ files, at: new Date().toISOString() }), 'utf8');
}

/** 规格人工编辑检测：{ known, changed_files }；无基线时 known=false。 */
export function diffSpecSnapshot(dir) {
  let prev;
  try {
    prev = JSON.parse(fs.readFileSync(path.join(dir, '.snapshot.json'), 'utf8'));
  } catch {
    return { known: false, changed_files: [] };
  }
  const changed = [];
  for (const f of SPEC_FILES) {
    try {
      const h = sha256(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (prev.files?.[f] !== h) changed.push(f);
    } catch {
      changed.push(f); // 文件被删除也算人工改动
    }
  }
  return { known: true, changed_files: changed };
}
