// stats.mjs — 指标统计原语：Wilson 区间、分位数、确定性 bootstrap、McNemar、BH。
//
// 原则：小样本不装大尾巴狼。比例给 Wilson 区间；时长/成本给 p50/p90 + bootstrap 区间；
// 样本不足时由调用方标 insufficient，本模块只负责如实计算。

/** Wilson score interval（95% 缺省）。 */
export function wilson(success, n, z = 1.96) {
  const k = Number(success);
  const total = Number(n);
  if (!Number.isFinite(k) || !Number.isFinite(total) || total <= 0) {
    return { value: null, lo: null, hi: null, n: Number.isFinite(total) ? total : 0 };
  }
  const p = Math.min(1, Math.max(0, k / total));
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  return {
    value: p,
    lo: Math.max(0, center - half),
    hi: Math.min(1, center + half),
    n: total,
  };
}

export function quantile(values, q) {
  const arr = values.filter((v) => Number.isFinite(v)).slice().sort((a, b) => a - b);
  if (!arr.length) return null;
  if (arr.length === 1) return arr[0];
  const pos = (arr.length - 1) * Math.min(1, Math.max(0, q));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return arr[lo];
  return arr[lo] + (arr[hi] - arr[lo]) * (pos - lo);
}

export function median(values) {
  return quantile(values, 0.5);
}

export function mean(values) {
  const arr = values.filter((v) => Number.isFinite(v));
  if (!arr.length) return null;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

/** 确定性 PRNG：同一 seed 得到同一 bootstrap 结果，报表可复算。 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 对统计量做 bootstrap 区间。
 * @param {number[]} values
 * @param {{stat?: 'median'|'p90'|'mean', iterations?: number, seed?: number}} opts
 */
export function bootstrapCI(values, opts = {}) {
  const arr = values.filter((v) => Number.isFinite(v));
  const stat = opts.stat ?? 'median';
  const iterations = Math.max(200, Math.min(20000, opts.iterations ?? 2000));
  const seed = opts.seed ?? 20261207;
  if (!arr.length) return { value: null, lo: null, hi: null, n: 0, stat };
  const point = stat === 'mean' ? mean(arr) : stat === 'p90' ? quantile(arr, 0.9) : median(arr);
  if (arr.length < 3) return { value: point, lo: null, hi: null, n: arr.length, stat, insufficient: true };
  const rand = mulberry32(seed);
  const samples = [];
  for (let i = 0; i < iterations; i += 1) {
    const draw = new Array(arr.length);
    for (let j = 0; j < arr.length; j += 1) draw[j] = arr[Math.floor(rand() * arr.length)];
    samples.push(stat === 'mean' ? mean(draw) : stat === 'p90' ? quantile(draw, 0.9) : median(draw));
  }
  samples.sort((a, b) => a - b);
  return {
    value: point,
    lo: samples[Math.floor(iterations * 0.025)],
    hi: samples[Math.floor(iterations * 0.975) - 1],
    n: arr.length,
    stat,
  };
}

/** 组合数：n 较小（<1000）时迭代计算，避免阶乘溢出。 */
function choose(n, k) {
  const kk = Math.min(k, n - k);
  let r = 1;
  for (let i = 1; i <= kk; i += 1) r = (r * (n - kk + i)) / i;
  return r;
}

/** McNemar 精确检验（双侧二项）。返回 p 值；n=0 时 p=1。 */
export function mcnemarExact(b, c) {
  const bb = Number(b) || 0;
  const cc = Number(c) || 0;
  const n = bb + cc;
  if (!n) return { p: 1, b: bb, c: cc, n: 0 };
  const k = Math.min(bb, cc);
  let tail = 0;
  for (let i = 0; i <= k; i += 1) tail += choose(n, i);
  const p = Math.min(1, (2 * tail) / 2 ** n);
  return { p, b: bb, c: cc, n };
}

/** Benjamini–Hochberg FDR；输入 [{id, p}]，返回同序结果带 q 值与 reject。 */
export function benjaminiHochberg(items, alpha = 0.05) {
  const valid = items.filter((x) => Number.isFinite(x.p));
  const sorted = valid.slice().sort((a, b) => a.p - b.p);
  const m = sorted.length;
  const q = new Map();
  let prev = 1;
  for (let i = m - 1; i >= 0; i -= 1) {
    const val = Math.min(prev, (sorted[i].p * m) / (i + 1));
    q.set(sorted[i].id, val);
    prev = val;
  }
  return items.map((x) => ({
    ...x,
    q: q.has(x.id) ? q.get(x.id) : null,
    reject: q.has(x.id) ? q.get(x.id) <= alpha : false,
  }));
}

/** 两比例差值（绝对百分点）+ 近似区间。用于“提升了多少”的报告。 */
export function diffRate(a, an, b, bn, z = 1.96) {
  if (!an || !bn) return { diff: null, lo: null, hi: null };
  const pa = a / an;
  const pb = b / bn;
  const se = Math.sqrt((pa * (1 - pa)) / an + (pb * (1 - pb)) / bn);
  return { diff: pa - pb, lo: pa - pb - z * se, hi: pa - pb + z * se };
}

export function formatPct(value, digits = 1) {
  if (!Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(digits)}%`;
}

export function formatPctCI(ci, digits = 1) {
  if (!ci || !Number.isFinite(ci.value)) return '—';
  if (!Number.isFinite(ci.lo) || !Number.isFinite(ci.hi)) return `${formatPct(ci.value, digits)} (n=${ci.n})`;
  return `${formatPct(ci.value, digits)} [${formatPct(ci.lo, digits)}, ${formatPct(ci.hi, digits)}] n=${ci.n}`;
}

export function formatMinutes(min) {
  if (!Number.isFinite(min)) return '—';
  if (min < 1) return '<1m';
  if (min < 60) return `${Math.round(min)}m`;
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return `${h}h${m ? `${m}m` : ''}`;
}

export function formatTokens(n) {
  if (!Number.isFinite(n)) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}
