// L2：总体模型。依赖 errors + prng。
//
// 真值必须来自「声明的总体」，不能来自「采样后观测到的那些」—— 后者正是被污染的对象。
// 模型刻意做成参数化的：真值全部有闭式，才能和模拟层做两个独立来源的互证。
// 从真实轨迹拟合经验分布留到 v0.2；v0.1 用 p50/p95/错误率 三个数就能填满（见 `fit` 子命令）。

import { SpecError } from './errors.mjs';

const SQRT2 = Math.SQRT2;

// Numerical Recipes 的 erfc 有理逼近（Chebyshev），相对误差 ~1e-15。
// 不用 1 - erf(x) 的写法：尾部会灾难性抵消，而这里恰好要算 1e-6 量级的分位数。
export function erfc(x) {
  const cof = [
    -1.3026537197817094, 6.4196979235649026e-1, 1.9476473204185836e-2, -9.561514786808631e-3,
    -9.46595344482036e-4, 3.66839497852761e-4, 4.2523324806907e-5, -2.0278578112534e-5,
    -1.624290004647e-6, 1.30365583558e-6, 1.5626441722e-8, -8.5238095915e-8,
    6.529054439e-9, 5.059343495e-9, -9.91364156e-10, -2.27365122e-10,
    9.6467911e-11, 2.394038e-12, -6.886027e-12, 8.94487e-13,
    3.13092e-13, -1.12708e-13, 3.81e-16, 7.106e-15,
  ];
  const z = Math.abs(x);
  const t = 2 / (2 + z);
  const ty = 4 * t - 2;
  let d = 0;
  let dd = 0;
  for (let j = cof.length - 1; j > 0; j -= 1) {
    const tmp = d;
    d = ty * d - dd + cof[j];
    dd = tmp;
  }
  const ans = t * Math.exp(-z * z + 0.5 * (cof[0] + ty * d) - dd);
  return x >= 0 ? ans : 2 - ans;
}

export function normCdf(z) {
  if (z === 0) return 0.5;
  return 0.5 * erfc(-z / SQRT2);
}

// Acklam 逆正态，绝对误差 < 1.15e-9。
export function invNorm(p) {
  if (!(p > 0 && p < 1)) throw new SpecError(`invNorm 的定义域是 (0,1)，收到 ${p}`);
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  let q;
  let r;
  if (p < pLow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > pHigh) {
    q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  q = p - 0.5;
  r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

function num(raw, path, { min = -Infinity, max = Infinity, exclusiveMin = false } = {}) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new SpecError('必须是有限数字', path);
  if (exclusiveMin ? !(raw > min) : raw < min) throw new SpecError(`必须 ${exclusiveMin ? '>' : '>='} ${min}`, path);
  if (raw > max) throw new SpecError(`必须 <= ${max}`, path);
  return raw;
}

function checkKeys(obj, allowed, path) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw new SpecError(`未知字段 "${k}"（允许：${allowed.join(', ')}）`, path);
  }
}

export function normalizePopulation(raw, path = 'population') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SpecError('总体必须是对象', path);
  checkKeys(raw, ['name', 'traces', 'durationMs', 'status', 'attrs'], path);

  const traces = raw.traces === undefined ? 200000 : num(raw.traces, `${path}.traces`, { min: 1 });
  const d = raw.durationMs;
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new SpecError('缺少 durationMs 模型', `${path}.durationMs`);
  checkKeys(d, ['dist', 'min', 'median', 'sigma'], `${path}.durationMs`);
  if (d.dist !== 'lognormal') throw new SpecError('v0.1 只支持 lognormal 时长分布', `${path}.durationMs.dist`);
  const dmin = d.min === undefined ? 0 : num(d.min, `${path}.durationMs.min`, { min: 0 });
  const median = num(d.median, `${path}.durationMs.median`, { min: 0, exclusiveMin: true });
  if (!(median > dmin)) throw new SpecError('median 必须大于 min', `${path}.durationMs.median`);
  const sigma = num(d.sigma, `${path}.durationMs.sigma`, { min: 0, exclusiveMin: true });

  const s = raw.status ?? { errorRate: 0 };
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new SpecError('status 必须是对象', `${path}.status`);
  let statuses;
  if (s.statuses !== undefined) {
    checkKeys(s, ['statuses'], `${path}.status`);
    if (!Array.isArray(s.statuses) || s.statuses.length === 0) throw new SpecError('statuses 必须是非空数组', `${path}.status`);
    statuses = s.statuses.map((x, i) => {
      const p = `${path}.status.statuses[${i}]`;
      if (!x || typeof x !== 'object' || Array.isArray(x)) throw new SpecError('必须是对象', p);
      checkKeys(x, ['value', 'weight'], p);
      return { value: num(x.value, `${p}.value`, { min: 100, max: 599 }), w: num(x.weight, `${p}.weight`, { min: 0 }) };
    });
  } else {
    checkKeys(s, ['errorRate', 'errorStatus', 'okStatus'], `${path}.status`);
    const errorRate = s.errorRate === undefined ? 0 : num(s.errorRate, `${path}.status.errorRate`, { min: 0, max: 1 });
    const errorStatus = s.errorStatus === undefined ? 500 : num(s.errorStatus, `${path}.status.errorStatus`, { min: 100, max: 599 });
    const okStatus = s.okStatus === undefined ? 200 : num(s.okStatus, `${path}.status.okStatus`, { min: 100, max: 599 });
    statuses = [];
    if (errorRate > 0) statuses.push({ value: errorStatus, w: errorRate });
    if (errorRate < 1) statuses.push({ value: okStatus, w: 1 - errorRate });
  }
  const sw = statuses.reduce((acc, x) => acc + x.w, 0);
  if (!(sw > 0)) throw new SpecError('status 权重和为 0', `${path}.status`);

  const attrsRaw = raw.attrs ?? {};
  if (!attrsRaw || typeof attrsRaw !== 'object' || Array.isArray(attrsRaw)) throw new SpecError('attrs 必须是对象', `${path}.attrs`);
  const attrs = {};
  for (const [k, v] of Object.entries(attrsRaw)) {
    const p = `${path}.attrs.${k}`;
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new SpecError('必须是对象', p);
    checkKeys(v, ['values', 'weights'], p);
    if (!Array.isArray(v.values) || v.values.length === 0) throw new SpecError('values 必须是非空数组', p);
    if (!v.values.every((x) => typeof x === 'string')) throw new SpecError('values 必须是字符串数组', p);
    const weights = v.weights === undefined ? v.values.map(() => 1 / v.values.length) : v.weights;
    if (!Array.isArray(weights) || weights.length !== v.values.length) {
      throw new SpecError('weights 长度必须与 values 一致', p);
    }
    const sum = weights.reduce((acc, x) => acc + num(x, `${p}.weights`, { min: 0 }), 0);
    if (!(sum > 0)) throw new SpecError('weights 和必须为正', p);
    attrs[k] = { values: v.values, weights: weights.map((x) => x / sum) };
  }

  const mu = Math.log(median - dmin);
  return {
    name: typeof raw.name === 'string' ? raw.name : 'unnamed',
    traces,
    duration: { dist: 'lognormal', min: dmin, median, sigma, mu },
    statuses: statuses.map((x) => ({ value: x.value, w: x.w / sw })),
    attrs,
  };
}

export function durationCdf(model, v) {
  const { min, mu, sigma } = model.duration;
  if (v <= min) return 0;
  return normCdf((Math.log(v - min) - mu) / sigma);
}

export function durationQuantile(model, q) {
  const { min, mu, sigma } = model.duration;
  return min + Math.exp(mu + sigma * invNorm(q));
}

export function meanDuration(model) {
  const { min, mu, sigma } = model.duration;
  return min + Math.exp(mu + (sigma * sigma) / 2);
}

/** E[V · 1{lo < V <= hi}]，闭式。lo=min / hi=Infinity 都按极限处理。 */
export function segmentMean(model, lo, hi) {
  const { min, mu, sigma } = model.duration;
  const m = Math.exp(mu + (sigma * sigma) / 2);
  const p = segmentProb(model, lo, hi);
  const zOf = (v) => {
    const t = v - min;
    if (t <= 0) return -Infinity;
    if (!Number.isFinite(t)) return Infinity;
    return (Math.log(t) - mu - sigma * sigma) / sigma;
  };
  const zHi = zOf(hi);
  const zLo = zOf(lo);
  const eAbove = m * ((zHi === Infinity ? 1 : zHi === -Infinity ? 0 : normCdf(zHi)) -
    (zLo === Infinity ? 1 : zLo === -Infinity ? 0 : normCdf(zLo)));
  return min * p + eAbove;
}

export function segmentProb(model, lo, hi) {
  const fHi = Number.isFinite(hi) ? durationCdf(model, hi) : 1;
  const fLo = Number.isFinite(lo) ? durationCdf(model, lo) : 0;
  return Math.max(0, fHi - fLo);
}

/** 属性笛卡尔积，权重相乘。组合数超过上限直接报错 —— 沉默截断会让 strata 表少几行而没人发现。 */
export function attrCombos(model, limit = 512) {
  const keys = Object.keys(model.attrs);
  let combos = [{ attrs: {}, w: 1 }];
  for (const k of keys) {
    const { values, weights } = model.attrs[k];
    const next = [];
    for (const c of combos) {
      for (let i = 0; i < values.length; i += 1) {
        next.push({ attrs: { ...c.attrs, [k]: values[i] }, w: c.w * weights[i] });
      }
    }
    combos = next;
    if (combos.length > limit) {
      throw new SpecError(`属性组合数 ${combos.length} 超过上限 ${limit}（拆小总体，或减少 attrs 维度）`);
    }
  }
  return combos;
}

/** 从 p50 / p95 / 错误率反推总体模型 —— 这三个数每个看板都有。 */
export function fitPopulation({ p50, p95, errorRate, traces, min = 0 }) {
  const z95 = invNorm(0.95);
  if (!(p50 > min) || !(p95 > p50)) throw new SpecError('需要 min < p50 < p95');
  const sigma = Math.log((p95 - min) / (p50 - min)) / z95;
  return {
    name: 'fitted',
    traces: traces ?? 200000,
    durationMs: { dist: 'lognormal', min, median: p50, sigma: Number(sigma.toFixed(6)) },
    status: { errorRate: errorRate ?? 0 },
  };
}

export function describePopulation(model) {
  const parts = [
    `traces=${model.traces}`,
    `p50=${model.duration.median}ms`,
    `p95=${durationQuantile(model, 0.95).toFixed(1)}ms`,
    `σ=${model.duration.sigma}`,
    `错误率=${(model.statuses.filter((s) => s.value >= 500).reduce((a, s) => a + s.w, 0) * 100).toFixed(3)}%`,
  ];
  const keys = Object.keys(model.attrs);
  if (keys.length > 0) parts.push(`attrs=[${keys.join(',')}]`);
  return parts.join(' ');
}
