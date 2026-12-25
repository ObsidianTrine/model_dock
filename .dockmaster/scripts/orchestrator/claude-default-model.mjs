// claude-default-model.mjs — claude code 默认模型解析（2026-12-07，船东方案）。
// 背景（vts-manual-docs 实测阻塞点）：worker/review 不写死 model 时，claude headless
// 用 settings.json "model" 键（base 名）起步；上下文涨过 200k 后 claude 对「自己不认识
// 的模型」自动尝试 [1m] 变体（1M 上下文 beta），上游不认 → unrecognized_model 退出。
// 修法（船东定）：不传 ≠ 放任——从 claude 自己的配置把默认值读出来**显式传 --model**：
// 单一事实源仍是用户/网关配置（跟随默认语义不变），但 SDK 路径拿到确定性名字，恢复
// worker_spawned 事件的 model 可观测性。
//
// 解析优先级：
//   1. claude code 配置 ~/.claude/settings.json 的 "model" 键（claude 自己的视角，
//      网关接管时写入；环境变量 ANTHROPIC_MODEL 带 [1m] 后缀是交互路径的上下文
//      变体，本解析刻意取 "model" 键的 base 名——显式传参要的就是确定性）；
//   2. 回落网关 admin /config 的 active_profile.default_model（fail-open：观测缺席/
//      超时一律跳过）；
//   3. 都没有 → null（调用方不传 --model，行为与历史一致）。
// 纯只读；任何失败静默降级，绝不阻断派发。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveGatewayAdmin } from './tiers.mjs';

/** 读 claude settings.json 的 "model" 键（纯 IO，测试可注入 settingsPath）。
 *  返回 { model, source: 'settings' } | null。JSON 损坏/无键/空串 → null。 */
export function readClaudeSettingsModel(settingsPath) {
  const p = settingsPath ?? path.join(os.homedir(), '.claude', 'settings.json');
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const m = typeof j?.model === 'string' ? j.model.trim() : '';
    return m ? { model: m, source: 'settings' } : null;
  } catch {
    return null; // 文件缺失/损坏 = 未配置，静默降级
  }
}

/** 网关 active_profile 的 default_model（fail-open：admin 缺席/网络失败 → null）。 */
async function readGatewayDefaultModel(cfg) {
  try {
    const adm = resolveGatewayAdmin(cfg);
    if (!adm) return null;
    const res = await fetch(`${adm.base}${adm.obs.apiPrefix}/config`, {
      headers: { [adm.obs.adminHeader]: adm.adminToken },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const j = await res.json();
    const active = String(j?.active_profile ?? '');
    const profile = (Array.isArray(j?.profiles) ? j.profiles : []).find((p) => p?.name === active);
    const m = typeof profile?.default_model === 'string' ? profile.default_model.trim() : '';
    return m ? { model: m, source: 'gateway' } : null;
  } catch {
    return null;
  }
}

/**
 * 解析 claude 系默认模型（唯一入口）。返回 { model, source } 或 { model: null, source: null }。
 * 优先级：settings.json "model" → 网关 active_profile.default_model → null。
 * @param {{ repoRoot?: string, cfg?: object, settingsPath?: string }} p
 */
export async function resolveClaudeDefaultModel({ cfg, settingsPath } = {}) {
  const fromSettings = readClaudeSettingsModel(settingsPath);
  if (fromSettings) return fromSettings;
  const fromGateway = await readGatewayDefaultModel(cfg);
  if (fromGateway) return fromGateway;
  return { model: null, source: null };
}
