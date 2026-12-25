// scaffold.mjs — 初始化写盘原语（原子写 / 备份 / .gitignore 托管段 / AGENTS.md 骨架）。
// 原则：只补缺、不覆盖；所有写盘走同目录临时文件 + rename。

import fs from 'node:fs';
import path from 'node:path';

export const GITIGNORE_BEGIN = '# >>> agents (managed by init; edit outside this block) >>>';
export const GITIGNORE_END = '# <<< agents <<<';

/** 原子写：同目录临时文件 + rename，避免半截文件。 */
export function atomicWriteText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.init.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** 备份（存在才备份）；返回备份路径或 null。 */
export function backupFile(file) {
  if (!fs.existsSync(file)) return null;
  const bak = `${file}.bak`;
  fs.copyFileSync(file, bak);
  return bak;
}

/** 编排体系运行期产物清单（与 .gitignore 口径一致）。
 *  layout v3：运行期状态收敛到 .dockmaster/state/ 一个目录（唯一可写面，永远不入库）。
 *  .dockmaster/worktrees/ 是刻意的例外——git worktree 元数据存绝对路径，不能随 state 迁移。 */
export function requiredGitignoreLines() {
  return [
    '.dockmaster/state/',
    '.dockmaster/worktrees/',
    '.dockmaster/project/evals/discovery/outputs/',
    '.dockmaster/project/evals/review/runs/',
    'NOTES.md',
    // .zcode/config.json 由宿主 ZCode 应用接管改写（见 hosts/zcode.json），默认不入库；
    // 想跟踪配置文件的团队删除本行即可（注意：下次 init 会按「只补缺」再补回）。
    '.zcode/',
  ];
}

function readLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/);
  } catch {
    return [];
  }
}

/** 统计清单中尚未被 .gitignore 覆盖的行。 */
export function gitignoreMissing(repoRoot, lines = requiredGitignoreLines()) {
  const existing = new Set(readLines(path.join(repoRoot, '.gitignore')).map((l) => l.trim()));
  return lines.filter((l) => !existing.has(l.trim()));
}

/**
 * 幂等补齐 .gitignore：受管段以 required 清单为准（只补缺），
 * 段外内容一个字节都不动。
 * @returns {{changed: boolean, file: string, added: string[], removed: string[]}}
 */
export function ensureGitignore(repoRoot, lines = requiredGitignoreLines(), { dryRun = false } = {}) {
  const file = path.join(repoRoot, '.gitignore');
  const required = [...new Set(lines.map((l) => String(l).trim()).filter(Boolean))];
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const nl = text.includes('\r\n') ? '\r\n' : '\n';

  const begin = text.indexOf(GITIGNORE_BEGIN);
  const end = text.indexOf(GITIGNORE_END);
  const hasBlock = begin !== -1 && end !== -1 && end > begin;
  const before = hasBlock ? text.slice(0, begin) : text;
  const after = hasBlock ? text.slice(end + GITIGNORE_END.length) : '';
  const blockLines = hasBlock
    ? text
        .slice(begin + GITIGNORE_BEGIN.length, end)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
    : [];

  // 1.0.0 起受管段只维护当前运行期条目，不再读写旧布局条目。
  const kept = blockLines.slice();
  const removed = [];
  // 去重口径必须覆盖**受管段之外**已存在的行（2026-12-07 修既有缺陷）：此前只比 kept
  // （受管段内容），项目 .gitignore 里手写的 `.dockmaster/worktrees/` 会被再写进受管段一遍——
  // 与本函数「已存在行不重复」的契约相悖，tests/scaffold.test.mjs 一直红。
  const outside = new Set(
    [...before.split(/\r?\n/), ...after.split(/\r?\n/)].map((l) => l.trim()).filter(Boolean),
  );
  const added = required.filter((l) => !kept.includes(l) && !outside.has(l));
  const nextBlock = [...kept, ...added];

  const head = before.replace(/\s+$/, '');
  const block = `${GITIGNORE_BEGIN}${nl}${nextBlock.join(nl)}${nl}${GITIGNORE_END}`;
  let next;
  if (hasBlock) {
    // 段外内容**逐字节原样保留**（含 head 与 block 之间的空行）：此前用
    // `before.replace(/\s+$/, '')` 重建 head，每次重跑都会吃掉那个空行 → next !== text →
    // 每次 init init 都重写 .gitignore（非幂等，产生无谓 diff / 脏树）。
    // 2026-12-07 修既有缺陷，tests/scaffold.test.mjs 的「二次无改动」断言即此语义。
    next = `${before}${block}${after}`;
    if (!next.endsWith(nl)) next += nl;
  } else {
    next = `${head}${head ? nl + nl : ''}${block}${nl}`;
  }

  if (next === text) return { changed: false, file, added: [], removed: [] };
  if (!dryRun) atomicWriteText(file, next);
  return { changed: true, file, added, removed };
}

/** AGENTS.md 骨架（缺失才写；调用方保证不覆盖已有文件）。 */
export function buildAgentsMd({ projectName, setupCmd, buildCmd, testCmd, ports, profiles, layout, format }) {
  const firstTestCmd = Array.isArray(testCmd) ? testCmd[0] : testCmd;
  const profileLine = Array.isArray(profiles) && profiles.length ? profiles.join(' + ') : '未识别（按问答/手工配置）';
  const codeRoots = Array.isArray(layout?.codeRoots) && layout.codeRoots.length ? layout.codeRoots.join('、') : '（未配置，回落 src/）';
  const testRoots = Array.isArray(layout?.testRoots) && layout.testRoots.length ? layout.testRoots.join('、') : '（未配置，回落 test/）';
  return [
    `# ${projectName} — 项目指南（AGENTS.md）`,
    '',
    '> 面向 AI 编码代理的项目说明（init 生成骨架，按项目实际填充后删掉本提示）。',
    '> 结构参考 https://agents.md/ 。只写「代码看不出来的约定」，agent 已懂的背景不必解释。',
    '',
    '## 项目概览',
    '<!-- 一段话：这个项目是什么、技术栈与核心约束（运行时版本/打包方式/平台支持） -->',
    `<!-- 画像探测：${profileLine}；代码根：${codeRoots}；测试根：${testRoots} -->`,
    '',
    '## 命令速查',
    '',
    '| 用例 | 命令 |',
    '|------|------|',
    `| 装依赖 | \`${setupCmd || '<!-- setupCmd -->'}\` |`,
    `| 测试 | \`${firstTestCmd || '<!-- testCmd -->'}\`（**改完代码必须全绿**） |`,
    `| 构建 | \`${buildCmd || '<!-- buildCmd -->'}\` |`,
    '',
    '## 工程硬性约定',
    '<!-- 只列硬约束：路径规则、写盘方式、错误信息风格、平台兼容清单……逐条可判定 -->',
    '',
    ...(Array.isArray(format) && format.length
      ? [
          '## 代码格式',
          '',
          `- 仓库根 \`${format.map((f) => f.to).join('`、`')}\` 是格式权威（LLVM 派生：4 空格 / 90 列 / 指针右对齐）。`,
          '- 修改 C/C++ 文件后先 `clang-format -i <文件>`（或 `node .dockmaster/scripts/format-check.mjs --fix`），只格式化本次改动文件，禁止全仓重排。',
          '- 源码保持 UTF-8 无 BOM。',
          '',
        ]
      : []),
    '## 回复风格约定',
    '',
    '1. 第一句必须是直接答案或结论，禁止开场白。',
    '2. 结论 → 关键要点（最多 5 条）→ 必要细节；推测性内容标注「推测」。',
    '3. 短句 + 列表，不写大段落。',
    '',
    '## 测试指南',
    '<!-- 套件构成、隔离机制（临时目录/env 重定向）、平台差异注意点 -->',
    '',
    '## 多 Agent 并行开发约定',
    '',
    '- **禁止直接在基准分支上修改代码文件**（PreToolUse hook 会拦截）；所有代码改动走 worktree：',
    '  `node .dockmaster/scripts/feature-branch.mjs start <task-id>`，完整规程见 `.dockmaster/workflows/feature-branch.md`。',
    `- 受保护端口：${Array.isArray(ports) && ports.length ? ports.join('、') : '（未配置）'}——测试实例一律用随机/高位端口。`,
    '- 初始化/自检：`node .dockmaster/scripts/init.mjs doctor`（配置 schema、host 漂移、可移植门禁、引擎锁）。',
    '',
  ].join('\n');
}

/**
 * 模板落盘：把 .dockmaster/templates/ 下的引擎模板按字节复制到项目根目标文件。
 * 语义与 ensureGitignore 对齐：只补缺、不覆盖；目标已存在 → kept。
 * 源模板缺失 → missing；to 非法（绝对路径/含 ..）→ invalid（均不抛错，调用方告警）。
 * @returns {{status:'created'|'kept'|'missing'|'invalid', from:string, to:string}}
 */
export function ensureTemplateFile(repoRoot, { template, to } = {}, { dryRun = false } = {}) {
  const templateRel = String(template ?? '').replace(/\\/g, '/').trim();
  const toRel = String(to ?? '').replace(/\\/g, '/').trim();
  const from = path.join(repoRoot, '.dockmaster', 'templates', templateRel);
  const toFile = path.join(repoRoot, toRel);
  const invalid = !templateRel || !toRel
    || toRel.startsWith('/') || /^[A-Za-z]:/.test(toRel) || toRel.split('/').includes('..');
  if (invalid) return { status: 'invalid', from, to: toFile };
  let st;
  try {
    st = fs.statSync(from);
  } catch {
    return { status: 'missing', from, to: toFile };
  }
  if (!st.isFile()) return { status: 'missing', from, to: toFile };
  if (fs.existsSync(toFile)) return { status: 'kept', from, to: toFile };
  if (!dryRun) {
    fs.mkdirSync(path.dirname(toFile), { recursive: true });
    const tmp = `${toFile}.init.tmp`;
    fs.copyFileSync(from, tmp);
    fs.renameSync(tmp, toFile);
  }
  return { status: 'created', from, to: toFile };
}
