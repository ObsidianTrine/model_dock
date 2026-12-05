// queue.mjs — orchestrator 任务卡解析 + 文件系统队列状态机。
// 零第三方依赖（.agents/ 工具链红线）：frontmatter 用手写 YAML 子集解析，
// 状态迁移 = 任务卡文件在 7 个状态目录间的 fs.rename（原子、崩溃安全）。
// 设计见 .agents/docs/design-orchestrator.md 5.2 / 5.3。

import fs from 'node:fs';
import path from 'node:path';
import { resolveLayout } from './layout.mjs';
import { orderKey, keyLess } from './score.mjs';

/** 7 个队列状态目录；merged/failed 为终态。 */
export const STATES = ['pending', 'running', 'reviewing', 'awaiting-human', 'merged', 'failed', 'blocked'];

/** 预算默认值（docs 5.10：任务卡可逐任务调大，缺失字段回落默认——不允许无预算运行）。 */
export const DEFAULT_BUDGET = {
  max_turns: 50,
  max_tokens: 500000,
  max_wall_minutes: 60,
  max_test_iterations: 5,
  max_review_iterations: 3,
};

const TASK_TYPES = ['bugfix', 'feature', 'docs', 'deps', 'refactor'];
const PRIORITIES = ['low', 'normal', 'high'];

/** 任务 id 统一规则：小写字母/数字/短横线（git 分支名安全 + 跨平台文件名安全）。 */
export const TASK_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

/** 状态迁移白名单（语义由 orchestrator 驱动，这里只防非法跳变）。 */
const TRANSITIONS = {
  // pending→blocked：run 子进程 spawn 起不来（引擎预检过后的窄窗口，如 node 本身无法解析）
  // 时 drain 的容错落位——卡无法被调度，转 blocked 等人工 resume，不悬 pending 空转
  //（串行 drain 的死循环防护会因同一卡重复当选而 die 整批）。闭环正常路径仍是 pending→running。
  'pending': ['running', 'blocked'],
  // running→merged：人工 finish 落卡（feature-branch start 认领的卡，工作已合并即终态）；
  // running→pending：认领回滚（start 的 worktree add 失败时把卡放回队列）。
  // 编排器闭环自身永不发出这两个迁移（闭环走 reviewing→awaiting-human→merged），
  // 仅 feature-branch 认领路径使用。
  // running→awaiting-human：fastlane 轻卡跳过审查子循环时直落闸门目录（没有 reviewer
  // 会话，卡不应在 reviewing/ 空转）——fastlane 生效前提与失效规则见 orchestrator.mjs。
  'running': ['reviewing', 'blocked', 'failed', 'merged', 'pending', 'awaiting-human'],
  'reviewing': ['awaiting-human', 'running', 'blocked'],
  'awaiting-human': ['merged', 'failed', 'running'],
  'blocked': ['running', 'pending', 'failed'],
  'merged': [],
  'failed': [],
};

class QueueError extends Error {}

function fail(msg) {
  throw new QueueError(msg);
}

// ---------------------------------------------------------------------------
// YAML 子集解析（frontmatter 是受控格式：一层嵌套 + 块/内联数组 + 标量）
// ---------------------------------------------------------------------------

function unquote(v) {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function coerceScalar(raw) {
  const t = raw.trim();
  if (t === '') return '';
  if (/^-?\d+$/.test(t)) return parseInt(t, 10);
  if (/^-?\d+\.\d+$/.test(t)) return parseFloat(t);
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null' || t === '~') return null;
  return unquote(t);
}

/** `[a, b, c]` 内联数组 → string[]；支持元素带引号。 */
function parseInlineArray(raw) {
  const inner = raw.trim().slice(1, -1).trim();
  if (inner === '') return [];
  return inner.split(',').map((s) => unquote(s));
}

/**
 * 解析受控 YAML 子集。只支持文档实际用到的形状：
 *   key: value
 *   key:            # 嵌套一层
 *     sub: value
 *   key:            # 块数组
 *     - item
 *   key: [a, b]     # 内联数组
 * 解析失败抛可操作报错（带行号），绝不静默吞错（错误信息风格见 AGENTS.md）。
 */
export function parseYamlSubset(text) {
  const out = {};
  const lines = text.split('\n');
  let currentKey = null; // 当前嵌套归属的顶层 key

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    let line = lines[i];
    // 整行注释 / 空行
    if (/^\s*(#|$)/.test(line)) continue;
    // 行尾注释（值后带空格 + #）：保守处理，值本身含 " # " 的场景受控格式不会出现
    line = line.replace(/\s+#\s.*$/, '');

    const m = /^(\s*)([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!m) {
      // 不匹配 "key: value" 的唯一合法形态：块数组项 "- item"（归属最近的顶层 key）
      const trimmed = line.trim();
      if (/^-\s+/.test(trimmed) || trimmed === '-') {
        if (currentKey == null) fail(`任务卡 frontmatter 第 ${lineNo} 行缩进无归属："${lines[i].trim()}"`);
        if (out[currentKey] === null) out[currentKey] = [];
        if (!Array.isArray(out[currentKey])) {
          fail(`任务卡 frontmatter 第 ${lineNo} 行 "- item" 无法追加："${currentKey}" 已是标量/对象`);
        }
        out[currentKey].push(unquote(trimmed.replace(/^-\s+/, '').trim()));
        continue;
      }
      fail(`任务卡 frontmatter 第 ${lineNo} 行无法解析："${lines[i].trim()}"\n只支持 "key: value"、一层缩进嵌套与 "- item" 列表。`);
    }
    const [, indent, key, rest] = m;

    if (indent === '') {
      // 顶层
      if (rest === '') {
        out[key] = null; // 可能是嵌套容器或块数组，先占位
        currentKey = key;
      } else if (/^\[.*\]$/.test(rest.trim())) {
        out[key] = parseInlineArray(rest);
        currentKey = key;
      } else {
        out[key] = coerceScalar(rest);
        currentKey = key;
      }
    } else {
      // 缩进行：必须归属在最近的顶层 key 下
      if (currentKey == null) fail(`任务卡 frontmatter 第 ${lineNo} 行缩进无归属："${lines[i].trim()}"`);
      const item = rest.trim();

      // 块数组项（docs 5.2 示例形态：key:\n  - item）
      if (/^-\s+/.test(item) || item === '-') {
        if (out[currentKey] === null) out[currentKey] = [];
        if (!Array.isArray(out[currentKey])) {
          fail(`任务卡 frontmatter 第 ${lineNo} 行 "- item" 无法追加："${currentKey}" 已是标量/对象`);
        }
        out[currentKey].push(unquote(item.replace(/^-\s+/, '').trim()));
        continue;
      }

      if (out[currentKey] === null) out[currentKey] = {};
      if (typeof out[currentKey] !== 'object' || Array.isArray(out[currentKey]) || out[currentKey] === null) {
        fail(`任务卡 frontmatter 第 ${lineNo} 行缩进错位："${currentKey}" 已是标量/数组，不能再嵌套子项`);
      }
      const container = out[currentKey];
      if (item === '') {
        fail(`任务卡 frontmatter 第 ${lineNo} 行 "${key}:" 缺少值（子层只支持一层 "key: value"）`);
      }
      container[key] = coerceScalar(item);
    }
  }
  return out;
}

/**
 * 解析完整任务卡：frontmatter（--- 对之间）+ 正文五段（航次计划可选）。
 * 返回 { meta, body: { goal, acceptance, redlines, plan, background } }。
 * plan 缺省空串：旧四段卡完全兼容（SOLAS V.34 计划先行是建议段，不做硬校验）。
 */
export function parseCard(text, sourceName = '') {
  const tag = sourceName ? `（${sourceName}）` : '';
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) fail(`任务卡${tag}缺少 frontmatter：文件必须以 "---" 开头，YAML 头结束后再以 "---" 结束`);
  const meta = parseYamlSubset(m[1]);

  // 正文按 "# 标题" 分段；未识别的段落并入背景，避免内容丢失
  const body = { goal: '', acceptance: '', redlines: '', plan: '', background: '' };
  const sections = {};
  let current = null;
  for (const line of m[2].split('\n')) {
    const h = /^#\s+(.+?)\s*$/.exec(line);
    if (h) {
      current = h[1];
      sections[current] ??= [];
      continue;
    }
    if (current != null) sections[current].push(line);
  }
  const join = (k) => (sections[k] ?? []).join('\n').trim();
  body.goal = join('目标');
  body.acceptance = join('验收标准');
  body.redlines = join('红线');
  body.plan = join('航次计划');
  const known = ['目标', '验收标准', '红线', '航次计划'];
  body.background = Object.entries(sections)
    .filter(([k]) => !known.includes(k))
    .map(([k, v]) => `# ${k}\n${v.join('\n').trim()}`)
    .join('\n\n')
    .trim();

  return { meta, body };
}

/**
 * 验收标准拆条：`- `/`* `/有序列表项优先，退化为非空行。
 * 卡 L0 校验（checkAcceptanceQuality）/ 契约对账（acceptance 申报）/ reviewer 逐条裁决三方共用，
 * 保证「条」的口径一致。
 */
export function splitAcceptanceItems(text) {
  const lines = String(text ?? '').split('\n');
  const isBullet = (l) => /^([-*]|\d+[.)])\s+/.test(l.trim());
  if (!lines.some(isBullet)) return lines.map((l) => l.trim()).filter(Boolean);
  const items = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue; // 条目间空行：不产生条目（与旧口径一致）
    if (isBullet(line)) {
      items.push(line.replace(/^([-*]|\d+[.)])\s+/, '').trim());
    } else if (/^\s/.test(raw) && items.length) {
      // 缩进续行并入上一条目（markdown 列表软换行）——此前被静默丢弃，长断言拆行
      // 写的验收条在 L0/对账/reviewer 三方一起漏算（2026-11 P3 审计项）
      items[items.length - 1] = `${items[items.length - 1]} ${line}`;
    }
    // 非缩进的杂行维持旧行为：列表形态下丢弃
  }
  return items.filter(Boolean);
}

// 验收标准可机检锚点（② L0 校验）：至少一条须含下列证据形态之一——
// 命令 / 测试或源文件路径 / 行为断言词 / spec 拆卡锚点句。「可机器检查」此前只是
// prompt 纪律（planner/propose 的产出契约），人写卡与 scanner 卡的空洞标准照进闭环，
// 只能靠返工轮兜底——在提交口堵住（arXiv 2610.34577：任务说明质量是验收的最上游杠杆）。
// 路径锚点的扩展名段与项目布局联动（cfg.layout.codeExts，2026-12-05 descriptor v2）：
// 并集保留历史锚点扩展名 py/go（老项目零行为变化，锚点只放宽不收紧）。
const ANCHOR_EXT_PARITY = ['py', 'go'];

/** 构建路径锚点正则（exts = cfg.layout.codeExts ∪ 历史锚点扩展名）。 */
function pathAnchorRe(codeExts) {
  const exts = new Set(ANCHOR_EXT_PARITY);
  for (const e of codeExts ?? []) {
    const t = String(e).replace(/^\./, '').trim();
    if (t) exts.add(t);
  }
  const alt = [...exts].map((e) => e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`\\b[\\w.@/-]*(?:test|tests|spec|src|scripts)[/\\\\][\\w./\\\\-]+\\.(?:${alt})\\b`, 'i');
}

/** 验收锚点全集：路径锚按传入 layout（可缺省 = node-ts 历史形态）组装，其余与项目无关。 */
function acceptanceAnchors(layout) {
  const resolved = resolveLayout(layout);
  return [
    /\b(?:npx|npm|pnpm|yarn|node|tsc|vitest|pytest|cargo|go)\b/i, // 验证命令形态
    pathAnchorRe(resolved.codeExts), // 测试/源文件路径（扩展名随项目布局）
    /\.(?:test|spec)\.[a-z]+/i, // 测试文件名（含描述性引用）
    /(?:状态码|返回值|输出|退出码|exit code|端点|文案|等于|包含|不出现|应(?:当|该)?)/i, // 行为断言词
    /按\s*requirements\s*验收标准逐条自查/, // spec 拆卡固定锚点句（spec.mjs renderTaskCard）
  ];
}

/**
 * 验收标准 L0 校验（提交口调用，见 cmdSubmit / submitDraft；run 期不复查——存量卡不回溯）。
 * created_by=scanner 豁免：巡检卡的验证闭环是复扫（信号不再复现），验收天然无行为断言。
 * layout 可选：repoRoot 在手的调用方传 cfg.layout（路径锚点扩展名随项目布局）；缺省回落
 * node-ts 历史形态。
 * @returns {{ ok: boolean, reason?: string, hint?: string }}
 */
export function checkAcceptanceQuality(body, meta = {}, layout) {
  if (meta.created_by === 'scanner') return { ok: true };
  const items = splitAcceptanceItems(body?.acceptance);
  if (!items.length) return { ok: false, reason: '验收标准为空' };
  if (items.some((it) => acceptanceAnchors(layout).some((re) => re.test(it)))) return { ok: true };
  return {
    ok: false,
    reason: `验收标准 ${items.length} 条中没有任何一条含可机器检查的锚点（验证命令 / 测试文件路径 / 行为断言词）`,
    hint: '把「测试全绿」这类空洞标准改写为具体断言，例如：pytest tests/test_x.py 全绿；GET /health 应返回 200；utils.parse() 对空输入返回 null。',
  };
}

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

function requirePositiveInt(budget, key) {
  const v = budget[key];
  if (v === undefined || v === null) {
    budget[key] = DEFAULT_BUDGET[key];
    return;
  }
  if (!Number.isInteger(v) || v <= 0) {
    fail(`任务卡 budget.${key} 必须是正整数，当前为 ${JSON.stringify(v)}\n不允许无预算运行；删除该字段可回落默认值 ${DEFAULT_BUDGET[key]}。`);
  }
}

/** 校验并规范化任务卡元数据；budget 缺失字段回落默认值（红线 5：熔断不可关闭）。 */
export function validateCard(meta) {
  if (!meta.id || typeof meta.id !== 'string') fail('任务卡缺少 id 字段');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(meta.id)) fail(`任务卡 id "${meta.id}" 不合法：只允许小写字母/数字/短横线（如 fix-presets-merge）`);
  if (!TASK_TYPES.includes(meta.type)) fail(`任务卡 type "${meta.type}" 不合法：允许 ${TASK_TYPES.join(' | ')}`);
  if (!PRIORITIES.includes(meta.priority ?? 'normal')) fail(`任务卡 priority "${meta.priority}" 不合法：允许 ${PRIORITIES.join(' | ')}`);
  if (meta.priority === undefined) meta.priority = 'normal';
  // gate = 本任务允许自动合并的级别上限（实际是否自动由改动分级 classifyChange 决定）：
  //   L3（缺省，最保守）→ 全人工；L1 → L0/L1 改动审查通过即自动；L0 → 仅纯文档/测试自动。
  // L2（核心路径）永人工，声明无意义 → 拒绝并提示。
  if (meta.gate === undefined || meta.gate === null || meta.gate === '') meta.gate = 'L3';
  if (!['L0', 'L1', 'L3'].includes(meta.gate)) {
    fail(`任务卡 gate "${meta.gate}" 不合法：允许 L0 | L1 | L3（缺省 L3=全人工）\nL2 是核心路径（永人工），不允许声明——若你要人工闸门请用 L3。`);
  }
  if (meta.created_by !== undefined && !['human', 'scanner', 'planner'].includes(meta.created_by)) {
    fail(`任务卡 created_by "${meta.created_by}" 不合法：允许 human | scanner | planner`);
  }
  if (!Array.isArray(meta.files_hint) || meta.files_hint.length === 0) {
    fail('任务卡 files_hint 必须是非空数组（glob 列表，供门禁做纯度检查）');
  }
  // 卫生清洗：planner/spec 产出曾把反引号包进 glob（tray-only-mode-t1 实测，samples 形如
  // `- \`src/<area>/x.ts\``），破坏门禁的 glob 匹配——剥掉包装符再入库
  meta.files_hint = meta.files_hint
    .map((h) => String(h).trim().replace(/^[`'"]+/, '').replace(/[`'"]+$/, '').trim())
    .filter(Boolean);
  if (!meta.files_hint.length) {
    fail('任务卡 files_hint 清洗后为空（原值全是反引号/引号/空白）——请写裸 glob，如 src/presets/**');
  }
  if (!Array.isArray(meta.workflows) || meta.workflows.length === 0) {
    fail('任务卡 workflows 必须是非空数组（至少注入 feature-branch）');
  }
  if (meta.ui_check !== undefined && meta.ui_check !== true && meta.ui_check !== false) {
    fail(`任务卡 ui_check "${JSON.stringify(meta.ui_check)}" 不合法：只允许 true | false（缺省不写 = 不跑 UI 冒烟门禁）`);
  }
  // tier：任务等级，对应 workflow.json tiers 键名（凭据/模型在该处声明，键不存在时运行期告警降级）
  if (meta.tier !== undefined && (typeof meta.tier !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(meta.tier))) {
    fail(`任务卡 tier "${JSON.stringify(meta.tier)}" 不合法：只允许小写字母/数字/短横线（如 heavy，对应 workflow.json tiers 键名）`);
  }
  // fastlane（可选布尔，缺省 false）：轻卡快速通道——跳过 LLM 审查子循环省最大开销，
  // 门禁与分级闸门一个不省（失效规则见 orchestrator.mjs cmdRun）。写了非法值按 false
  // 处理并告警（不阻断：fastlane 只是提速档，写错值回常规链路最安全）
  if (meta.fastlane !== undefined && meta.fastlane !== null && typeof meta.fastlane !== 'boolean') {
    console.warn(`[orchestrator] 任务卡 ${meta.id} fastlane "${JSON.stringify(meta.fastlane)}" 不是布尔值——按 false 处理（合法写法：fastlane: true）`);
    meta.fastlane = false;
  }
  meta.fastlane = meta.fastlane === true;
  // scratch_only（可选布尔，缺省 false）：产物只落 worktree 非跟踪区（如 scratch/）、
  // 卡面声明不入库——门禁管道（npm_test/tsc_build 等 repo 改动校验）与 XTE no_commit
  // 规则按此豁免（2026-11-22 bench 发现 1/2：零提交任务被看门狗误杀、未提交产物误入
  // 全量套件）。写了非法值按 false 处理并告警（不阻断：豁免是优惠面，写错回严管最安全）
  if (meta.scratch_only !== undefined && meta.scratch_only !== null && typeof meta.scratch_only !== 'boolean') {
    console.warn(`[orchestrator] 任务卡 ${meta.id} scratch_only "${JSON.stringify(meta.scratch_only)}" 不是布尔值——按 false 处理（合法写法：scratch_only: true）`);
    meta.scratch_only = false;
  }
  meta.scratch_only = meta.scratch_only === true;
  // spec 归属（可选）：spec build 拆出的卡记录所属规格，进度锚 specs/<id>/progress.json 按它寻址
  if (meta.spec !== undefined && meta.spec !== null && meta.spec !== '') {
    if (typeof meta.spec !== 'string' || !TASK_ID_RE.test(meta.spec)) {
      fail(`任务卡 spec "${JSON.stringify(meta.spec)}" 不合法：只允许小写字母/数字/短横线（所属规格 id）`);
    }
  }
  // 调研引用（可选）：feature 提案关联的调研 brief id（research 命令产出）；'todo' = 待派调研
  //（sail 上游管线识别后先跑 researcher 再升级 spec）。不校验 brief 存在性——校验在
  // 消费侧（sailAutoSubmit/specFromDraft，需要 repoRoot），这里只管语法。
  if (meta.research !== undefined && meta.research !== null && meta.research !== '') {
    if (typeof meta.research !== 'string' || (meta.research !== 'todo' && !TASK_ID_RE.test(meta.research))) {
      fail(`任务卡 research "${JSON.stringify(meta.research)}" 不合法：只允许 brief id（小写字母/数字/短横线）或 "todo"`);
    }
  }
  // 量化评分（可选，纯规则消费见 score.mjs）：value/effort/confidence/risk 各 1-3 档
  if (meta.score !== undefined && meta.score !== null) {
    if (typeof meta.score !== 'object' || Array.isArray(meta.score)) {
      fail(`任务卡 score "${JSON.stringify(meta.score)}" 不合法：应是一层嵌套对象（value/effort/confidence/risk 各 1-3）`);
    }
    for (const k of ['value', 'effort', 'confidence', 'risk']) {
      const v = meta.score[k];
      if (v === undefined) continue;
      if (!Number.isInteger(v) || v < 1 || v > 3) {
        fail(`任务卡 score.${k} "${JSON.stringify(v)}" 不合法：只允许 1 | 2 | 3（缺省按 2 计）`);
      }
    }
  }
  // 证据清单（可选，与 score 配套）：一句话一条，调度定序的依据面
  if (meta.evidence !== undefined && meta.evidence !== null) {
    if (!Array.isArray(meta.evidence) || meta.evidence.some((e) => typeof e !== 'string')) {
      fail('任务卡 evidence 不合法：应为字符串数组（每条一句话证据）');
    }
    meta.evidence = meta.evidence.map((e) => e.trim()).filter(Boolean);
    if (!meta.evidence.length) delete meta.evidence;
  }
  const budget = meta.budget && typeof meta.budget === 'object' ? meta.budget : {};
  for (const k of Object.keys(DEFAULT_BUDGET)) requirePositiveInt(budget, k);
  meta.budget = budget;
  return meta;
}

/** 从 markdown 文本解析 + 校验，一步到位。 */
export function loadCard(text, sourceName) {
  const { meta, body } = parseCard(text, sourceName);
  validateCard(meta);
  if (!body.goal) fail(`任务卡${sourceName ? `（${sourceName}）` : ''}缺少 "# 目标" 段落`);
  return { meta, body };
}

// ---------------------------------------------------------------------------
// 队列状态机（文件系统实现）
// ---------------------------------------------------------------------------

export function queueRoot(repoRoot) {
  return path.join(repoRoot, '.agents', 'orchestrator', 'queue');
}

/** 确保 7 个状态目录存在（幂等）。 */
export function ensureQueue(root) {
  for (const s of STATES) fs.mkdirSync(path.join(root, s), { recursive: true });
}

/** 任务卡在某个状态目录下的路径。 */
export function cardPath(root, state, id) {
  return path.join(root, state, `${id}.md`);
}

/** 按 id 扫描全部状态目录找卡片，返回 { state, path } 或 null。 */
export function findCard(root, id) {
  for (const s of STATES) {
    const p = cardPath(root, s, id);
    if (fs.existsSync(p)) return { state: s, path: p };
  }
  return null;
}

/**
 * spec 归属卡（frontmatter 带 spec: <id>）的全局进度锚同步：spec 拆多卡后的完成态
 * 散在 queue 七目录里，progress.json（.agents/orchestrator/specs/<spec>/progress.json）
 * 是跨夜 drain / 断点续跑的机器可读全局视图——卡片迁移时同步对应任务状态。
 * specs/ 与 queue/ 同级，从队列根 ../specs 推导。尽力而为：无 spec 字段 / 进度文件
 * 缺失（旧规格）静默跳过；写失败仅告警，绝不阻断状态机。
 */
function syncSpecProgress(root, id, state) {
  try {
    const card = fs.readFileSync(cardPath(root, state, id), 'utf8');
    const spec = /^spec:\s*([a-z0-9][a-z0-9-]*)\s*$/m.exec(card)?.[1];
    if (!spec) return;
    const file = path.join(root, '..', 'specs', spec, 'progress.json');
    if (!fs.existsSync(file)) return;
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const t = (j.tasks ?? []).find((x) => x && x.card_id === id);
    if (t && t.status !== state) {
      t.status = state;
      j.updated_at = new Date().toISOString();
      fs.writeFileSync(file, `${JSON.stringify(j, null, 2)}\n`);
    }
  } catch (e) {
    console.warn(`[orchestrator] progress.json 同步失败（${id} → ${state}）：${e?.message ?? e}`);
  }
}

/** 迁移任务卡到目标状态目录（校验白名单 + 原子 rename）。 */
export function moveCard(root, id, from, to) {
  if (!STATES.includes(to)) fail(`未知的目标队列状态 "${to}"（允许：${STATES.join(' ')}）`);
  const allowed = TRANSITIONS[from];
  if (!allowed || !allowed.includes(to)) {
    fail(`非法状态迁移 ${from} → ${to}（任务 ${id}）\n允许的迁移：${from} → [${(allowed ?? []).join(', ') || '无（终态）'}]`);
  }
  const src = cardPath(root, from, id);
  if (!fs.existsSync(src)) fail(`任务卡不存在：${src}`);
  fs.renameSync(src, cardPath(root, to, id));
  syncSpecProgress(root, id, to);
}

/** 列出某状态下全部任务卡的 id（按文件名排序）。 */
export function listCards(root, state) {
  const dir = path.join(root, state);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => f.slice(0, -3));
}

const PRIORITY_RANK = { high: 0, normal: 1, low: 2 };

/**
 * 自动调度：取 pending 中下一个该跑的任务（Phase 2，docs 10.3）。
 * 排序：priority（high > normal > low）→ 同优先级内带分卡先于无分卡（带分按 composite
 * 降序，评分规则见 score.mjs；无分按 created_at 升序保持先到先跑）。全无分卡队列与
 * 历史行为一致（score 是插队信号，不是重排器）。
 * 解析/校验失败的卡跳过（留在原地等人工修复，不阻塞队列——drain 靠它避免死循环）。
 * opts.skipIds：调用方显式排除的 id 集合（drain 的引水闸跳过——待人工确认的卡
 * 留在 pending/ 不派发，队列顺序不因跳过而改变）。返回 { id, meta } 或 null。
 */
export function pickNextCard(root, opts = {}) {
  const skip = opts.skipIds;
  let best = null;
  for (const id of listCards(root, 'pending')) {
    if (skip?.has(id)) continue;
    try {
      const text = fs.readFileSync(cardPath(root, 'pending', id), 'utf8');
      const { meta } = loadCard(text, `${id}.md`);
      const key = [PRIORITY_RANK[meta.priority] ?? 1, ...orderKey(meta)];
      const better =
        !best ||
        key[0] < best.key[0] ||
        (key[0] === best.key[0] && keyLess(key.slice(1), best.key.slice(1)));
      if (better) best = { id, meta, key };
    } catch {
      continue; // 损坏卡：人工修（status 可见），不阻塞调度
    }
  }
  return best ? { id: best.id, meta: best.meta } : null;
}
