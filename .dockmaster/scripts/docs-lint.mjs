#!/usr/bin/env node
// docs-lint.mjs — 文档式样 lint（docs-style V2 验证侧）：零 LLM 的结构/正则检查。
// 口径：**review 工具，起步不进 test-gate 硬门禁**（conventions/docs-style.md §3——
// 先在人工/审查口径跑，误报率数据出来后再决定是否升硬；对齐 TODOList 收敛纪律：
// 数据驱动，不建 docs-CI 平台）。
//
// 规则按 kind 分组，文件名自动识别（CHANGELOG → changelog、*design-outline*/概要 →
// design-outline、README → readme、*research*/调研 → research、*design-detail*/详细设计
// → design-detail），--kind 显式覆盖。规则与 conventions/docs-style.md §3 清单同步维护
// （docs-sync 义务）。
//
// 用法：node .dockmaster/scripts/docs-lint.mjs <file.md> [--kind <kind>]
// exit：0 通过（可含 warn）/ 1 违规 / 2 用法错误。
//
// 零第三方依赖；纯 Node 标准库。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 必备节匹配（heading 行）：re 命中任一即视为该节存在。 */
const SECTIONS = {
  changelog: [
    // 发布态合法：活跃开发期有「未发布/Unreleased」段，或已发布形态有任意 `## [X.Y.Z]` 版本段——
    // 两者任一即过（2026-12-17 合并 [1.0.0] 后不再常驻未发布段，此前误报，实测发现）。
    { id: 'unreleased', desc: '「未发布 / Unreleased」段或版本段（## [X.Y.Z]）', re: /^##\s+(\[?(未发布|Unreleased)\]?|\[\d+\.\d+)/im },
  ],
  readme: [
    { id: 'title', desc: '一级标题', re: /^#\s+\S+/m },
    { id: 'quickstart', desc: '上手入口（快速上手/安装/Usage 任一）', re: /^##\s+.*(快速上手|安装|Install|Usage|使用)/im },
  ],
  'design-outline': [
    { id: 'summary', desc: '「摘要」节', re: /^##\s+.*摘要/m },
    { id: 'status', desc: '「现状」节（现状与差距/现状）', re: /^##\s+.*现状/m },
    { id: 'design', desc: '「方案」节', re: /^##\s+.*方案/m },
    { id: 'flow', desc: '「核心流程」节——内容义务：主链路走通', re: /^##\s+.*(核心流程|核心链路)/m },
    { id: 'risks', desc: '「风险」节', re: /^##\s+.*风险/m },
  ],
  'design-detail': [
    { id: 'status', desc: '「现状」节（必填）', re: /^##\s+.*现状/m },
    { id: 'design', desc: '「方案」节', re: /^##\s+.*方案/m },
    { id: 'acceptance', desc: '「验收」节（必填）', re: /^##\s+.*验收/m },
  ],
  research: [
    { id: 'conclusion', desc: '「结论」节', re: /^##\s+.*结论/m },
    { id: 'compare', desc: '「选项对比」节', re: /^##\s+.*选项对比/m },
    { id: 'citations', desc: '「引用」节', re: /^##\s+.*引用/m },
    { id: 'advice', desc: '「建议」节', re: /^##\s+.*建议/m },
    { id: 'align', desc: '「罗盘对齐」节', re: /^##\s+.*罗盘对齐/m },
  ],
};

/** 行式取节正文：命中 heading 的下一行到下一个 `## ` 之间（确定性，不用多行 $ 前瞻——
 *  `\s*$` 在 /m 下命中任意行尾，会把段体提前截成一行，实测踩过）。 */
function sectionBody(text, headingRe) {
  const lines = String(text).split('\n');
  const start = lines.findIndex((l) => headingRe.test(l));
  if (start === -1) return null;
  const end = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
  return (end === -1 ? lines.slice(start + 1) : lines.slice(start + 1, end)).join('\n');
}

/** 内容义务检查（节存在之后，对其正文再加一道）：返回违规描述数组。 */
function contentObligations(kind, text) {
  const violations = [];
  if (kind === 'changelog') {
    // 条目义务（W 级）：「未发布」段内的条目宜带 commit 短哈希引用（7+ 位 hex）——
    // 面向使用者 + 可追溯是 Keep a Changelog 的双要求；W 不阻断，报告给审查口径。
    const body = sectionBody(text, /^##\s+.*(未发布|Unreleased)/);
    if (body !== null) {
      const entries = body.split('\n').filter((l) => /^-\s/.test(l));
      const noRef = entries.filter((l) => !/\b[0-9a-f]{7,40}\b/i.test(l));
      if (entries.length && noRef.length === entries.length) {
        violations.push({ level: 'warn', id: 'commit-ref', msg: '「未发布」段全部条目均未带 commit 短哈希引用（宜补，可追溯）' });
      }
      // 条目纪律（W 级，docs-writing.md「条目从提交翻译而来」）：条目出现疑似内部标识符
      // （驼峰词 / 函数调用形态）= 内部视角漏翻，提醒翻译成用户语言。启发式，允许误报
      // （审阅人自行裁决），所以 W 不阻断。
      const jargon = entries.filter((l) => /\b[a-z]+[A-Z]\w*\b|\b\w+\(\)/.test(l));
      if (jargon.length) {
        violations.push({ level: 'warn', id: 'internal-jargon', msg: `${jargon.length} 条条目疑似含内部函数名/调用形态——CHANGELOG 面向用户，应翻译成用户语言（docs-writing.md 反例对照）` });
      }
      // 分类段纪律（W 级，Keep a Changelog）：「未发布」段有条目但没有任何分类段（中文
      // 新增/更改/修复/安全 或英文 Added/Changed/Fixed/Security，改进/Improvement 亦认）
      // = 条目散在段头无处归组。
      const hasCategory = /(^|\n)###\s+.*(新增|更改|修复|安全|移除|改进|Added|Changed|Fixed|Security|Removed|Deprecated)/.test(body);
      if (entries.length && !hasCategory) {
        violations.push({ level: 'warn', id: 'categories', msg: '「未发布」段有条目但没有分类段（### 新增/更改/修复…）——按 Keep a Changelog 归组' });
      }
    }
  }
  if (kind === 'design-outline') {
    // 核心流程内容义务：节存在之后正文必须真的有流程——流程箭头 / ASCII 图围栏 / 编号步骤
    // 三者任一；空节或只有名词堆砌 = E（「概要设计需要核心流程」是本模板的存在理由）。
    const body = sectionBody(text, /^##\s+.*(核心流程|核心链路)/);
    if (body !== null) {
      const hasFlow = /→|=>/.test(body) || /```/.test(body) || /^\s*\d+\.\s/.test(body);
      if (!body.trim() || !hasFlow) {
        violations.push({ level: 'error', id: 'flow-body', msg: '「核心流程」节缺少流程内容（需要箭头/时序图/编号步骤至少一种，且落到模块或函数名）' });
      }
    }
  }
  if (kind === 'research') {
    // 引用义务（W 级提醒）：人工调研报告的引用行宜带当日日期——编排器产的 brief 已由
    // validateBriefBody 硬校验，这里只对人工文档做同口径提醒。
    const body = sectionBody(text, /^##\s+.*引用/);
    if (body !== null) {
      const citeLines = body.split('\n').filter((l) => /^-\s*https?:\/\//.test(l));
      const noDate = citeLines.filter((l) => !/^-\s*\d{4}-\d{2}-\d{2}\s/.test(l));
      if (citeLines.length && noDate.length) {
        violations.push({ level: 'warn', id: 'cite-date', msg: `${noDate.length} 条引用未以访问日期开头（宜补：- YYYY-MM-DD <URL> — 来源名）` });
      }
    }
  }
  return violations;
}

function detectKind(file) {
  const base = path.basename(file).toLowerCase();
  if (base.includes('changelog')) return 'changelog';
  if (base.includes('design-outline') || base.includes('概要设计')) return 'design-outline';
  if (base.includes('design-detail') || base.includes('详细设计')) return 'design-detail';
  if (base.includes('research') || base.includes('调研')) return 'research';
  if (base.includes('readme')) return 'readme';
  return null;
}

/** 对文本做 kind 规则集检查（测试与 lint(file) 共用本体）。 */
function lintText(text, kind) {
  const violations = [];
  for (const rule of SECTIONS[kind]) {
    if (!rule.re.test(text)) {
      violations.push({ level: 'error', id: `section-${rule.id}`, msg: `缺少${rule.desc}` });
    }
  }
  violations.push(...contentObligations(kind, text));
  return violations;
}

/** 对文件做检查（CLI 入口；读失败向上抛由 main 捕获）。 */
function lint(file, kind) {
  return lintText(fs.readFileSync(file, 'utf8'), kind);
}

function main(argv) {
  const args = argv.filter((a) => !a.startsWith('--'));
  const kindFlag = argv.includes('--kind') ? argv[argv.indexOf('--kind') + 1] : null;
  if (!args.length || !fs.existsSync(args[0]) || (kindFlag && !SECTIONS[kindFlag])) {
    const kinds = Object.keys(SECTIONS).join('|');
    console.error(`用法：node docs-lint.mjs <file.md> [--kind ${kinds}]`);
    console.error('文件名自动识别 kind（CHANGELOG→changelog、*design-outline*→design-outline、README→readme…），--kind 显式覆盖。');
    return 2;
  }
  const kind = kindFlag || detectKind(args[0]) || 'readme';
  if (!SECTIONS[kind]) {
    console.error(`未知 kind "${kind}"（允许：${Object.keys(SECTIONS).join(' | ')}）`);
    return 2;
  }
  const violations = lint(args[0], kind);
  for (const v of violations) {
    console.log(`${v.level === 'error' ? '✗' : '⚠'} [${v.id}] ${v.msg}`);
  }
  const errors = violations.filter((v) => v.level === 'error').length;
  const warns = violations.length - errors;
  if (errors) {
    console.log(`✗ docs-lint（${kind}）：${errors} 项违规${warns ? `、${warns} 项提醒` : ''}（review 口径，exit 1）`);
    return 1;
  }
  console.log(`✓ docs-lint 通过（${kind}${warns ? `，${warns} 项提醒` : ''}）`);
  return 0;
}

// 直接运行（被测试 import 时不执行）：与仓内其他 CLI 脚本同一惯例
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2)));
}

export { lintText, lint, detectKind, SECTIONS };
