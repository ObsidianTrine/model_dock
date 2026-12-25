// profiles.mjs — 画像合并与配置建议（纯函数，便于 node:test 覆盖）。
// 合并语义：数组并集（保持声明顺序）、标量取第一个非空；同一命令出现多个不同值时
// 标记 ambiguous 并由调用方留空/追问——绝不臆造命令。

const COMMAND_KEYS = ['testCmd', 'testCmdL0', 'setupCmd', 'buildCmd', 'lintCmd', 'typecheckCmd'];
const LIST_KEYS = ['corePaths', 'releasePaths', 'productPaths'];

const uniq = (arr) => {
  const out = [];
  const seen = new Set();
  for (const x of arr) {
    const k = JSON.stringify(x);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(x);
    }
  }
  return out;
};

const isPresent = (v) => v !== null && v !== undefined && !(typeof v === 'string' && v.trim() === '') && !(Array.isArray(v) && v.length === 0);

/**
 * 合并多个画像。
 * @param {Map<string, any>} defs
 * @param {string[]} ids
 * @returns {{ ids, layout, commands, ambiguous, format, securityScan, packageManager, corePaths, releasePaths, productPaths, notes }}
 */
export function mergeProfiles(defs, ids) {
  const matched = ids.map((id) => defs.get(id)).filter(Boolean);
  const layout = { codeRoots: [], testRoots: [], docRoots: [], codeExts: [], commentSyntax: [] };
  const commands = Object.fromEntries(COMMAND_KEYS.map((k) => [k, null]));
  const commandValues = Object.fromEntries(COMMAND_KEYS.map((k) => [k, []]));
  const ambiguous = {};
  const lists = Object.fromEntries(LIST_KEYS.map((k) => [k, []]));
  const securityScans = [];
  const formats = [];
  const pms = [];
  const notes = [];

  for (const def of matched) {
    const l = def.layout ?? {};
    for (const k of Object.keys(layout)) {
      if (Array.isArray(l[k])) layout[k].push(...l[k].map((x) => String(x)));
    }
    const c = def.commands ?? {};
    for (const k of COMMAND_KEYS) {
      if (isPresent(c[k])) commandValues[k].push(c[k]);
    }
    for (const k of LIST_KEYS) {
      if (Array.isArray(def[k])) lists[k].push(...def[k].map((x) => String(x)));
    }
    // format：模板落盘声明（[{template,to}]），数组并集、按 JSON 去重
    if (Array.isArray(def.format)) {
      for (const entry of def.format) {
        const template = typeof entry?.template === 'string' ? entry.template.trim() : '';
        const to = typeof entry?.to === 'string' ? entry.to.trim() : '';
        if (template && to) formats.push({ template, to });
      }
    }
    if (isPresent(def.securityScan)) securityScans.push(def.securityScan);
    if (isPresent(def.packageManager)) pms.push(String(def.packageManager));
    if (Array.isArray(def.notes)) notes.push(...def.notes.map((x) => String(x)));
  }

  for (const k of Object.keys(layout)) layout[k] = uniq(layout[k]);
  for (const k of COMMAND_KEYS) {
    const vals = uniq(commandValues[k]);
    if (vals.length === 1) commands[k] = vals[0];
    else if (vals.length > 1) {
      ambiguous[k] = vals;
      commands[k] = null; // 多画像给出不同命令：留空等人工/交互确认
    }
  }
  for (const k of LIST_KEYS) lists[k] = uniq(lists[k]);
  const scans = uniq(securityScans);
  const pm = uniq(pms);

  return {
    ids,
    layout,
    commands,
    ambiguous,
    format: uniq(formats),
    securityScan: scans.length === 1 ? scans[0] : null,
    ambiguousSecurityScan: scans.length > 1 ? scans : null,
    packageManager: pm.length === 1 ? pm[0] : null,
    corePaths: lists.corePaths,
    releasePaths: lists.releasePaths,
    productPaths: lists.productPaths,
    notes: uniq(notes),
  };
}

/** 由探测结果补全命令：package.json scripts 优先于画像缺省（更接近项目真实入口）。 */
export function resolveCommands(merged, repo) {
  const out = { ...merged.commands };
  if (repo?.testScript) out.testCmd = repo.testScript;
  if (repo?.buildScript) out.buildCmd = repo.buildScript;
  if (repo?.lintCmd) out.lintCmd = repo.lintCmd;
  if (repo?.typecheckCmd) out.typecheckCmd = repo.typecheckCmd;
  return out;
}

/** 给 init / profile 子命令展示的建议配置（只含能确定的值）。 */
export function suggestConfig(merged, repo) {
  const commands = resolveCommands(merged, repo);
  const out = {
    layout: merged.layout,
    onboardingDocs: ['AGENTS.md'],
    productPaths: merged.productPaths,
  };
  if (commands.testCmd) out.testCmd = commands.testCmd;
  if (commands.testCmdL0) out.testCmdL0 = commands.testCmdL0;
  if (commands.setupCmd) out.setupCmd = commands.setupCmd;
  if (commands.buildCmd) out.buildCmd = commands.buildCmd;
  if (commands.lintCmd) out.lintCmd = commands.lintCmd;
  if (commands.typecheckCmd) out.typecheckCmd = commands.typecheckCmd;
  if (merged.packageManager) out.packageManager = merged.packageManager;
  if (Array.isArray(merged.format) && merged.format.length) out.format = merged.format;
  if (merged.securityScan) out.securityScan = merged.securityScan;
  if (repo?.ciWorkflow) out.ci = { workflowName: repo.ciWorkflow };
  if (repo?.knownIssuesDoc) out.knownIssuesDoc = repo.knownIssuesDoc;
  return out;
}
