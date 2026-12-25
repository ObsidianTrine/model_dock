// layout.mjs — 描述符「项目布局」解析与路径分类（可移植性收口，2026-12-05）。
// 背景：引擎模块对项目形状的历史假设（src/ 代码根、test/ 测试根、docs/ 文档根、
// TS/JS 扩展名、// 注释）散落在 policy/gates/scan/queue 多处硬编码——非该布局的项目
// （Python src/+tests/、C++、混合栈）信号静默归零、分级失真。本模块把项目形状收敛为
// workflow.json 的 `layout` 键，引擎只经此读取，缺省回落 node-ts 画像（零配置即可
// 运行 Node/TS 项目）。字段（全部可选，缺省即画像值）：
//   codeRoots      代码根前缀（改动参与 port_scan / TODO 巡检 / L1 分级）；如 ["src/"]
//   testRoots      测试根前缀（L0 白名单与验收锚点参考）；如 ["test/"] 或 ["tests/"]
//   docRoots       文档根前缀（L0 白名单）；如 ["docs/"]
//   codeExts       代码文件扩展名（TODO 巡检收集 / 验收锚点 / known-issues 定位）；
//                  如 [".py"]、[".cpp",".hpp"]
//   commentSyntax  行注释起头形态（TODO/FIXME 巡检用）；如 ["#"] 或 ["//"]
// 匹配语义：根前缀按「目录前缀」匹配（"src/" 命中 src/ 下任意深度；裸 "src" 命中
// src 目录与 src 开头的路径段）。非法条目静默丢弃（与 workflow-config 各键同口径：
// 配置错不阻断启动，无效条目不生效）。
// 零第三方依赖（.dockmaster/ 工具链红线）。

/** node-ts 画像（全部 layout 键的缺省值——零配置即可运行）。 */
export const DEFAULT_LAYOUT = Object.freeze({
  codeRoots: ['src/'],
  testRoots: ['test/'],
  docRoots: ['docs/'],
  codeExts: ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx', '.tsx'],
  commentSyntax: ['//'],
});

const ROOT_KEYS = ['codeRoots', 'testRoots', 'docRoots'];

/** 规整 layout 键：raw 缺失/非法 → 逐键回落 DEFAULT_LAYOUT；合法条目才覆盖。
 *  条目只认字符串（路径/扩展名里的数字等异型值直接丢弃——比 workflow-config 的
 *  strArr 更严一格：布局键是分类判据，异型值照单全收会让分级/巡检静默失真）。 */
export function resolveLayout(raw) {
  const out = { codeExts: [...DEFAULT_LAYOUT.codeExts], commentSyntax: [...DEFAULT_LAYOUT.commentSyntax] };
  for (const k of ROOT_KEYS) out[k] = [...DEFAULT_LAYOUT[k]];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const strList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean) : null);
  for (const k of ROOT_KEYS) {
    const list = strList(raw[k]);
    if (list?.length) out[k] = list;
  }
  const exts = strList(raw.codeExts);
  if (exts?.length) out.codeExts = exts.map((e) => (e.startsWith('.') ? e : `.${e}`));
  const comments = strList(raw.commentSyntax);
  if (comments?.length) out.commentSyntax = comments;
  return out;
}

/** 相对路径是否命中根前缀清单（"src/" 或 "src" 都按目录前缀匹配；正斜杠归一）。
 *  空清单 = 不命中任何路径（调用方语义：未配置 → 不启用该面）。 */
export function pathUnderRoots(relPath, roots) {
  const f = String(relPath ?? '').replace(/\\/g, '/');
  if (!f) return false;
  return (roots ?? []).some((r) => {
    const root = String(r ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (!root) return false;
    return f === root || f.startsWith(`${root}/`);
  });
}

/** 文件名是否带清单内扩展名（大小写不敏感）。 */
export function hasCodeExt(name, exts) {
  const f = String(name ?? '').toLowerCase();
  return (exts ?? []).some((e) => f.endsWith(String(e ?? '').toLowerCase()));
}
