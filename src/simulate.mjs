// L4：模拟层。真跑抽样，得到「看板值 / HT 值 / 经验真值」三个数。
// 依赖 expr + prob + population + prng。
//
// 与代数层的分工：代数层给「极限」与「偏差因子」，模拟层给「有限样本下实际会看到什么」。
// 两层用不同的代码路径算同一件事，不一致就弃权 —— 这是本项目唯一的正确性保障。

import { invNorm, durationCdf } from './population.mjs';
import { makeRng, pickWeighted } from './prng.mjs';
import { matchesAll } from './expr.mjs';

function drawTrace(rng, population, sampler) {
  const q = rng();
  const { min, mu, sigma } = population.duration;
  const durationMs = min + Math.exp(mu + sigma * invNorm(Math.min(Math.max(q, 1e-12), 1 - 1e-12)));
  const si = pickWeighted(rng, population.statuses.map((s) => s.w));
  const status = population.statuses[si].value;
  const attrs = {};
  for (const [k, spec] of Object.entries(population.attrs)) {
    attrs[k] = spec.values[pickWeighted(rng, spec.weights)];
  }
  const values = { status, durationMs, attrs };
  return { status, durationMs, attrs, values, pi: sampler.piOf(values) };
}

function drawPool(rng, population, sampler, count) {
  const pool = new Array(count);
  for (let i = 0; i < count; i += 1) pool[i] = drawTrace(rng, population, sampler);
  return pool;
}

function quantileSorted(sorted, q) {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * π 加权分位数。定义：按值排序后取「累计权重中点」作为该点的分位位置，
 * 在 q 落入的相邻两点之间线性插值（midpoint 定义，与 numpy 的 weighted quantile 同族）。
 * 不用「第一个累计权重跨过 q 就返回」—— 那是阶梯函数，等权重时也和普通分位数差一个下标，
 * 会让「均匀采样下 HT 与 naive 应当一致」这条性质测不出来。
 */
export function weightedQuantile(pairs, q) {
  if (pairs.length === 0) return null;
  pairs.sort((a, b) => a.v - b.v);
  let total = 0;
  for (const p of pairs) total += p.w;
  if (!(total > 0)) return null;
  const pos = [];
  let cum = 0;
  for (const p of pairs) {
    pos.push((cum + p.w / 2) / total);
    cum += p.w;
  }
  if (q <= pos[0]) return pairs[0].v;
  if (q >= pos[pos.length - 1]) return pairs[pairs.length - 1].v;
  for (let i = 1; i < pos.length; i += 1) {
    if (pos[i] >= q) {
      const span = pos[i] - pos[i - 1];
      const frac = span > 0 ? (q - pos[i - 1]) / span : 0;
      return pairs[i - 1].v + (pairs[i].v - pairs[i - 1].v) * frac;
    }
  }
  return pairs[pairs.length - 1].v;
}

function leafMatch(leaf, t) {
  return matchesAll(leaf.where, t.values);
}

/** 在一个池子上算某个指标的三套数：真值（不抽样）、naive（按 assumedRate）、HT（逐条加权）。 */
function computeOnPool(metric, pool, { kept }) {
  const e = metric.expr;
  const rows = kept ? pool.filter((t) => t.kept) : pool;
  if (e.kind === 'count') {
    let c = 0;
    for (const t of rows) if (leafMatch(e, t)) c += 1;
    return c / pool.length;
  }
  if (e.kind === 'sum') {
    let s = 0;
    for (const t of rows) if (leafMatch(e, t)) s += t.durationMs;
    return s / pool.length;
  }
  if (e.kind === 'avg') {
    let s = 0;
    let c = 0;
    for (const t of rows) if (leafMatch(e, t)) { s += t.durationMs; c += 1; }
    return c === 0 ? null : s / c;
  }
  if (e.kind === 'ratio') {
    let a = 0;
    let b = 0;
    for (const t of rows) {
      if (leafMatch(e.den, t)) {
        b += 1;
        if (leafMatch(e.num, t)) a += 1;
      }
    }
    return b === 0 ? null : a / b;
  }
  if (e.kind === 'quantile') {
    const vals = [];
    for (const t of rows) if (leafMatch(e, t)) vals.push(t.durationMs);
    if (vals.length === 0) return null;
    vals.sort((x, y) => x - y);
    return quantileSorted(vals, e.q);
  }
  if (e.kind === 'distinct') {
    const set = new Set();
    for (const t of rows) {
      if (!leafMatch(e, t)) continue;
      const v = e.field.startsWith('attrs.') ? t.attrs[e.field.slice(6)] : t[e.field];
      if (v !== undefined) set.add(String(v));
    }
    return set.size;
  }
  throw new Error(`模拟层未实现的聚合：${e.kind}`);
}

function computeHt(metric, pool, assumedRate) {
  const e = metric.expr;
  const rows = pool.filter((t) => t.kept && t.pi > 0);
  if (e.kind === 'count') {
    let s = 0;
    for (const t of rows) if (leafMatch(e, t)) s += 1 / t.pi;
    return s / pool.length;
  }
  if (e.kind === 'sum') {
    let s = 0;
    for (const t of rows) if (leafMatch(e, t)) s += t.durationMs / t.pi;
    return s / pool.length;
  }
  if (e.kind === 'avg') {
    let s = 0;
    let w = 0;
    for (const t of rows) if (leafMatch(e, t)) { s += t.durationMs / t.pi; w += 1 / t.pi; }
    return w === 0 ? null : s / w;
  }
  if (e.kind === 'ratio') {
    let a = 0;
    let b = 0;
    for (const t of rows) {
      if (!leafMatch(e.den, t)) continue;
      b += 1 / t.pi;
      if (leafMatch(e.num, t)) a += 1 / t.pi;
    }
    return b === 0 ? null : a / b;
  }
  if (e.kind === 'quantile') {
    const pairs = [];
    for (const t of rows) if (leafMatch(e, t)) pairs.push({ v: t.durationMs, w: 1 / t.pi });
    return weightedQuantile(pairs, e.q);
  }
  return null;
}

function naiveFromHt(metric, pool, assumedRate) {
  const e = metric.expr;
  const rows = pool.filter((t) => t.kept);
  if (e.kind === 'count') {
    let c = 0;
    for (const t of rows) if (leafMatch(e, t)) c += 1;
    return c / pool.length / assumedRate;
  }
  if (e.kind === 'sum') {
    let s = 0;
    for (const t of rows) if (leafMatch(e, t)) s += t.durationMs;
    return s / pool.length / assumedRate;
  }
  return computeOnPool(metric, pool, { kept: true });
}

function stdev(xs) {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  const v = xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1);
  return Math.sqrt(v);
}

/**
 * 跑一遍模拟。返回每个指标的 { truth, naive, ht, biasFactor, htFactor, se, ci }。
 * 批内均值 ± 批间标准误：SE 只反映抽样噪声，不掩盖系统性偏差。
 */
export function simulateAll(metrics, ctx, opts = {}) {
  const { population, sampler } = ctx;
  const samples = opts.samples ?? 24000;
  const truthSamples = opts.truthSamples ?? 100000;
  const batches = opts.batches ?? 24;
  const seed = opts.seed ?? 20261213;
  if (samples % batches !== 0) throw new Error('samples 必须能被 batches 整除');

  const rngTruth = makeRng(seed + 7919);
  const truthPool = drawPool(rngTruth, population, sampler, truthSamples);

  const rng = makeRng(seed);
  const perBatch = samples / batches;
  const batchPools = [];
  for (let b = 0; b < batches; b += 1) {
    const pool = drawPool(rng, population, sampler, perBatch);
    for (const t of pool) t.kept = rng() < t.pi;
    batchPools.push(pool);
  }
  const all = batchPools.flat();

  return metrics.map((metric) => {
    const e = metric.expr;
    const truthRaw = computeOnPool(metric, truthPool, { kept: false });
    const scale = e.kind === 'count' || e.kind === 'sum' ? population.traces : 1;
    const truth = truthRaw === null ? null : truthRaw * scale;
    // 真值池里落在分母选择集上的条数：用来给「闭式真值 vs 经验真值」定容差。
    const denLeafForPool = e.kind === 'ratio' ? e.den : e;
    let poolDen = 0;
    for (const t of truthPool) if (leafMatch(denLeafForPool, t)) poolDen += 1;

    const naiveBatch = [];
    const htBatch = [];
    for (const pool of batchPools) {
      const nv = naiveFromHt(metric, pool, sampler.assumedRate);
      const ht = computeHt(metric, pool, sampler.assumedRate);
      if (nv !== null) naiveBatch.push(nv * scale);
      if (ht !== null) htBatch.push(ht * scale);
    }
    const mean = (xs) => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);
    const naive = mean(naiveBatch);
    const ht = mean(htBatch);
    const seOf = (xs) => (xs.length < 2 || truth === null || truth === 0 || e.kind === 'distinct'
      ? null
      : stdev(xs) / Math.sqrt(xs.length) / Math.abs(truth));
    const naiveSe = seOf(naiveBatch);
    const htSe = seOf(htBatch);

    let ci = null;
    const denLeaf = e.kind === 'ratio' ? e.den : e;
    let hits = 0;
    for (const t of all) if (t.kept && leafMatch(denLeaf, t)) hits += 1;
    if (e.kind === 'quantile') {
      const vals = [];
      for (const t of all) if (t.kept && leafMatch(e, t)) vals.push(t.durationMs);
      if (vals.length >= 30) {
        vals.sort((x, y) => x - y);
        const n = vals.length;
        const centre = n * e.q;
        const half = 1.959964 * Math.sqrt(n * e.q * (1 - e.q));
        const k1 = Math.max(0, Math.min(n - 1, Math.floor(centre - half)));
        const k2 = Math.max(0, Math.min(n - 1, Math.ceil(centre + half)));
        ci = { lo: vals[k1], hi: vals[k2], n };
      }
    }

    return {
      name: metric.name,
      kind: e.kind,
      truth,
      naive,
      ht,
      biasFactor: e.kind === 'distinct' || naive === null || truth === null || truth === 0 ? null : naive / truth,
      htFactor: e.kind === 'distinct' || ht === null || truth === null || truth === 0 ? null : ht / truth,
      naiveSe,
      htSe,
      ci,
      hits,
      sampled: all.filter((t) => t.kept).length,
      samples: all.length,
      truthSamples,
      poolDen,
    };
  });
}

/** 从 p50/p95 反推的总体，反算 p95 是否自洽（用于 fit 子命令的自检）。 */
export function p95Of(model) {
  return model.duration.min + Math.exp(model.duration.mu + model.duration.sigma * invNorm(0.95));
}

export { durationCdf };
