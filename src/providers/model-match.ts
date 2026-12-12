/** 模型名家族匹配纯算式叶子（零依赖）：归一化键、变体阶梯、候选生成。
 *  独立成叶与 pricing-core 同理由（perf-p2-polish）：候选生成是纯字符串算式，known.ts（元数据
 *  查表）与 catalog.ts（家族索引）共享同一套，gateway/pricing.ts 的查价链在其上加 IO。
 *  设计原则：候选生成机械、接受判据单一——生成器可以宽，但每条候选必须在归一索引里命中才
 *  采纳（索引锚定真值），绝不无锚猜；档位词（pro/mini/max/lite/economy/flashx…）是正规
 *  SKU、价不同，任何一层都不剥（known.ts 基名剥离的既有取舍，防错并独立型号）。
 *  命名：家族 = 同一基模型的全部变体（日期戳/版本标签/命名空间/私有前缀/大小写/点连字符）。 */

/** 归一化键：trim → 小写 → `_`/`.` → `-` → 压缩连续 `-` → 去首尾 `-`。
 *  点连字符互换有实证：官方 id 双形态并存（deepseek-v4.1-flash 与 deepseek-v4-1-flash、
 *  glm-5.3 系），目录与真实请求两侧各执一种形态；索引键与查询键必须同一函数。 */
export function normModelKey(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/[._]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** 变体阶梯：id → [id, 剥版本标签/日期戳后的各级基名…]。
 *  只剥「不变价」装饰：版本标签（ga/preview/exp/instruct/thinking/reasoning/latest）、
 *  日期戳（4 位 0731 / 6 位 260731 / 8 位 20250429 / ISO 展开 2024-07-18）、
 *  冒号变体（openrouter :thinking/:beta/:extended/:nitro/:online 等路由/模式标签）。
 *  `:free` 不剥——openrouter 免费变体真 $0，剥了会错落基型牌价；保留原样查不到价恰好
 *  落 unpriced 按 $0 计，结果反而正确。
 *  例：deepseek-v4-flash-ga-260731 → [原样, deepseek-v4-flash-260731, deepseek-v4-flash] */
export function baseModelIds(id: string): string[] {
  const out = [id]
  let s = id.trim()
  for (;;) {
    const next = s
      .replace(/[-_](?:ga|preview|exp|instruct|thinking|reasoning|latest[-_]version|latest)(?![a-z0-9])/i, '')
      // 冒号变体：冒号后缀整段剥（词法上模型 id 不含冒号，冒号即变体分隔）；:free 价格敏感保留
      .replace(/:[a-z0-9_-]*$/i, (m) => (/^:free$/i.test(m) ? m : ''))
      .replace(/[-_]\d{4}[-_]\d{2}[-_]\d{2}$/, '')
      .replace(/[-_]?\d{6}(?:\d{2})?$/, '')
      .replace(/[-_]\d{4}$/, '')
      .replace(/[-_]+$/, '')
    if (next === s || !next) break
    s = next
    out.push(s)
  }
  return out
}

/** 前导段剥离上限：私有部署前缀（hs-、acme-hs-…）逐段剥，至多 3 段——真实私有命名极少超过
 *  3 层，上限封住异常输入的候选膨胀。 */
const MAX_PREFIX_STRIP = 3

/** 候选总数上限：阶梯 × 前缀层数的组合膨胀封顶（正常输入远用不满）。 */
const MAX_CANDIDATES = 24

/** 家族候选阶梯（有序、去重）：原样 → 归一形态 → 各级基名（原样与归一两侧）→ 命名空间末段
 *  及其基名 → 前导段逐层剥离及其基名。
 *  前缀剥离护栏：余部首段 ≥2 字符（o3-mini 剥不出 mini）且余部总长 ≥5（gpt-4o/kimi-k2/
 *  deepseek-r1 的尾段太短不构成家族名）——护栏只是省候选，真值仍由索引命中锚定。
 *  例：hs-deepseek-flash-latest → [原样, hs-deepseek-flash, deepseek-flash] */
export function modelCandidates(rawId: string): string[] {
  const id = rawId.trim()
  if (!id) return []
  const out: string[] = []
  const seen = new Set<string>()
  const push = (s: string): void => {
    if (!s || seen.has(s) || out.length >= MAX_CANDIDATES) return
    seen.add(s)
    out.push(s)
  }
  const pushLadder = (s: string): void => {
    for (const c of baseModelIds(s)) push(c)
  }
  pushLadder(id)
  const norm = normModelKey(id)
  if (norm !== id) pushLadder(norm)
  // 命名空间：取 / 末段（deepseek/deepseek-flash、@cf/deepseek-ai/x、accounts/fireworks/models/x）
  const slash = id.lastIndexOf('/')
  if (slash >= 0 && slash < id.length - 1) {
    pushLadder(id.slice(slash + 1))
    const tailNorm = normModelKey(id.slice(slash + 1))
    if (tailNorm !== id.slice(slash + 1)) pushLadder(tailNorm)
  }
  // 私有前缀：归一形态逐段剥前导段（. 形态的 anthropic. 前缀经 norm 变 - 同样覆盖）
  const segs = norm.split('-')
  for (let k = 1; k <= MAX_PREFIX_STRIP && k < segs.length; k++) {
    const rest = segs.slice(k).join('-')
    const firstDash = rest.indexOf('-')
    const first = firstDash < 0 ? rest : rest.slice(0, firstDash)
    if (first.length < 2 || rest.length < 5) break
    pushLadder(rest)
  }
  return out
}
