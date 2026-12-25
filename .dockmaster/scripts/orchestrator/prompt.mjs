// prompt.mjs — worker / reviewer / fixup prompt 组装 + 输出契约块解析。
// 设计见 docs 5.5（五层 prompt 结构、输出契约）与 5.8（审查 prompt 复用
// .dockmaster/workflows/code-review.md 的固化模板）。

import fs from 'node:fs';
import path from 'node:path';
import { toIsoLocal } from './events.mjs';
import { splitAcceptanceItems } from './queue.mjs';
import { readMemoryIndex } from './memory-store.mjs';
import { loadWorkflowConfig } from '../workflow-config.mjs';

/** worker 结束前必须产出的契约块标记（fenced code block 的语言名）。 */
export const RESULT_MARKER = 'agents-result';

/**
 * 系统层仓库约定文档（workflow.json onboardingDocs，缺省 ["AGENTS.md"]）。
 * 可移植红线（2026-12-05 缺陷修复）：此前 8 处裸读 AGENTS.md 无守卫，无该文件的仓库
 * run/intent/propose/spec/research 全线 ENOENT——现在文档缺失时降级为红线摘要，绝不崩。
 * 返回 { label, body }：单文档直出全文（与历史逐字节一致）；多文档按 `## <文档名>` 分节；
 * 全缺 → 降级文案 + reviewNotes 红线（配置驱动的 fail-open 兜底）。
 */
function sysLayer(repoRoot) {
  const cfg = loadWorkflowConfig(repoRoot);
  const docs = Array.isArray(cfg.onboardingDocs) && cfg.onboardingDocs.length ? cfg.onboardingDocs : ['AGENTS.md'];
  const found = [];
  for (const name of docs) {
    try {
      found.push({ name, text: fs.readFileSync(path.join(repoRoot, name), 'utf8') });
    } catch {
      /* 缺失/不可读：跳过，走降级文案 */
    }
  }
  const label = found.length ? found.map((d) => d.name).join(' + ') : docs.join(' + ');
  let body0;
  if (found.length === 1 && found[0].name === 'AGENTS.md') {
    body0 = found[0].text;
  } else if (found.length) {
    body0 = found.map((d) => `## ${d.name}\n\n${d.text}`).join('\n\n');
  } else {
    const notes = String(cfg.reviewNotes ?? '').trim();
    body0 = `（本仓库未提供约定文档（onboardingDocs：${docs.join('、')}）。先读 README 与任务卡背景了解项目；硬红线${notes ? `：${notes}` : '（reviewNotes 未配置）：只做任务卡范围内的事，验收标准全绿才算完成'}。）`;
  }
  // T-8 阶段二：项目策展记忆索引（project/memory/MEMORY.md）存在才追加——缺失时 body
  // 与历史逐字节一致（零回归面，含「单文档直出全文」的历史约定）。冻结快照式：prompt
  // 组装时读一次，会话中途不更新；条目全文由 boat 按索引路径自读（worktree 内即
  // project/memory/entries/<slug>.md，被跟踪文件 worktree 天然携带）。
  const mem = cfg.memory?.injection === false ? null : readMemoryIndex(repoRoot);
  return { label, body: mem ? `${body0}\n\n${mem}` : body0 };
}

/**
 * docs-style V2：读式样模板（templates/docs/<name>）供 prompt 追加式注入。
 * 缺失返回 ''——调用方以「缺失即与历史逐字节一致」的零回归口径拼接（与策展记忆注入
 * 同款）；模板是式样样例不是校验契约，冲突时以产出契约与 conventions/ 规约为准。
 */
function readDocTemplate(repoRoot, name) {
  try {
    return fs.readFileSync(path.join(repoRoot, '.dockmaster', 'templates', 'docs', name), 'utf8');
  } catch {
    return '';
  }
}

/**
 * 组装 worker prompt（五层结构，docs 5.5）。
 * @param {object} card loadCard 的返回值 { meta, body }
 * @param {{ repoRoot: string, worktreePath?: string, playbooksDir: string, buildCmd?: string | null }} ctx
 *   buildCmd = workflow.json 构建门禁命令（2026-12-05 可移植注入：非 npm 项目不再看到 npm 字面；
 *   null/缺省 = 通用描述）。
 */
export function buildWorkerPrompt(card, ctx) {
  const { meta, body } = card;
  const parts = [];

  // [系统层] 仓库约定文档全文（onboardingDocs，缺省 AGENTS.md；缺失降级不崩——可移植红线）
  const sys = sysLayer(ctx.repoRoot);
  parts.push(`# 系统层：仓库约定（${sys.label}，必须全文遵守）\n\n${sys.body}`);

  // [流程层] 任务卡 workflows 命中的 playbook 全文
  for (const name of meta.workflows) {
    const p = path.join(ctx.playbooksDir, `${name}.md`);
    if (!fs.existsSync(p)) throw new Error(`任务卡 workflows 引用的 playbook 不存在：${p}`);
    parts.push(`# 流程层：playbook「${name}」\n\n${fs.readFileSync(p, 'utf8')}`);
  }

  // [任务层] 目标 / 验收标准 / 红线 / 航次计划（可选）/ 背景
  parts.push(
    `# 任务层：本次任务（${meta.id}，类型 ${meta.type}）\n\n` +
      `## 目标\n${body.goal}\n\n## 验收标准（orchestrator 会机器验证，务必逐条满足）\n${body.acceptance}\n\n` +
      (body.redlines ? `## 红线（违反任一条任务直接失败）\n${body.redlines}\n\n` : '') +
      (body.plan ? `## 航次计划（按检查点推进；偏离航线时在 NOTES.md 说明原因）\n${body.plan}\n\n` : '') +
      (body.goalsAlign ? `## 罗盘对齐（与项目目标面的关系）\n${body.goalsAlign}\n\n` : '') +
      (body.background ? `## 背景\n${body.background}\n\n` : '')
  );

  // [环境层] worktree 绝对路径 + headless 权限形态约定（2026-10 实跑教训：
  // worker 惯用 `git -C <绝对路径>` 而 headless 白名单按命令前缀匹配，-C 形态
  // 不在白名单内被自动拒绝，白白烧预算——禁用 -C，shell 一律以当前目录执行）
  parts.push(
    `# 环境层：工作目录\n\n` +
      `你的工作目录（worktree）是：${ctx.worktreePath}\n` +
      `所有编辑必须使用此目录下的绝对路径，禁止改动主仓库或任何其他 worktree 的文件。\n` +
      `shell 命令一律以当前目录执行：git 直接写 \`git add / git commit / git diff / git status / git rebase\`，**禁止 \`git -C <路径> <子命令>\` 形态**\n` +
      `（headless 权限白名单按命令前缀匹配，-C 形态会被自动拒绝）。未列入白名单的命令（如 node/powershell 直调）同样会被拒。\n` +
      `**一次工具调用只发一条 shell 命令**：不要用 ; / && / | 把多条命令拼在一起——复合命令会被权限系统按「multiple operations」整体拒绝。`
  );

  // [纪律层] 长时自治运行的结束纪律（Anthropic 长时程 harness 结论 + 实跑教训：
  // worker 被权限拒绝后换形态重试 15+ 次并派子代理同拒，烧穿预算零产出）。
  // 第 0 条复诵协议（closed-loop repeat-back）：接收方用自己的话复述指令，发送方
  // 核对一致后放行——把「理解错方向」拦在开工前，而不是烧完预算才发现。
  // 构建命令经 ctx.buildCmd 注入（workflow.json buildCmd，2026-12-05 可移植收口：
  // 非 npm 项目不再看到 npm 字面）——缺省回落通用描述（无 build 门禁的项目语义更准）。
  const buildStep = ctx?.buildCmd
    ? `\`${ctx.buildCmd}\`（或验收标准指定的构建/类型检查命令）`
    : '构建/类型检查命令（以验收标准与仓库约定指定的为准；项目未配置 buildCmd 时以测试门禁为准）';  parts.push(
    `# 结束纪律（必须遵守）\n\n` +
      `0. 开工第一件事：把托运单**复诵**进 NOTES.md——目的地（目标）、交货标准（验收标准）、禁航区（红线）、航次计划各一行。船长（编排器）与验船师会核对复诵与执行是否一致；复诵即承诺。\n` +
      `0.5. 任务理解回执（先理解后干活，防「主体偷换」）：把需求分解为四要素——主体（做的是什么东西/谁）、动作（对它做什么）、载体（在什么上面做）、验收外观（做成什么样算对），并与任务层背景里的原始需求原文逐字对照。主体不是常识实体、或与认知冲突、或卡面与原文矛盾时：先停下查证，结论连同来源写进 NOTES.md；查证失败按第 4 条报 status: stuck 要信息——禁止猜一个占位主体硬干到底。卡面查证资料只是起点：开工前独立检索核验主体典型特征（含「哪些明显不属于它」），矛盾以调研为准并上报——先调研，后动工。换主体/换皮任务做**残留盘点**三分类（主体固有保留或修正 / 无冲突活动配件可留 / 旧主体遗留特征清除，「可保留」授权不豁免主体一致性）与**关联内容全量过滤**（标题/文案/aria/注释同步更新，grep 旧主体名归零）。造型/视觉任务验收=**可测量指标**（比例/尺寸/色值/官方形象），形容词不算；可渲染的必须渲染对照。以上检查的机器清单随卡下发时：交付前必须跑 \`node <repoRoot>/.dockmaster/scripts/ship-selfcheck.mjs <清单路径>\`，输出全绿并原文贴进报告才算完成，先修再报——检查动作以脚本为准，本条只管意图。所有未逐字采纳的假设列清单写 NOTES.md：可带假设，不许带未申报的假设。\n` +
      `1. 报告 done 之前，亲自跑一遍测试命令（见验收标准）确认全绿；代码类改动再跑 ${buildStep} 确认编译通过——orchestrator 会机器复核，自报与实测不符时以实测为准。\n` +
      `2. 收尾现场干净：本卡全部改动已在 worktree 内 git add + git commit，NOTES.md 已更新。\n` +
      `3. 只做本卡范围内的事（对照验收标准与预期改动范围）：不顺手重构、不修无关问题——越界改动会被门禁打回。\n` +
      `4. 权限拒绝熔断：同一条 shell 命令被权限系统拒绝满 2 次，立即停止重试（不要换写法绕过、不要派子代理），\n` +
      `   在 NOTES.md 列出被拒命令原文，然后按契约层输出 status: stuck 的结果块——拒绝通常是环境缺配置，重试只烧预算。`
  );

  // [契约层] 输出契约
  const contractFence = '```';
  parts.push(
    `# 契约层：结束前必须输出结果块\n\n` +
      `任务收尾时（提交完成之后），在回复的**最末尾**输出一个 fenced block：\n\n` +
      `${contractFence}${RESULT_MARKER}\n` +
      `status: done | stuck\n` +
      `summary: 一句话说明做了什么\n` +
      `files_changed: ["相对 worktree 的路径", ...]\n` +
      `tests: pass | fail\n` +
      `acceptance: <已满足的验收条数>/<总条数>（如 2/3）\n` +
      `notes_updated: true | false\n` +
      `${contractFence}\n\n` +
      `- status=stuck 表示你无法继续（缺信息/遇到红线/反复失败），此时必须在 NOTES.md 留全现场。\n` +
      `- acceptance 逐条对照任务层验收标准如实申报（如 1/3）；申报有缺口会直接送返工，\n` +
      `  虚报满额会被门禁与审查实测打回——如实报告即可。\n` +
      `- 无论自报什么，orchestrator 都会亲自跑门禁验证；自报不可信，如实报告即可。`
  );

  return parts.join('\n\n---\n\n');
}

/**
 * 大 prompt 落文件（D17）后的收缩正文：全文文件引用 + 要点摘要（worktree 路径 / 目标 /
 * 验收标准 / 红线）+ 契约块模板。完整简报（AGENTS.md 系统层 / playbook 流程层 / 结束纪律 /
 * 交接班单 / follow-up 全文）在 promptPath，worker 开工前必须先读它——正文只保留「开工即需」
 * 的最小面，体量恒小于 zcode argv 上限（30k），escalation 换船退为最后兜底。
 * 简报文件是编排器落的只读输入（logs/<taskId>/prompt-full.md，.dockmaster/state/logs 已
 * gitignore，不进 worktree、不污染 diff/审查面）；本摘要与全文冲突时以全文为准。
 * @param {object} p { promptPath, card, ctx?, originalChars }
 */
export function buildPromptFileRefBody({ promptPath, card, ctx, originalChars = 0 }) {
  const { meta, body } = card;
  const contractFence = '```';
  return (
    `# 任务层：本次任务（${meta.id}，类型 ${meta.type}）\n\n` +
    `你的完整任务简报已由编排器写入文件（${originalChars} 字符）：\n${promptPath}\n\n` +
    `**开工第一件事：先用 Read 工具读完该文件全文并逐条遵守**——它包含仓库约定（onboarding 文档）、\n` +
    `playbook 流程层、结束纪律与本契约的完整版；该文件是只读输入，不要修改它。与本摘要冲突时以全文为准。\n\n` +
    (ctx?.worktreePath
      ? `你的工作目录（worktree）是：${ctx.worktreePath}\n` +
        `所有编辑必须使用此目录下的绝对路径，禁止改动主仓库或任何其他 worktree 的文件。\n\n`
      : '') +
    `## 目标（摘要）\n${body.goal}\n\n## 验收标准（orchestrator 会机器验证，务必逐条满足）\n${body.acceptance}\n\n` +
    (body.redlines ? `## 红线（违反任一条任务直接失败）\n${body.redlines}\n\n` : '') +
    `# 契约层：结束前必须输出结果块\n\n` +
    `任务收尾时（提交完成之后），在回复的**最末尾**输出一个 fenced block（字段说明见简报文件）：\n\n` +
    `${contractFence}${RESULT_MARKER}\n` +
      `status: done | stuck\n` +
      `summary: 一句话说明做了什么\n` +
      `files_changed: ["相对 worktree 的路径", ...]\n` +
      `tests: pass | fail\n` +
      `acceptance: <已满足的验收条数>/<总条数>（如 2/3）\n` +
      `notes_updated: true | false\n` +
      `${contractFence}\n`
  );
}

/**
 * 组装 reviewer prompt（全新上下文只读审查，复用 code-review.md 模板骨架）。
 * @param {object} card 任务卡
 * @param {string} diff `git diff <base>...HEAD` 全文
 * @param {string} redlines 项目红线文本（workflow.json reviewNotes；缺省 = 不列具体红线）
 * @param {string} discipline 审查纪律文本（如 REVIEW.md 摘要；缺省 = 不注入——
 *   与人工/PR 审查同一套失败形态与红线标准，异构引擎 + 同一纪律）
 * @param {object} reviewContext 可选审查上下文 { notesRecap?, recitationFact?, memoryIndexText? }：
 *   notesRecap = worktree NOTES.md 复诵段（截 800 字）；recitationFact = 编排器确定性
 *   预检事实句（复诵缺失/疑似模板）；memoryIndexText = 项目策展记忆索引全文（T-8 阶段二，
 *   readMemoryIndex 产物或 null）。都以事实形式交给 reviewer 裁决，不直接阻断。
 */
export function buildReviewerPrompt(card, diff, redlines = '', discipline = '', reviewContext = {}) {
  const { meta, body } = card;
  const accItems = splitAcceptanceItems(body.acceptance);
  const accList = accItems.length
    ? accItems.map((it, i) => `   ${i + 1}. ${it}`).join('\n')
    : `   （验收标准为空——请评估目标本身是否可验证）`;
  const reciteNote = (reviewContext.notesRecap || reviewContext.recitationFact)
    ? `\n5. **复诵核对**：worker 开工时按纪律第 0 条把目标/验收/红线/计划复诵进了 NOTES.md。请核对复诵与卡内容、实际 diff 是否一致——复诵与实际改动矛盾计阻塞项。\n` +
      (reviewContext.recitationFact ? `   编排器预检事实：${reviewContext.recitationFact}\n` : '') +
      (reviewContext.notesRecap ? `   <NOTES.md 复诵段（截 800 字）>\n${reviewContext.notesRecap}\n   </NOTES.md>\n` : '')
    : '';
  const plannerNote =
    meta.created_by === 'planner'
      ? `\n- **本任务卡由 Planner 自动生成**：请额外评估「验收标准」本身的完备性——是否空洞（如只有"测试全绿"而无具体行为断言）、是否真正覆盖了意图、是否存在 Planner 幻觉（引用不存在的文件/端点）。验收标准不合格同样计阻塞项。\n`
      : '';
  const redlineNote = redlines ? `（${redlines}）` : '';
  const disciplineNote = discipline
    ? `\n# 审查纪律（与人工/PR 审查同一标准）\n\n${discipline}\n`
    : '';
  const backgroundNote = body.background
    ? `\n# 背景与原始需求（保真度对照基准）\n\n${body.background}\n\n`
    : '';
  const goalsNote = body.goalsAlign
    ? `\n# 罗盘对齐（本卡与项目目标面的关系）\n\n${body.goalsAlign}\n\n`
    : '';
  // T-8 阶段二：策展记忆索引注入（reviewer 不经 sysLayer，走 reviewContext 单独传）。
  // 决策者拿同一份事实面：历史批示偏好/项目决策可作审查视角，软约束不覆盖红线与验收标准。
  const memoryNote = reviewContext.memoryIndexText ? `\n${reviewContext.memoryIndexText}\n` : '';
  return (
    `请审查这个 diff。任务目标是：${body.goal}\n\n` +
    `请检查（维度 0 一票否决——交付物再精致，主体做错了就是零分）：\n` +
    `0. 需求保真度：交付物的主体与行为是不是需求要的那个东西——有没有偷换概念（把 A 做成 B）、\n` +
    `   擅自把需求主体替换成占位/近似物、缩水核心动作？逐项对照下方背景节（如有）的原始需求核对；\n` +
    `   主体不符直接计阻塞项，不因实现质量高而放行。换主体类任务的审查范围是**与主体关联的全部内容**\n` +
    `   （形体、标题、页面文案、aria 标签、气泡、代码注释）——不是只审 diff 触碰面：主体名或用户可见\n` +
    `   文案漏改计阻塞项，纯注释漏改计建议项。造型/视觉类交付对照**可测量指标**审查（比例/尺寸/色值），\n` +
    `   可渲染的必须实际渲染对照（截图/elementsFromPoint），只核代码不自证观感；指标不达计阻塞项。\n` +
    `   卡随附 ship-selfcheck 机器清单时：审查前**独立重跑**同一脚本（node <repoRoot>/.dockmaster/scripts/ship-selfcheck.mjs <清单>），\n` +
    `   以自己的机器结果为准，不采信施工船转述；脚本失败按脚本行号定位计阻塞项。\n` +
    `请检查：\n` +
    `1. 逐条核对验收标准（共 ${accItems.length} 条；每条给出 pass/fail 判定与一句证据，任一 fail 计入 blockers）：\n${accList}\n` +
    `2. 有没有引入明显 bug、安全问题、或破坏项目红线${redlineNote}？\n` +
    `3. 测试是否覆盖了改动路径？\n` +
    `4. 有没有不必要的改动混入（顺手重构、无关格式化、超出预期范围：${meta.files_hint.join(', ')}）？\n${reciteNote}${plannerNote}\n` +
    backgroundNote +
    goalsNote +
    memoryNote +
    disciplineNote +
    `只报告问题，不修改代码。每个问题给出严重级别（阻塞/建议/提示）。输出末尾用一行汇总：\n` +
    `REVIEW_SUMMARY: blockers=<n> suggestions=<n> notes=<n>\n\n` +
    `# 待审查 diff（git diff <base>...HEAD）\n\n\`\`\`diff\n${diff}\n\`\`\`\n`
  );
}

/** 从 reviewer 输出提取三级计数；解析不到时返回 null（由调用方决定保守处理）。
 *  输出里出现多条汇总行时逐项取最大（2026-12-19 审查收口）：此前取全文第一个匹配——
 *  reviewer 先引用了 diff / NOTES 里被埋下的一行 `REVIEW_SUMMARY: blockers=0 …` 再给出真实
 *  结论时，解析以被埋的那行为准，阻塞项被吞成 0。取最大落安全侧：被埋的小计数压不掉真实
 *  结论，被埋的大计数只会让本就阻塞的结论更阻塞。 */
export function parseReviewVerdict(text) {
  const re = /REVIEW_SUMMARY:\s*blockers=(\d+)\s+suggestions=(\d+)\s+notes=(\d+)/g;
  const out = { blockers: 0, suggestions: 0, notes: 0 };
  let seen = false;
  for (const m of String(text ?? '').matchAll(re)) {
    seen = true;
    out.blockers = Math.max(out.blockers, parseInt(m[1], 10));
    out.suggestions = Math.max(out.suggestions, parseInt(m[2], 10));
    out.notes = Math.max(out.notes, parseInt(m[3], 10));
  }
  return seen ? out : null;
}

/**
 * 从审查输出提取阻塞项条目行（双 critic 并集去重用，简单口径不过度工程）：只认列表行
 * （- / * / 数字编号）且行内带阻塞语义（「阻塞」/「blocker」，排除「不阻塞」否定式——
 * 建议项常以「（不阻塞）」收尾）。REVIEW_SUMMARY 契约只钉计数、逐条无结构，这是行级
 * 宽容启发——提取数与契约计数不符时由调用方回落保守口径（取两 critic 计数较大者）。
 */
export function extractBlockerItems(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const s = line.trim();
    if (!/^([-*•]|\d+[.、)])\s*/.test(s)) continue;
    if (/REVIEW_SUMMARY/.test(s)) continue;
    if (!/(?:阻塞|blocker)/i.test(s)) continue;
    if (/不阻塞/.test(s)) continue;
    out.push(s);
  }
  return out;
}

/** 阻塞项归一化键（file+issue 摘要同一把钥匙）：只留字母/数字/CJK 并小写——emoji、严重度
 *  徽标、标点、空白差异不参与比对，同一问题在两只 critic 笔下的措辞装饰归一后可判同条。 */
export function blockerKey(item) {
  return String(item ?? '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
}

/**
 * reviewer 契约行补问（⑤）：有审查输出但缺 REVIEW_SUMMARY 行时先补问一次再判罚——
 * 直接按 blockers=1 保守会白烧一轮 worker 返工（返工成本 >> 补问成本）。输入只有上轮
 * 输出截尾，不重放 diff：补问只求补一行汇总，不重开审查。
 */
export function buildReviewRetryPrompt(prevOutput) {
  const fence = '```';
  const tail = String(prevOutput ?? '').split('\n').slice(-60).join('\n');
  return (
    `你上一轮的审查输出缺少末尾汇总行。请只补输出这一行，不要重复审查、不要输出其他内容：\n\n` +
    `REVIEW_SUMMARY: blockers=<n> suggestions=<n> notes=<n>\n\n` +
    `（blockers = 阻塞项数量；若你上轮未发现阻塞项则 blockers=0。）\n\n` +
    `# 你上一轮的输出（截尾 60 行）\n\n${fence}\n${tail}\n${fence}\n`
  );
}

/**
 * 解析 worker 契约块的 acceptance 申报（"m/n" 形态）；解析不出返回 null
 * （旧契约块 / 自由文本兼容——申报对账只对能解析的申报生效）。
 */
export function parseAcceptanceDeclared(value) {
  const m = /^(\d+)\s*\/\s*(\d+)$/.exec(String(value ?? '').trim());
  if (!m) return null;
  const met = parseInt(m[1], 10);
  const total = parseInt(m[2], 10);
  // 倒挂申报（met > total，如 "5/2"）不可信：与「解析不出」同路径返回 null（对账
  // 跳过）——照单全收会让「完成数超过总数」的假申报绕过对账定罪。
  if (met > total) return null;
  return Number.isFinite(met) && Number.isFinite(total) && total > 0 ? { met, total } : null;
}

/**
 * 复诵核对（closed-loop repeat-back 的机器面）：识别 worktree NOTES.md 是否执行了
 * 纪律第 0 条的复诵协议。只产出「事实」供 reviewer 裁决，不直接阻断——自报不可信
 * 原则下复诵缺失本身不定罪，但必须照亮。双探针启发式：
 * ① 复诵关键词（目的地/交货标准/禁航区/航次计划——start 模板不含这些词，命中即人写）；
 * ② 目标文本重叠（目标前 12 字归一化后出现在 NOTES 里 = 用自己的话复述了目标）。
 * @param {string} notes worktree NOTES.md 全文（可为空）
 * @param {object} card loadCard 返回值 { meta, body }
 * @returns {{ present: boolean, fact: string }} fact = '' 表示复诵在且非模板；否则为注入 reviewer 的事实句
 */
export function checkRecitation(notes, card) {
  const text = String(notes ?? '');
  if (!text.trim()) return { present: false, fact: 'NOTES.md 不存在或为空——复诵协议未执行。' };
  const RECAP_MARKERS = ['目的地', '交货标准', '禁航区', '航次计划'];
  if (RECAP_MARKERS.filter((k) => text.includes(k)).length >= 2) return { present: true, fact: '' };
  const norm = (s) => String(s ?? '').replace(/[\s\p{P}\p{S}]+/gu, '');
  const goalKey = norm(card?.body?.goal).slice(0, 12);
  if (goalKey.length >= 6 && norm(text).includes(goalKey)) return { present: true, fact: '' };
  const templateOnly = text.includes('<一句话说明') || text.includes('船位（已完成）：');
  return {
    present: false,
    fact: templateOnly
      ? 'NOTES.md 仍是 start 模板原文——复诵协议未执行（纪律第 0 条）。'
      : 'NOTES.md 有内容但未检测到复诵段（复诵关键词与目标文本重叠均未命中）。',
  };
}

// ---------------------------------------------------------------------------
// fixup 三段定向上下文（2026-11-15 质量专项 P1-⑦）：返工 prompt 原来只带尾 200 行，
// 根因（首个错误）在输出头部时被整体截掉，返工船修不到点白烧轮次。三段各带小节
// 标记（selfcheck/测试按前缀 grep）与单段截断上限；任一段来源缺失就位留说明行
// ——优雅降级不报错，prompt 形状稳定（调用方不传上下文也兼容）。
// ---------------------------------------------------------------------------

/** fixup 单段上下文截断上限（字符）：三段合计 ≤ 12KB，尾 200 行块独立不受影响。 */
export const FIXUP_SECTION_CAP_CHARS = 4096;

/** 三段小节标题（文案即用途说明；改文案须同步 selfcheck 清单与测试锚点）。 */
export const FIXUP_GATE_HEADING = '### 门禁摘要（哪个 gate、按什么标准失败）';
export const FIXUP_FIRST_ERROR_HEADING = '### 首个错误（测试输出第一条 FAIL/AssertionError 及其上下文，非末尾堆栈）';
export const FIXUP_PREV_RESULT_HEADING = '### 上轮 result block（上轮 worker 的结果申报，防重复劳动）';

/** 首个错误行的匹配形态（行级测试，取输出中最早命中的行）。 */
const FIRST_ERROR_PATTERNS = [
  /\bFAIL\b/, // vitest/jest 失败行（FAIL  test/xxx.test.ts > ...）
  /AssertionError/, // node assert / jest 断言错误
  /\bError:/, // 裸 Error: 行（node/tsc/eslint 常见，含 TypeError:/SyntaxError: 等）
  /^\s*[✗×✘]\s/, // 失败标记行
  /^npm ERR!/, // npm 命令失败
];

/**
 * 提取首个错误段：完整失败输出（非尾 200 行）中第一条失败行 + 前后少量上下文。
 * 预算先保错误行本体（根因所在），后置/前置上下文按剩余预算逐行回填——超长行
 * 不吃掉错误行本体，且返回值恒 ≤ cap。提取不到返回 null（调用方降级为说明行）。
 */
export function extractFirstError(output, { before = 4, after = 6, cap = FIXUP_SECTION_CAP_CHARS } = {}) {
  const lines = String(output ?? '').replace(/\r\n/g, '\n').split('\n');
  const idx = lines.findIndex((l) => FIRST_ERROR_PATTERNS.some((re) => re.test(l)));
  if (idx < 0) return null;
  let body = lines[idx];
  if (body.length > cap) body = body.slice(0, cap); // 单行超长极端态：保行头（路径+消息多在行首）
  let budget = cap - body.length;
  const kept = [];
  for (let i = idx + 1; i <= idx + after && i < lines.length; i++) {
    if (lines[i].length + 1 > budget) break;
    kept.push(lines[i]);
    budget -= lines[i].length + 1;
  }
  const prefix = [];
  for (let i = Math.min(before, idx) - 1; i >= 0; i--) {
    if (lines[i].length + 1 > budget) break;
    prefix.unshift(lines[i]);
    budget -= lines[i].length + 1;
  }
  return [...prefix, body, ...kept].join('\n');
}

/** 渲染上轮 result block（parseResultBlock 的产出）为 key: line 文本；空值返回 null。 */
export function formatPrevResult(prevResult) {
  if (!prevResult || typeof prevResult !== 'object') return null;
  const lines = Object.entries(prevResult)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? JSON.stringify(v) : String(v)}`);
  return lines.length ? lines.join('\n') : null;
}

/** 单段截断：超上限从头截断（根因信息多在段首），末尾标注截断事实。 */
function capSection(text, cap = FIXUP_SECTION_CAP_CHARS) {
  const s = String(text ?? '');
  return s.length <= cap ? s : `${s.slice(0, cap)}\n…（超 ${cap} 字符已截断）`;
}

/**
 * 组装 fixup 三段定向上下文：门禁摘要 / 首个错误 / 上轮 result block。
 * @param {object} p { gateName?, gateCriteria?, failureOutput?, prevResult? }
 *   gateName/gateCriteria：失败门禁名与校验口径一行（orchestrator runGates 返回，
 *   acceptance_gap/review_blockers 为等价触发源说明）；failureOutput：完整失败输出
 *   （首个错误从全量提取，不受尾 200 行截断影响）；prevResult：上轮 worker 契约块
 *   （parseResultBlock 的产出）。全部可选——缺失即段内说明行降级。
 */
export function buildFixupContextSections({ gateName, gateCriteria, failureOutput, prevResult } = {}) {
  const fence = '```';
  const gate = String(gateName ?? '').trim();
  const criteria = String(gateCriteria ?? '').trim();
  const firstErr = extractFirstError(failureOutput);
  const prev = formatPrevResult(prevResult);
  const gateSection =
    (gate ? `- 失败门禁：${gate}\n` : '- 失败门禁：（本轮失败非门禁触发或记录缺失）\n') +
    (criteria ? `- 校验口径：${capSection(criteria)}\n` : '- 校验口径：（未取得——以下方失败输出为准）\n');
  const firstErrorSection = firstErr
    ? `${fence}\n${capSection(firstErr)}\n${fence}\n`
    : '（未能从失败输出提取首个错误：未发现失败行形态——根因请直接看下方尾部 200 行）\n';
  const prevResultSection = prev
    ? `上轮 worker 契约块申报如下（自报不可信，仅防重复劳动——上轮已做的别重做）：\n${fence}\n${capSection(prev)}\n${fence}\n`
    : '（未取得上轮 result block：无上轮申报记录——以下方失败输出与 NOTES.md 为准）\n';
  return (
    `${FIXUP_GATE_HEADING}\n${gateSection}\n` +
    `${FIXUP_FIRST_ERROR_HEADING}\n${firstErrorSection}\n` +
    `${FIXUP_PREV_RESULT_HEADING}\n${prevResultSection}`
  );
}

/**
 * 组装 fixup prompt（调试子循环 / 审查返工共用：三段定向上下文 + 失败输出尾部注入，
 * 同 worktree 续做）。fixupCtx 可选：不传时三段以说明行降级，基础形状与历史一致。
 * @param {string} reasonTag 'test_failure' | 'build_failure' | 'review_blockers' | 'acceptance_gap'
 * @param {object} fixupCtx 可选 { gateName?, gateCriteria?, prevResult? }
 */
export function buildFixupPrompt(card, ctx, reasonTag, failureOutput, iteration, fixupCtx = {}) {
  const tail = failureOutput.split('\n').slice(-200).join('\n');
  return (
    `${buildWorkerPrompt(card, ctx)}\n\n---\n\n` +
    `# Fixup 指令（第 ${iteration} 次返工）\n\n` +
    `你此前报告完成，但自动验证未通过（原因：${reasonTag}）。请在同一 worktree 内继续修复，\n` +
    `修复后重新提交，并再次按契约层要求输出结果块。先读下方三段定向上下文（首个错误取自\n` +
    `完整失败输出，不被尾部 200 行截掉），再按需看失败输出全文：\n\n` +
    `${buildFixupContextSections({ failureOutput, ...fixupCtx })}\n\n` +
    `## 失败输出（截取尾部 200 行）\n\n` +
    '```\n' +
    `${tail}\n` +
    '```\n'
  );
}

/**
 * 合并回炉的定向上下文段（2026-12-12 冲突自愈）：预整合 / 合并列车发现分支 rebase 到最新基准
 * 时冲突，或同步后整合验证失败，卡打回 worker 重做时注入**首个**会话（之后不再重复——回炉
 * 说明不是卡的长期约束，不该像 follow-up 那样每个会话边界都重申）。
 * 解决冲突要 worker 自己跑 git rebase：claude-headless 白名单已放行（BASE_TOOL_PATTERNS）。
 * @param {object} info { kind: 'conflict'|'verification_failed', baseBranch, attempt, max,
 *   behindCommits?, files?, upstreamCommits?, failedCmd?, outputTail? }
 */
export function mergeReworkSection(info) {
  const { kind, baseBranch, attempt, max } = info;
  const head = `# Fixup 指令（合并回炉，第 ${attempt}/${max} 次）\n\n`;
  if (kind === 'verification_failed') {
    const tail = String(info.outputTail ?? '').split('\n').slice(-60).join('\n');
    return (
      head +
      `你的分支在与已合并的改动整合后，验证命令没有通过（"${info.failedCmd ?? 'testCmd'}"）。多半是基准分支上别人的改动\n` +
      `与你的改动语义上不合（文本合得上、行为合不上），或是你依赖的接口在基准上变了。\n\n` +
      `## 怎么做\n\n` +
      `1. 在 worktree 内执行 \`git rebase ${baseBranch}\` 同步到最新基准（每次工具调用只发一条命令；有冲突就逐个\n` +
      `   文件解决后 \`git add <文件>\`，再 \`git rebase --continue\`）。\n` +
      `2. 重跑验收标准里的测试命令，对照下方失败输出定位修复；修复照常提交。\n` +
      `3. 更新 NOTES.md，按契约层输出结果块。\n\n` +
      (tail ? `## 失败输出（尾部）\n\n\`\`\`\n${tail}\n\`\`\`\n` : '')
    );
  }
  const files = info.files ?? [];
  return (
    head +
    `你的分支需要在合入前先同步到最新的 ${baseBranch}，但 rebase 时出现了冲突：基准分支在你开工后前进了\n` +
    `${info.behindCommits ?? '若干'} 个提交，其中有人改到了你也改过的文件。你的提交完好（现场已还原到 rebase 前）。\n\n` +
    `## 冲突文件（${files.length} 个）\n\n${files.map((f) => `- ${f}`).join('\n')}\n\n` +
    (info.upstreamCommits?.length ? `## 基准分支上动了这些文件的提交\n\n${info.upstreamCommits.map((c) => `- ${c}`).join('\n')}\n\n` : '') +
    `## 怎么做\n\n` +
    `1. 在 worktree 内执行 \`git rebase ${baseBranch}\`（每次工具调用只发一条命令）。\n` +
    `2. 逐个文件解决冲突：\`git status\` 看未合并清单，读懂两边各自的意图后把二者合起来，不要整段取舍；\n` +
    `   解决一个就 \`git add <文件>\`。\n` +
    `3. 全部解决后 \`git rebase --continue\`；rebase 中途再次停下就重复第 2 步。\n` +
    `4. 同步完成后重跑验收标准里的测试命令确认全绿；需要的适配改动照常提交。\n` +
    `5. 更新 NOTES.md，按契约层输出结果块。\n\n` +
    `解决不了（看不懂对方的改动，或两侧意图确实互斥）就输出 status: stuck 的结果块，并在 NOTES.md 写清\n` +
    `卡在哪个文件的哪一段——不要硬选一边。\n`
  );
}

/** 闭环内（预整合 / finish 时）发现 rebase 冲突、打回 worker 重做时用的完整 prompt：任务层 + 回炉段。 */
export function buildMergeConflictPrompt(card, ctx, info) {
  return `${buildWorkerPrompt(card, ctx)}\n\n---\n\n${mergeReworkSection({ kind: 'conflict', ...info })}`;
}

/**
 * 把 follow-up 条目追加到 prompt 尾部（订阅直通：任务进行中下达的补充指令在
 * 会话边界送达 worker）。一律追加在尾部——任务层及之前的字节序列保持稳定，
 * provider 前缀缓存不失效；条数/字符截断已在 readInbox 侧完成。
 * @param {string} promptText 既有 prompt 全文
 * @param {Array<{ts: string, text: string}>} entries readInbox 的返回值
 */
export function appendFollowUps(promptText, entries) {
  if (!entries?.length) return promptText;
  const body = entries.map((e) => `## ${e.ts || '（未注明时间）'}\n${e.text}`).join('\n\n');
  return (
    promptText +
    `\n\n---\n\n# 补充指令（follow-up：任务进行中由编排者/用户中途下达，仍然有效；与本卡早期说明冲突时以这里为准）\n\n${body}\n`
  );
}

/**
 * 从 worker 输出解析契约块。返回 null 表示未找到（视为 stuck 信号之一，
 * 由调用方连同 NOTES.md 检查一起决策）。
 */
export function parseResultBlock(text) {
  const re = new RegExp('```' + RESULT_MARKER + '\\s*\\n([\\s\\S]*?)\\n```');
  const m = re.exec(text);
  if (!m) return null;
  const result = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([a-z_]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const [, key, raw] = kv;
    if (key === 'files_changed') {
      // 契约示例是 JSON 数组；容错解析（失败则按逗号拆）
      try {
        result[key] = JSON.parse(raw);
      } catch {
        result[key] = raw
          .replace(/^\[|\]$/g, '')
          .split(',')
          .map((s) => s.trim().replace(/^["']|["']$/g, ''))
          .filter(Boolean);
      }
    } else if (raw === 'true' || raw === 'false') {
      result[key] = raw === 'true';
    } else {
      result[key] = raw.trim();
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Planner（intent 命令）：把一句话意图编译成任务卡（docs 10.8）
// ---------------------------------------------------------------------------

/** Planner 输出契约的 fenced block 标记。 */
export const CARD_MARKER = 'agents-card';

/** Planner 澄清契约的 fenced block 标记（2026-12-08 入口层）：意图存在探索无法消解的
 *  关键歧义时，planner 先反问（≤3 问）而不是编一张猜的卡；人 `intent ... --answers`
 *  续答后再收卡。 */
export const CLARIFY_MARKER = 'agents-clarify';

/** Planner 问答契约的 fenced block 标记（2026-12-08 入口层简化）：纯问答意图直接回答、
 *  不产任务卡——不是每个意图都值得一张卡。 */
export const ANSWER_MARKER = 'agents-answer';

/** 账本状态红线（planner/propose 共用）：knownIssuesDoc 配置才注入（2026-12-05 可移植
 *  归键：账本路径从引擎字面改为 workflow.json 键——无账本项目该条缺席、后续条目顺延
 *  重编号）；配置在时口径与 scanKnownIssues 的跳过列（☑/已修/已闭环/已合并/暂缓）同源
 *  ——2026-11-09 sail 规划轮曾为已修的 PERF-01/XPLAT-01 产出过期卡，LLM 只读了级别列
 *  没核状态列。序号由 numberedHardReqs 统一编排（两个 prompt 列表长度不同）。 */
function ledgerRule(repoRoot) {
  const cfg = loadWorkflowConfig(repoRoot);
  if (!cfg.knownIssuesDoc) return '';
  return `${cfg.knownIssuesDoc} 是已知问题账本：条目状态列含 ☑ / 已修 / 已闭环 / 已合并 / 暂缓 的一律视为已解决，禁止为其出卡；` +
    `引用账本条目作证据前必须先核对状态列，只允许引用未修条目；\n`;
}

/** 硬性要求编号清单：head + ledger（可缺席）+ tail 连续编号。ledger 在场时与历史字节
 *  一致（planner 第 6 位 / propose 第 9 位）；缺席时后续条目顺延重编号。 */
function numberedHardReqs(head, ledger, tail) {
  const items = [...head];
  if (ledger) items.push(ledger);
  items.push(...tail);
  return items.map((t, i) => `${i + 1}. ${t}`).join('');
}

/**
 * 组装 planner prompt：只读会话（Read/Glob/Grep）探索仓库，把意图编译成任务卡。
 * 意图文本先经 sanitize 消毒（人给的一句话也可能引用了仓库外的不可信内容）。
 *
 * 2026-12-08 入口层增强：
 * - goalsText：goals.md 罗盘全文（可选）——注入「罗盘对齐」段的写作依据；
 * - answers：人工澄清回答（--answers）——注入后硬性禁止再输出澄清块（防澄清死循环）；
 * - maxChars：意图文本上限（--from-file 长文档放宽，缺省 2000）。
 * 意图存在探索无法消解的关键歧义时，planner 先输出 agents-clarify 澄清块（≤3 问），
 * 人答完再出卡——不再默认「编一张猜的卡」。
 */
export function buildPlannerPrompt(intentText, repoRoot, { goalsText = '', answers = '', maxChars = 2000 } = {}) {
  const agentsMd = sysLayer(repoRoot);
  const clean = sanitizeIntent(intentText, maxChars);
  const goals = String(goalsText ?? '').trim().slice(0, 2000);
  const answersText = String(answers ?? '').trim().slice(0, 2000);
  const fence = '```';
  const goalsSection = goals
    ? `## 项目罗盘（goals.md——「# 罗盘对齐」段对照它写）\n${goals}\n\n`
    : '';
  const answersSection = answersText
    ? `## 人工澄清回答（用户已答复——据此收敛直接出卡，禁止再输出澄清块）\n${answersText}\n\n`
    : '';
  const goalsTemplate = goals
    ? `# 罗盘对齐\n<本卡对齐 goals.md 的哪条目标；有意偏离时写清理由>\n\n`
    : '';
  const clarifySection = answersText
    ? ''
    : `若意图存在**探索也无法消解**的关键歧义（不同理解会产出不同的卡：范围边界/方案取舍/验收口径二选一以上），**先不编卡**——输出一个澄清块（最多 3 个问题，每行一个，能带选项就带 A/B）：\n\n` +
      `${fence}${CLARIFY_MARKER}\n` +
      `1. <问题一>\n` +
      `2. <问题二（可选）>\n` +
      `${fence}\n\n` +
      `仅当仓库探索与项目罗盘都无法回答、且答案会实质改变卡内容时才反问；能自行合理决断的不要问。\n\n`;
  // 问答路由（2026-12-08 入口层简化）：纯问答不产卡——不是每个意图都值得一张卡。
  const answerSection = `若意图是**纯问答**（只要解释/查询/结论，不要求修改仓库）——**不要编任务卡**，输出一个回答块（直接给答案，引用仓库内证据文件）：\n\n` +
    `${fence}${ANSWER_MARKER}\n` +
    `<回答正文：结论 → 依据（文件/行为）→ 建议（如适用）>\n` +
    `${fence}\n\n` +
    `问答意图不需要卡，也不要为了凑卡虚构任务。\n\n`;
  return (
    `# 系统层：仓库约定（${agentsMd.label}，必须遵守其中的工程约定与红线）\n\n${agentsMd.body}\n\n` +
    `# 任务：把下面的意图编译成一张可执行的任务卡\n\n` +
    `用户意图：${clean}\n\n` +
    goalsSection +
    answersSection +
    `你可以用 Read/Glob/Grep 探索本仓库（当前目录就是仓库根）来了解现状：定位相关代码、\n` +
    `看测试怎么组织、确认涉及的真实文件路径。禁止编造不存在的文件与端点。\n\n` +
    `# 产出契约\n\n` +
    `探索完成后，输出**一张完整任务卡**（markdown，含 YAML frontmatter），放在单个 fenced block 里：\n\n` +
    `${fence}${CARD_MARKER}\n` +
    `---\n` +
    `id: <小写短横线，体现意图>\n` +
    `type: <bugfix | feature | docs | deps | refactor>\n` +
    `priority: normal\n` +
    `created_at: <当前 ISO 时间>\n` +
    `created_by: planner\n` +
    `files_hint:\n` +
    `  - <你探索后确认的实际预期范围，glob>\n` +
    `workflows:\n` +
    `  - feature-branch\n` +
    `gate: L3\n` +
    `---\n` +
    `\n# 目标\n<意图的去歧义重述：改什么、为什么>\n\n# 验收标准\n<必须可机器检查>\n\n# 航次计划\n<3-6 个检查点，每个检查点一句话「做什么 + 怎么验证」；末尾一行「备选路线：若 X 不通则 Y」>\n\n` +
    goalsTemplate +
    `# 背景\n<第一行逐字粘贴用户原始需求（不转述、不扩写——worker 理解回执与验船师保真度审查都以它为基准），随后才是探索到的现状与线索；主体是产品/领域专名而非常识实体时，先查证并写明结论与来源，查不到就明写「主体待查证」——不许带着模糊主体编卡>\n` +
    `${fence}\n\n` +
    answerSection +
    clarifySection +
    `硬性要求：\n` +
    numberedHardReqs(
      [
        `gate 固定写 L3（合并级别由系统按实际改动分级裁决，不由你决定）；\n`,
        `验收标准必须可机器检查：除测试全绿（workflow.json testCmd）外，给出**具体行为断言**（哪个函数/端点/文案应当怎样），\n   禁止空洞标准；造型/视觉类任务写可测量指标（比例/尺寸/色值）并注明参考图来源，「像/美观」不算验收标准；\n`,
        `files_hint 写真实范围（你确认过的路径），越准越好；写裸 glob（如 src/presets/**），不要用反引号或引号包住；\n`,
        `created_by 固定写 planner；\n`,
        `卡必须含「# 航次计划」段：3-6 个检查点，每个检查点一句话写清「做什么 + 怎么验证」，末尾一行「备选路线：若 X 不通则 Y」；\n`,
      ],
      ledgerRule(repoRoot),
      [
        `纯问答意图（不要求改仓库）输出 ${ANSWER_MARKER} 回答块、不建卡；\n`,
        goals ? `卡必须含「# 罗盘对齐」段：写清对齐 goals.md 的哪条目标，或说明为何值得偏离；\n` : '',
        answersText ? `已有人工澄清回答：据此直接出卡，**禁止再输出澄清块**；\n` : '',
        `背景段第一行必须是用户原始需求逐字原文（上面模板已注明）——缺原文的卡视为不合格；\n`,
        `围栏外只允许一句话概述，不要输出其他内容。\n`,
      ].filter(Boolean),
    )
  );
}

/** 意图文本消毒：与 scan 的 sanitize 同策略（控制字符/空白折叠/结构字符/截断）。 */
export function sanitizeIntent(text, limit = 500) {
  return String(text ?? '')
    .replace(/\p{C}/gu, ' ')
    .replace(/[`<>|;${}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

/** 从 planner 输出提取任务卡文本；找不到返回 null。 */
export function parseCardBlock(text) {
  const re = new RegExp('```' + CARD_MARKER + '\\s*\\n([\\s\\S]*?)\\n```');
  const m = re.exec(text ?? '');
  return m ? m[1] : null;
}

/** 从 planner 输出提取问答块（无块返回空串）：纯问答意图的直接回答。 */
export function parseAnswerBlock(text) {
  const re = new RegExp('```' + ANSWER_MARKER + '\\s*\\n([\\s\\S]*?)\\n```');
  const m = re.exec(text ?? '');
  return m ? m[1].trim() : '';
}

/** 从 planner 输出提取澄清块（无块返回 []）：≤3 问，剥行首序号/项目符号。
 *  parseCardBlock 优先——同时出现卡与澄清块时视为已收敛（只有无卡才走反问）。 */
export function parseClarifyBlock(text) {
  const re = new RegExp('```' + CLARIFY_MARKER + '\\s*\\n([\\s\\S]*?)\\n```');
  const m = re.exec(text ?? '');
  if (!m) return [];
  return m[1]
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.、)．]|[（(]\d+[)）])\s*/, '').trim())
    .filter((l) => l && !l.startsWith('```'))
    .slice(0, 3);
}

// ---------------------------------------------------------------------------
// Propose（autopilot 需求综合）：目标面 + 巡检信号 → 高质量任务卡提案
// ---------------------------------------------------------------------------

/**
 * 组装 propose prompt：只读会话探索仓库，把「目标面 + 巡检提案 + 队列现状」综合成
 * 至多 maxCards 张高质量任务卡。与 intent 的分工：intent 是人给意图的单卡编译；
 * propose 是无人值守下按目标面自主给出需求——产出只落 drafts 提案，进不进队列由
 * 人工批量 submit 或 autopilot 白名单决定。
 * @param {object} p { goals, signals, queueSummary, maxCards, repoRoot, fleetFeedback? }
 *   fleetFeedback：舰队反馈正文（stats.mjs buildFleetFeedback 产出的数据事实，可选）——
 *   插在队列现状之后、产出契约之前；未传 = 不出现该段，prompt 与历史逐字节一致（回归红线）。
 */
export function buildProposePrompt({ goals, signals, queueSummary, maxCards, repoRoot, fleetFeedback }) {
  const agentsMd = sysLayer(repoRoot);
  const fence = '```';
  const fleetSection = fleetFeedback
    ? `## 舰队反馈（近 7 天运行度量：以下全部是数据事实，供决策参考，无硬性指令）\n${fleetFeedback}\n\n`
    : '';
  return (
    `# 系统层：仓库约定（${agentsMd.label}，必须遵守其中的工程约定与红线）\n\n${agentsMd.body}\n\n` +
    `# 任务：项目需求综合（autopilot 提案）\n\n` +
    `你是这个仓库的需求规划者。下面给出项目目标面、当前巡检信号与队列现状；请先用 Read/Glob/Grep ` +
    `探索本仓库（当前目录就是仓库根）确认现状，再产出**至多 ${maxCards} 张**高质量、可独立执行的任务卡。\n\n` +
    `## 项目目标面（用户维护的核心目标；需求必须对齐它）\n${goals?.trim() || '（未提供 goals.md——只基于巡检信号与仓库现状提案，并在背景里说明价值依据）'}\n\n` +
    `## 当前巡检信号（scan 已落 drafts 的提案：可深化、合并或否决，重复的不必再出）\n${signals?.trim() || '（本轮无巡检信号）'}\n\n` +
    `## 队列现状（各状态卡数）\n${queueSummary || '（空）'}\n\n` +
    fleetSection +
    `# 产出契约\n\n` +
    `按优先级输出**零到多张**任务卡，每张放在独立 fenced block（最多 ${maxCards} 张；没有值得做的就一张都不出）：\n\n` +
    `${fence}${CARD_MARKER}\n` +
    `---\n` +
    `id: <小写短横线，体现意图>\n` +
    `type: <bugfix | feature | docs | deps | refactor>\n` +
    `priority: <high | normal | low>\n` +
    `created_at: <当前 ISO 时间>\n` +
    `created_by: planner\n` +
    `files_hint:\n` +
    `  - <你探索后确认的实际预期范围，glob>\n` +
    `workflows:\n` +
    `  - feature-branch\n` +
    `gate: L3\n` +
    `research: <feature 卡必填：引用既有调研 brief 的 id；仓库里没有能回答它的 brief 就写 todo——系统会先派调研、再出规格；非 feature 卡省略此行>\n` +
    `score:\n` +
    `  value: <1-3 价值档>\n` +
    `  effort: <1-3 成本档>\n` +
    `  confidence: <1-3 证据强度>\n` +
    `  risk: <1-3 风险档>\n` +
    `evidence:\n` +
    `  - <证据：巡检信号来源 / goals 条目 / 运行度量数据，一句话一条>\n` +
    `---\n` +
    `\n# 目标\n<做什么、为什么；引用目标面条目或巡检信号来源>\n\n# 验收标准\n<必须可机器检查：具体行为断言>\n\n# 航次计划\n<3-6 个检查点，每个检查点一句话「做什么 + 怎么验证」；末尾一行「备选路线：若 X 不通则 Y」>\n\n# 背景\n<第一行逐字粘贴本卡对齐的目标面条目或巡检信号原文（保真度对照基准），随后是探索到的现状与线索>\n` +
    `${fence}\n\n` +
    `硬性要求：\n` +
    numberedHardReqs(
      [
        `验收标准必须可机器检查（哪个函数/端点/命令/文案应当怎样），禁止只有「测试全绿」这类空洞标准；造型/视觉类任务写可测量指标（比例/尺寸/色值）并注明参考图来源，「像/美观」不算验收标准；\n`,
        `files_hint 写真实范围（你确认过的路径），写裸 glob，不要用反引号或引号包住；\n`,
        `created_by 固定 planner、gate 固定 L3；\n`,
        `feature 卡 frontmatter 必带 research 行（引用既有 brief id 或写 todo）——feature 不直接进队列，走 research → spec → 人工审设计 → spec build 管线；\n`,
        `score 四因子只取 1/2/3 档并在 evidence 里给出依据（量化给调度定序用，宁缺毋滥：证据不足就整体省略 score/evidence）；\n`,
        `深化巡检信号里的既有卡时用**同 id**（提案落盘同 id 覆盖=升级），不要另起新 id 造成重复；\n`,
        `价值说不清或验收写不具体 → 宁可不出这张卡；\n`,
        `卡必须含「# 航次计划」段：3-6 个检查点，每个检查点一句话写清「做什么 + 怎么验证」，末尾一行「备选路线：若 X 不通则 Y」；\n`,
      ],
      ledgerRule(repoRoot),
      [
        `背景段第一行必须是所对齐目标面/信号条目的逐字原文（上面模板已注明）；\n`,
        `围栏外只允许一句话概述，不要输出其他内容。\n`,
      ],
    )
  );
}

/** 从 propose 输出提取全部任务卡块（parseCardBlock 的多卡版）。 */
export function parseCardBlocks(text) {
  const re = new RegExp('```' + CARD_MARKER + '\\s*\\n([\\s\\S]*?)\\n```', 'g');
  const out = [];
  for (const m of String(text ?? '').matchAll(re)) out.push(m[1]);
  return out;
}

// ---------------------------------------------------------------------------
// Spec Planner（spec 命令）：把一句话意图编译成 Spec Kit/Kiro 式三件套
// （requirements → design → tasks，docs 10.9）。产出契约 = 四个 fenced block；
// 三件套落盘 .dockmaster/state/specs/<id>/，人工审阅后由 spec build 拆成任务卡。
// ---------------------------------------------------------------------------

/** spec planner 输出契约的 fenced block 标记（元信息 + 三件套）。 */
export const SPEC_META_MARKER = 'agents-spec';
export const REQUIREMENTS_MARKER = 'agents-requirements';
export const DESIGN_MARKER = 'agents-design';
export const TASKS_MARKER = 'agents-tasks';

/** 从 fenced block 里提取标记内容；找不到返回 null。 */
function parseMarkerBlock(text, marker) {
  const re = new RegExp('```' + marker + '\\s*\\n([\\s\\S]*?)\\n```');
  const m = re.exec(text ?? '');
  return m ? m[1] : null;
}

/**
 * 组装 spec planner prompt：只读会话（Read/Glob/Grep）探索仓库，产出三件套。
 * 与 buildPlannerPrompt 同构（AGENTS.md 注入 + 意图消毒 + 契约模板 + 硬性要求），
 * 差异在产物：单张任务卡 → requirements/design/tasks 三份文档（人审后再拆卡）。
 * @param {string} redlines 项目红线文本（workflow.json reviewNotes；缺省 = 只提 AGENTS.md 不展开）
 * @param {string} brief 调研结论全文（research/<id>/brief.md，--from-brief 注入；可选）——
 *   插在产出契约之前；为空 = 不出现该段，prompt 与历史逐字节一致（回归红线）。
 * @param {boolean} industrialDesign workflow.json spec.industrialDesign（工业级设计开关，
 *   2026-11-22 船东授权流程升级）：true 时 prompt 末尾追加工业级设计增补契约（文本与
 *   任务卡钉死契约逐字一致，不得改动）；false/缺省 = prompt 与历史逐字节一致（回归红线）。
 */
export function buildSpecPrompt(intentText, repoRoot, redlines = '', brief = '', industrialDesign = false) {
  const agentsMd = sysLayer(repoRoot);
  const clean = sanitizeIntent(intentText);
  const fence = '```';
  const briefSection = brief
    ? `## 调研结论（research brief 已产出，设计须以此为据；与其冲突时在「取舍」段说明理由）\n\n${String(brief).trim()}\n\n`
    : '';
  // docs-style V2：详细设计式样模板存在则追加为式样参考（缺失 = prompt 与历史逐字节一致，
  // 零回归面）；结构义务以上方产出契约 + conventions/spec-review.md 为权威，模板只管式样。
  const styleTmpl = readDocTemplate(repoRoot, 'design-detail.tmpl');
  return (
    `# 系统层：仓库约定（${agentsMd.label}，必须遵守其中的工程约定与红线）\n\n${agentsMd.body}\n\n` +
    `# 任务：把下面的意图编译成规格三件套（requirements → design → tasks）\n\n` +
    `用户意图：${clean}\n\n` +
    `你可以用 Read/Glob/Grep 探索本仓库（当前目录就是仓库根）来了解现状：定位相关模块、\n` +
    `看测试怎么组织、确认涉及的真实文件路径。禁止编造不存在的文件与端点。\n\n` +
    briefSection +
    `# 产出契约\n\n` +
    `探索完成后，按顺序输出四个 fenced block：\n\n` +
    `${fence}${SPEC_META_MARKER}\n` +
    `id: <小写短横线，体现意图>\n` +
    `title: <一句话标题>\n` +
    `${fence}\n\n` +
    `${fence}${REQUIREMENTS_MARKER}\n` +
    `# <标题>\n\n` +
    `## 背景\n<第一行逐字粘贴用户原始需求（不转述——验收与审查的保真度基准），随后是为什么做：现状痛点、触发场景；主体为专名而非常识实体时附查证结论与来源>\n\n` +
    `## 用户故事\n- 作为 <角色>，我希望 <能力>，以便 <价值>。\n\n` +
    `## 验收标准（EARS 式，可机器检查）\n- 当 <触发>，系统应当 <可观察行为>。\n` +
    `${fence}\n\n` +
    `${fence}${DESIGN_MARKER}\n` +
    `# 技术设计：<标题>\n\n` +
    `## 现状\n### 代码事实\n<探索到的相关模块/文件（写真实路径）与现有行为>\n\n### 用户可感知功能面\n<与意图相关的既有功能盘点：每个相关入口的形态（CLI 命令/控制台页面/弹层/tab）与交互流程（按钮→输入→顺序）；无 UI 面的意图显式声明「不适用及原因」>\n\n` +
    `## 方案\n### 融入位置论证\n<三问：①哪些既有功能/入口与本意图重叠或相邻（逐个引用功能面盘点）；②新能力融入哪个既有入口、为什么最合理；③与既有路径的关系=替代/扩展/并列——并列新入口必须给出不融合的理由>\n\n<改动方案与关键决策>\n\n` +
    `## 取舍\n<备选方案与放弃理由>\n\n` +
    `## 风险\n<平台兼容/端口/兼容性等风险与规避>\n` +
    `${fence}\n\n` +
    `${fence}${TASKS_MARKER}\n` +
    `# 任务分解：<标题>\n\n` +
    `## 任务 1：<短标题>\n` +
    `- 目标: <这个任务做什么>\n` +
    `- 文件: <glob1>, <glob2>（你探索后确认的真实范围）\n` +
    `- 完成条件: <可机器检查的断言>\n` +
    `- 依赖: 无（或：任务 N）\n\n` +
    `（按需增加「## 任务 2:…」，每个任务一个段；任务应可独立合并，粒度=一次 worktree 闭环）\n` +
    `${fence}\n\n` +
    `硬性要求：\n` +
    `1. 验收标准与完成条件必须可机器检查（哪个函数/端点/命令/文案应当怎样），禁止空洞标准；\n` +
    `2. 「文件」行写真实路径 glob（你确认过的），越准越好——它直接成为任务卡的 files_hint；写裸 glob（如 src/api/**），不要用反引号或引号包住；\n` +
    `3. 任务间依赖显式写「依赖: 任务 N」，无依赖写「依赖: 无」；\n` +
    `4. 设计不得违反 AGENTS.md 红线${redlines ? `（${redlines}）` : ''}；\n` +
    `5. requirements 的背景段第一行必须是用户原始需求逐字原文（上面模板已注明）；\n` +
    `6. 围栏外只允许一句话概述，不要输出其他内容。\n` +
    `7. 设计含新 UI 入口/新命令/新端点时，方案必须先引用「用户可感知功能面」盘点完成「融入位置论证」，缺失即违反产出契约；\n` +
    // 工业级设计增补：文本是任务卡钉死契约（industrial-design-flag），逐字不得改动
    (industrialDesign
      ? `\n# 工业级设计增补（spec.industrialDesign=true 生效）\n` +
        `含 UI/交互面的设计必须满足以下五条，缺一即违反产出契约：\n` +
        `1. 交互原型先行：design 必须附自包含 HTML 交互原型文件路径（原型放 specs/<id>/proto/ 下，不入库），覆盖全部状态：空态/加载态/错误态/成功态/关闭路径；原型未经船东批准前不得 spec build（人工闸执行）。\n` +
        `2. 关路径四件套：每个弹层/页面 ≥1 显式关闭按钮（头部 × 或 foot 次行动「关闭/返回」）+ Esc + 遮罩点击 + 主行动完成自动关；四路缺一须在 design 说明取舍理由。\n` +
        `3. 全状态覆盖：空态/加载态/错误态/成功态逐一设计并写进 tasks 的呈现层验收，不许只画理想态。\n` +
        `4. 刷新策略：打开即拉取数据（数据陈旧可接受）；手动刷新只作次行动（图标化或与主行动并列），禁止孤儿刷新按钮（无主行动配对的独占刷新）。\n` +
        `5. 呈现面论证（规约 §1.6 既有检查点）持续适用。\n`
      : '') +
    (styleTmpl
      ? `\n# 式样参考（templates/docs/design-detail.tmpl）\n\ndesign 的结构义务与上方产出契约一致；本模板只补充写作式样与内容义务（现状对账/融入位置三问/EARS 验收），冲突时以上方产出契约与 conventions/spec-review.md 为准：\n\n${styleTmpl}\n`
      : '')
  );
}

/**
 * 从 spec planner 输出提取四块。返回 { id, title, requirements, design, tasks }；
 * 任一块缺失或 meta 解析失败返回 null（调用方喂回重试）。
 */
export function parseSpecBlocks(text) {
  const metaRaw = parseMarkerBlock(text, SPEC_META_MARKER);
  const requirements = parseMarkerBlock(text, REQUIREMENTS_MARKER);
  const design = parseMarkerBlock(text, DESIGN_MARKER);
  const tasks = parseMarkerBlock(text, TASKS_MARKER);
  if (!metaRaw || !requirements || !design || !tasks) return null;
  const id = /^id:\s*(.+)$/m.exec(metaRaw)?.[1]?.trim();
  const title = /^title:\s*(.+)$/m.exec(metaRaw)?.[1]?.trim();
  if (!id || !title) return null;
  return { id, title: title.trim(), requirements, design, tasks };
}

// ---------------------------------------------------------------------------
// Researcher（research 命令）：Deep Research 式外部调研。会话工具面 = WebFetch/WebSearch
// + Read/Glob/Grep（无 Bash 无写，fail-closed）；产物 = research/<id>/brief.md（五段
// 契约 + 引用），供卡 research 字段引用、spec --from-brief 消费。逻辑件在 research.mjs。
// ---------------------------------------------------------------------------

import { BRIEF_MARKER, VERDICT_MARKER, ARBITRATION_MARKER } from './research.mjs';
import { SPECVERDICT_MARKER } from './spec-review.mjs';

export { BRIEF_MARKER, VERDICT_MARKER, ARBITRATION_MARKER, SPECVERDICT_MARKER };

/** 拆维规划会话输出契约的 fenced block 标记（sail researchAutoDim，P3 2026-11-10；
 *  backends/mock.mjs 以 prompt 含此标记判定拆维会话模式）。 */
export const DIMS_SPLIT_MARKER = 'agents-dims';

/**
 * 组装拆维规划 prompt（sail 上游管线 researchAutoDim，2026-11-10 P3）：readonly 轻会话
 * 把提案目标拆成 2–4 个互补的调研维度。与 planner 家族同构（AGENTS.md 注入 + 意图消毒 +
 * 契约模板 + 硬性要求），产物既不是卡也不是 brief，是纯维度清单——每行一个、无解释；
 * 解析在 research.mjs parseDimsPlan（容忍围栏包裹，不足 2 维调用方降级单 brief）。
 */
export function buildResearchDimsPrompt(goalText, repoRoot) {
  const agentsMd = sysLayer(repoRoot);
  const clean = sanitizeIntent(goalText);
  const fence = '```';
  return (
    `# 系统层：仓库约定（${agentsMd.label}，必须遵守其中的工程约定与红线）\n\n${agentsMd.body}\n\n` +
    `# 任务：为下面的提案目标拆分调研维度（research auto-dim 规划）\n\n` +
    `提案目标：${clean}\n\n` +
    `你可以用 Read/Glob/Grep 快速了解本仓库语境（当前目录就是仓库根），判断该目标值得从哪些互补角度调研。\n` +
    `你没有 Bash 也没有任何写文件工具——只规划，不改仓库。\n\n` +
    `# 产出契约\n\n` +
    `输出一个 fenced block，块内每行一个维度（2–4 个）：\n\n` +
    `${fence}${DIMS_SPLIT_MARKER}\n` +
    `<维度1>\n<维度2>\n<维度3（可选）>\n` +
    `${fence}\n\n` +
    `硬性要求：\n` +
    `1. 维度必须互补（合起来覆盖目标的关键未知面，如技术选型/成本/风险/生态），不要同义反复；\n` +
    `2. 每个维度一行、不超过 20 字、不带编号、不带项目符号、不写任何解释——多余文字会破坏解析；\n` +
    `3. 维度数量 2–4 个：少于 2 个无法多维调研，多于 4 个会被截断；\n` +
    `4. 围栏外不要输出任何内容。\n`
  );
}

/**
 * 组装 researcher prompt。与 planner 家族同构（AGENTS.md 注入 + 意图消毒 + 契约模板 +
 * 硬性要求）。goalsText：goals.md 罗盘全文（可选）——注入「罗盘对齐」段的判定依据。
 * minCitations 透传 research.mjs validateBriefBody（缺省 1）。
 * 2026-11 编造引用防线：显式注入今天的日期（headless 会话对「当前日期」不可靠，真实
 * 首跑曾把 2023 训练先验当 2026 现状且引用日期全编成 2023）+ gate 强校验引用日期
 * ≈今天（未来/陈旧拒收）+ 一手来源优先、关键结论双源交叉。
 */
export function buildResearchPrompt(questionText, repoRoot, { goalsText = '', minCitations = 1, today = toIsoLocal().slice(0, 10) } = {}) {
  const agentsMd = sysLayer(repoRoot);
  const clean = sanitizeIntent(questionText);
  const fence = '```';
  // docs-style V2：调研报告式样模板存在则追加（缺失 = 与历史逐字节一致）；五段契约
  // 与 validateBriefBody 校验是权威，模板只补写作式样与义务。
  const styleTmpl = readDocTemplate(repoRoot, 'research-report.tmpl');
  return (
    `# 系统层：仓库约定（${agentsMd.label}，必须遵守其中的工程约定与红线）\n\n${agentsMd.body}\n\n` +
    `# 任务：把下面的问题调研清楚，产出一份带引用的调研结论（research brief）\n\n` +
    `今天是 ${today}——你输出的一切「当前/最新」都以它为准；你的训练知识可能过时，现状问题必须以本次检索结果为准。\n\n` +
    `调研问题：${clean}\n\n` +
    `你可以用 WebSearch / WebFetch 检索与阅读外部资料；若工具列表里有 mcp__zsearch__web_search（智谱搜索包）也可直接使用。` +
    `用 Read/Glob/Grep 查看本仓库现状。\n` +
    `你没有 Bash 也没有任何写文件工具——只调研，不改仓库。\n\n` +
    (goalsText ? `## 项目罗盘（goals.md——「罗盘对齐」段对照它写）\n${String(goalsText).trim().slice(0, 2000)}\n\n` : '') +
    `# 产出契约\n\n` +
    `调研完成后，输出一个 fenced block（id 用小写短横线、体现问题主题）：\n\n` +
    `${fence}${BRIEF_MARKER}\n` +
    `id: <小写短横线>\n` +
    `title: <一句话标题>\n` +
    `# 结论\n<直接回答调研问题；每条关键结论标注来源编号 [1] [2]…>\n\n` +
    `# 选项对比\n<有可比项时列表对比（方案/库/竞品/做法 × 优劣）；无则写「单结论问题，无选项对比」>\n\n` +
    `# 引用\n<每行一条，必须以今天的访问日期开头：- ${today} <URL> — <来源名>：<一句话说明这条来源支撑什么>>\n\n` +
    `# 建议\n<落到本项目可执行的下一步建议（做/不做/先做什么）>\n\n` +
    `# 罗盘对齐\n<该结论与项目罗盘/现状的关系：对齐哪条、或说明为何值得偏离>\n` +
    `${fence}\n\n` +
    `硬性要求：\n` +
    `1. 「# 引用」段至少 ${minCitations} 条，且**每行必须以今天的访问日期 ${today} 开头**（格式：- ${today} <URL> — 来源名：依据）——无日期/旧日期/未来日期/裸 URL 行不计入，产出会被 gate 直接拒收重做（未来或陈旧日期视为编造）；\n` +
    `2. 来源可信核查：**优先一手来源**（官方文档/官方公告/榜单原始页，如 OpenRouter Rankings、LMArena、HuggingFace、GitHub 官方仓库）；关键结论至少 2 个独立来源交叉；检索结果与你的训练知识冲突时以检索为准；\n` +
    `3. 禁止编造：URL、日期、数据、型号名一律以本次检索所见为准；查不到就如实写「未证实」并减少结论，**不要为了凑引用数编造来源**；\n` +
    `4. 结论必须有来源支撑（[n] 标注）；\n` +
    `5. 围栏外只允许一句话概述，不要输出其他内容。\n` +
    (styleTmpl
      ? `\n# 式样参考（templates/docs/research-report.tmpl）\n\n五段结构与上方产出契约一致；本模板只补充各段写作义务（结论带来源标注/引用带当日日期/建议回指结论），冲突时以上方产出契约为准：\n\n${styleTmpl}\n`
      : '')
  );
}

// ---------------------------------------------------------------------------
// L2 可信度复核（research verify）：readonly 会话拿 brief + 快照文本做内部一致性
// 审查——结论是否被引用支撑、有无训练先验冒充检索现状的迹象。产出 agents-verdict
// 契约块（level/blockers/理由），与 L1 快照回查互补（L1 管数字对得上，L2 管逻辑自洽）。
// ---------------------------------------------------------------------------

/**
 * 组装 L2 复核 prompt。sourcesBlocks：快照文本（已截断拼接）；readonly 会话无联网——
 * 只对给定材料判内部一致性，不给外部知识下结论（训练知识只用来标记「可疑冲突点」）。
 */
export function buildVerifierPrompt(briefBody, sourcesBlocks, repoRoot, { today = toIsoLocal().slice(0, 10) } = {}) {
  const agentsMd = sysLayer(repoRoot);
  const fence = '```';
  const CAP = 12_000;
  const sources = String(sourcesBlocks ?? '').slice(0, CAP * 4);
  return (
    `# 系统层：仓库约定（${agentsMd.label}，必须遵守其中的工程约定与红线）\n\n${agentsMd.body}\n\n` +
    `# 任务：复核一份调研 brief 的可信度（claim 级一致性审查）\n\n` +
    `今天是 ${today}。你没有联网工具——只依据下面给定的 brief 与来源快照判断，不给材料之外的事实下结论。\n` +
    `你的知识只用来标记「可疑冲突」（如 brief 所述与普遍认知明显矛盾处），标注为疑点而非定论。\n\n` +
    `## 待复核 brief\n\n${String(briefBody ?? '').slice(0, CAP)}\n\n` +
    `## 来源快照（brief 所引页面的抓取文本）\n\n${sources || '（快照缺失——相应 claim 请判 unverifiable）'}\n\n` +
    `# 产出契约\n\n` +
    `挑出 brief 中**至多 10 条承重结论**（数字/排名/事实性断言），逐条判定，输出单个 fenced block（内容为合法 JSON）：\n\n` +
    `${fence}${VERDICT_MARKER}\n` +
    `{\n` +
    `  "claims": [\n` +
    `    { "claim": "<逐字摘自 brief 原文的承重结论，≤80 字，禁止改写/概括>", "status": "supported", "note": "<一句话：快照哪里支撑/矛盾/缺口>" }\n` +
    `  ],\n` +
    `  "blockers": ["<低可信硬伤一句话；无则空数组>"]\n` +
    `}\n` +
    `${fence}\n\n` +
    `status 枚举（只允许这五个）：\n` +
    `- supported：正面定义——claim 内**全部承重断言**（每个数字、排名、事实点）都有快照直接依据，才可判 supported；只要有一处承重断言缺直接依据，就不算 supported；\n` +
    `- partial：满足以下任一条即判 partial——\n` +
    `  1. 快照仅覆盖 claim 的部分承重断言（其余承重断言在快照里找不到依据）；\n` +
    `  2. 数字方向一致但数值或范围不符（如量级/趋势对得上、具体数字对不上）；\n` +
    `  3. 依据是对快照内容的转述/归纳，而非快照原文的直接断言；\n` +
    `- unsupported：快照里找不到依据\n` +
    `- contradicted：与快照内容矛盾（或两处引文互相矛盾）\n` +
    `- unverifiable：快照缺失或纯定性无法对账\n\n` +
    `硬性要求：\n` +
    `1. claim **逐字摘自 brief 原文**（系统逐字校验，改写/概括/编造一律作废；行内 [n] 引用标注可省略，系统已豁免）；\n` +
    `2. 只判「结论是否被给定快照支撑」与「内部是否自洽」，不引入外部事实下断言；\n` +
    `3. brief 自己标注「未证实/转述」不算硬伤（诚实标注是加分项），但该 claim 最多 partial；\n` +
    `4. **页面发布/更新时间 ≠ 事件发生时间**（2026-11-09 实测误报：公告页 published_time=2025-06 被当成「API 1 月上线」的反证，事后四来源证实 1 月正确）——判 contradicted 前确认快照文本本身断言了该事件日期；仅凭 published_time/last-updated 元数据与 claim 断言的日期不符，判 partial 并在 note 写明依据，不判 contradicted；\n` +
    `5. 围栏外只允许一句话概述。\n`
  );
}

/**
 * L2 逐字校验失败重试段（verifyBriefOnce 追加，2026-11-10）：逐字失败一票终审改为
 * 先自动重试一次——强调逐字摘录契约（行内 [n] 引用标注剥除不算改写，改写/概括一律
 * 作废），压低二次违反率；重试仍败走 downgradeNonVerbatimClaims 降级保留。重试与
 * 「无契约块」重试共享 MAX_ATTEMPTS 会话上限（追加段不再新开配额）。
 */
export function buildVerbatimRetryPrompt(attempt, fabricatedCount) {
  const fence = '```';
  return (
    `\n\n# 重试要求（第 ${attempt} 次输出有 ${fabricatedCount} 条 claim 未通过逐字校验）\n` +
    `claims 每条必须**逐字摘自 brief 原文**：跨行/多空格可以，行内 [n] 引用标注剥除不算改写；改写、概括、增删词一律作废（系统逐字校验，仍不通过将整条降级保留并计入编造红旗）。\n` +
    `请重新输出完整 ${fence}${VERDICT_MARKER}${fence} JSON 契约块（claims + blockers，字段要求同上）。`
  );
}

/**
 * 组装仲裁轮 prompt（L2 contradicted 的外部取证）：复核船无联网，矛盾只能拿快照文本
 * 裁断；快照自身误导（页面元数据语义、骨架截断）时矛盾可能是误报。仲裁会话带联网工具
 * （同 researcher 工具面），对每条 contradicted claim 检索 ≥2 个独立带日期来源、优先
 * 官方源，产出 agents-arbitration JSON 契约块。maintains：upheld 才翻案，翻不了维持否决。
 */
export function buildArbitrationPrompt(contradictedClaims, sourcesBlocks, repoRoot, { today = toIsoLocal().slice(0, 10) } = {}) {
  const agentsMd = sysLayer(repoRoot);
  const fence = '```';
  const CAP = 12_000;
  const sources = String(sourcesBlocks ?? '').slice(0, CAP * 4);
  const claimsText = (contradictedClaims ?? [])
    .map((c, i) => `${i + 1}. 「${c.claim}」\n   L2 矛盾理由：${c.note || '（未注明）'}`)
    .join('\n');
  return (
    `# 系统层：仓库约定（${agentsMd.label}，必须遵守其中的工程约定与红线）\n\n${agentsMd.body}\n\n` +
    `# 任务：仲裁 L2 复核判为 contradicted 的调研 claim（外部取证翻案/维持）\n\n` +
    `今天是 ${today}。你有联网检索工具（WebSearch / mcp__zsearch__web_search / WebFetch）。` +
    `逐条对下列被否决 claim 做外部取证，裁定矛盾是否成立。\n\n` +
    `## 待仲裁 claim（L2 判 contradicted）\n\n${claimsText}\n\n` +
    `## 触发矛盾的来源快照（brief 所引页面的抓取文本）\n\n${sources || '（快照缺失）'}\n\n` +
    `# 裁定规则\n\n` +
    `1. 每条 claim 检索 **≥2 个独立来源**（优先官方公告/官方文档/changelog/权威媒体；来源必须带发布日期）；\n` +
    `2. **页面发布/更新时间（published_time / last-updated）≠ 事件发生时间**——页面被后续改版很常见，` +
    `仅凭元数据时间与 claim 断言日期不符不足以判矛盾（这正是本轮仲裁最常见误报）；\n` +
    `3. upheld：≥2 个带日期的独立来源一致支持 claim 断言 → 矛盾是误报，翻案；` +
    `overturned：≥2 个独立来源一致否定 claim → 矛盾成立；` +
    `其余（来源冲突/只有单一来源/查不到带日期来源）→ undetermined；\n` +
    `4. 与快照同源的内容（同一域名/转载）不算独立来源；\n` +
    `5. claim 必须逐字摘录上面列出的原句（系统逐字对账，改写作废）。\n\n` +
    `# 产出契约\n\n` +
    `输出单个 fenced block（内容为合法 JSON，对每条待仲裁 claim 各一条裁定）：\n\n` +
    `${fence}${ARBITRATION_MARKER}\n` +
    `{\n` +
    `  "rulings": [\n` +
    `    { "claim": "<逐字摘录待仲裁 claim 原句>", "ruling": "upheld", "sources": ["- 2026-01-24 https://… — 一句话说明"], "reasoning": "<一句话：为何维持/推翻>" }\n` +
    `  ]\n` +
    `}\n` +
    `${fence}\n\n` +
    `ruling 枚举（只允许这三个）：upheld（翻案，否决解除）/ overturned（矛盾成立）/ undetermined（证据不足，否决维持）。围栏外只允许一句话概述。\n`
  );
}

// ---------------------------------------------------------------------------
// Spec 审查船（spec review 命令）：readonly 会话按 .dockmaster/conventions/spec-review.md
// 规约对三件套做六维评分 + findings（防编造定位对账）。advisory——产出只做筛查，
// spec build 拆卡默认人工拍板（可显式 opt-in 委托超时自动拆卡：autoApprove.specBuild.enabled）。
// 逻辑件在 spec-review.mjs（L0/对账/裁决重算）。
// ---------------------------------------------------------------------------

/**
 * 组装 spec 审查 prompt。l0：runSpecL0Checks 结果——L0 findings 以 JSON 注入（审查船
 * 必须回应每个红线命中与 fail 项）；红线条目命中 ≠ 违规，裁决义务在审查船。
 */
export function buildSpecReviewPrompt(specId, spec, l0, repoRoot, { today = toIsoLocal().slice(0, 10) } = {}) {
  const fence = '```';
  const specDirHint = `.dockmaster/state/specs/${specId}`;
  return (
    `# 任务：按规约审查一份 spec 三件套（advisory）\n\n` +
    `今天是 ${today}。你是 spec 审查船：只读，不修改任何文件，不跑 git 写操作或测试。\n` +
    `工作目录是仓库根 ${repoRoot}（你只有只读探索工具：Read/Glob/Grep）。\n\n` +
    `## 必读（按序，审查标准的事实源）\n\n` +
    `1. .dockmaster/conventions/spec-review.md —— 审查规约全文（六维定义/红线 gate/防编造硬纪律/裁决矩阵）\n` +
    `2. ${specDirHint}/requirements.md\n` +
    `3. ${specDirHint}/design.md\n` +
    `4. ${specDirHint}/tasks.md\n\n` +
    `## 硬纪律（规约 §1.3/§3，违反 = 该 finding 判编造并整体降档）\n\n` +
    `- **现状对账**：design「现状」节引用的每个代码事实（符号/函数名/文件:行号）必须实际打开对应文件核实；行号可能漂移，以符号为准。行号漂移记 P1；符号不存在或行为不符记 P1 并说明。\n` +
    `- finding 的 file 必须真实存在（相对仓库根路径）；涉及 spec 原文的 claim 必须逐字定位；无 claim 时 section 必须可定位（§节名或行号）。≤12 条，按 P0>P1>P2 排序，每条带一句话 fix。\n` +
    `- 红线裁决：L0 命中（见下）不等于违规——你必须在 gates.notes 逐条裁决 violation / legitimate-mention；有 violation 才 gates.redlines=fail。\n` +
    `- 维度分不确定给 null（服务端会 null 传染不聚合），禁止拍脑袋填数。\n\n` +
    `## L0 确定性检查结果（零 token 已跑，你不重复跑，但必须回应其中的 fail/warn 与红线命中）\n\n` +
    `${fence}json\n${JSON.stringify({ checks: l0.checks, redlineHits: l0.redlineHits, tbdCount: l0.tbdCount, fuzzyCount: l0.fuzzyCount, baselineDrift: l0.baselineDrift }, null, 2)}\n${fence}\n\n` +
    `## 产出契约\n\n` +
    `输出单个 fenced block（内容为合法 JSON）：\n\n` +
    `${fence}${SPECVERDICT_MARKER}\n` +
    `{\n` +
    `  "spec": "${specId}",\n` +
    `  "gates": { "redlines": "pass", "notes": ["<逐条裁决 L0 红线命中；无命中则一句 pass 说明>"] },\n` +
    `  "dimensions": { "completeness": 0-100|null, "unambiguity": 0-100|null, "consistency": 0-100|null, "testability": 0-100|null, "feasibility": 0-100|null, "integration": 0-100|null },\n` +
    `  "findings": [\n` +
    `    { "severity": "P0|P1|P2", "file": "${specDirHint}/design.md 或被引代码文件", "section": "§节名或第N行", "claim": "<涉及 spec 原文时逐字摘录，否则留空>", "why": "<依据：规约条目或代码事实>", "fix": "<一句话建议>" }\n` +
    `  ],\n` +
    `  "usage": { "build_ready": "approve_to_build|needs_revision|rework|blocked" },\n` +
    `  "advisory": true\n` +
    `}\n` +
    `${fence}\n\n` +
    `围栏外只允许一句话概述。不要输出其他内容。\n`
  );
}

// ---------------------------------------------------------------------------
// push 审查船（push review 命令，push-review-gate 卡 2026-11）：readonly 会话按
// REVIEW.md 口径对「即将上远程的提交范围」做整体审查，产出 push-verdict/1 契约块。
// 结论落 .dockmaster/state/push-review/latest.json，由 .dockmaster/hooks/push-gate.mjs
// （policy-dispatch 的 push 闸）消费：pass 且 24h 内且 HEAD 未变才放行 git push main/develop。
// ---------------------------------------------------------------------------

/** push 审查船产出契约的 fenced block 标记。
 *  命名注意（spec-review.mjs 同款纪律）：不得与既有任何标记互为子串、不得用 'agents-spec'
 *  前缀——mock 后端按 prompt.includes() 判角色。'agents-push-verdict' 与既有全部标记
 *  （agents-result/card/spec/requirements/design/tasks/dims/brief/verdict/arbitration/
 *  review-verdict）逐一对拍：'push' 段隔断，无包含关系。 */
export const PUSHVERDICT_MARKER = 'agents-push-verdict';

/**
 * push 审查纪律：workflow.json pushReviewNotes 配置即**整组替换**（项目对自己的 push
 * 审查口径负全责——2026-12-05 可移植归键：项目专属红线不再烘焙进引擎模板）；
 * 未配置 = 通用纪律（只报真问题 / 不报风格类 / 文档与代码行为不一致算失败）+
 * reviewNotes 红线位（配置了才出现）。repoRoot 缺省 null（无配置上下文）= 纯通用纪律。
 */
function pushDiscipline(repoRoot) {
  const GENERIC = [
    '只报有把握的真问题：每条给 文件+行号 证据，不许按名字猜；先自行验证（读文件确认行号与代码属实）再报。',
    '风格/诊断/清理类不报；不是本批提交引入的问题不报；同类问题一次说全（标明「同类还有 N 处」）。',
  ];
  if (!repoRoot) return [...GENERIC, '文档与代码行为不一致（「它撒谎」）同样算失败。'];
  const cfg = loadWorkflowConfig(repoRoot);
  if (cfg.pushReviewNotes?.length) return cfg.pushReviewNotes;
  const out = [...GENERIC];
  const notes = String(cfg.reviewNotes ?? '').trim();
  if (notes) out.push(`一票否决红线（出现即 P0）：${notes}。`);
  out.push('文档与代码行为不一致（「它撒谎」）同样算失败。');
  return out;
}

/**
 * 组装 push 审查 prompt：与 spec 审查同构（瘦 prompt + 纪律内嵌 + 单契约块），差异在
 * 纪律源——workflow.json pushReviewNotes（项目配置）> 通用纪律兜底。
 */
export function buildPushReviewPrompt({ range, branch, commits, diff, repoRoot = null }) {
  const fence = '```';
  const discipline = pushDiscipline(repoRoot).map((s) => `- ${s}`).join('\n');
  return (
    `# 任务：push 前整体审查（push review gate）\n\n` +
    `这批提交即将上远程。你是审查船：只读，不修改任何文件，不跑 git 写操作或测试。\n` +
    `工作目录是仓库根（你只有只读探索工具：Read/Glob/Grep），可打开 diff 涉及的文件核实上下文。\n\n` +
    `## 待审范围\n\n当前分支 ${branch}；提交范围 ${range}。\n\n` +
    `## 审查纪律（与人工/PR 审查同一标准，REVIEW.md 口径摘要）\n\n${discipline}\n\n` +
    `## 提交清单（git log --oneline ${range}）\n\n${commits || '（空：范围内没有提交）'}\n\n` +
    `## 整体 diff（git diff ${range}）\n\n${fence}diff\n${diff || '（空 diff）'}\n${fence}\n\n` +
    `## 产出契约\n\n` +
    `输出单个 fenced block（内容为合法 JSON）：\n\n` +
    `${fence}${PUSHVERDICT_MARKER}\n` +
    `{\n` +
    `  "verdict": "pass | fail",\n` +
    `  "overall": 0-100,\n` +
    `  "findings": [\n` +
    `    { "severity": "P0 | P1 | P2", "file": "<相对仓库根路径>", "line": <行号，可选>, "claim": "<问题一句话>", "why": "<依据：纪律条目或代码事实>", "fix": "<一句话建议，可选>" }\n` +
    `  ],\n` +
    `  "reasons": ["<verdict 的关键理由，一句话一条>"]\n` +
    `}\n` +
    `${fence}\n\n` +
    `硬性要求：\n` +
    `1. verdict=fail 当且仅当存在 P0 或功能性硬伤（P1）；只有 P2 或无问题 → verdict=pass，不凑数；\n` +
    `2. findings ≤ 12 条，按 P0>P1>P2 排序；N=0 明说通过（reasons 写明审了什么）；\n` +
    `3. 围栏外只允许一句话概述。不要输出其他内容。\n`
  );
}

/** 从 push 审查输出提取契约块 JSON；找不到或非法 JSON 返回 null（调用方喂回重试）。 */
export function parsePushVerdictBlock(text) {
  const re = new RegExp('```' + PUSHVERDICT_MARKER + '\\s*\\n([\\s\\S]*?)\\n```');
  const m = re.exec(text ?? '');
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]);
    return j && typeof j === 'object' ? j : null;
  } catch {
    return null;
  }
}
