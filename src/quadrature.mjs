// L3：把总体切成「π 与选择都不变」的单元格，并在这里算真值。
// 依赖 expr + prob + population。
//
// 为什么要切格而不是蒙特卡洛：真值必须是外部事实。切格后每个格内 π 恒定、
// 谓词取值恒定，于是计数/求和/比率/分位数都能闭式算出来，误差只剩浮点。
// 模拟层再独立跑一遍，两层不一致就弃权（SP011）。

import { durationCdf, durationQuantile, segmentMean, segmentProb, attrCombos } from './population.mjs';
import { matchesAll, thresholdsOf, leavesOf } from './expr.mjs';
import { policyThresholds } from './prob.mjs';

const EPS = 1e-12;

function buildEdges(pipeline, population, metrics) {
  const set = new Set();
  set.add(population.duration.min);
  for (const m of metrics) {
    for (const leaf of leavesOf(m.expr)) {
      for (const t of thresholdsOf(leaf, 'durationMs')) set.add(t);
    }
  }
  for (const t of policyThresholds(pipeline, 'durationMs')) set.add(t);
  const edges = [...set].filter((v) => v >= population.duration.min).sort((a, b) => a - b);
  edges.push(Infinity);
  return edges;
}

export function buildGrid(pipeline, population, metrics, sampler) {
  const edges = buildEdges(pipeline, population, metrics);
  const segments = [];
  for (let i = 0; i + 1 < edges.length; i += 1) {
    const lo = edges[i];
    const hi = edges[i + 1];
    const prob = segmentProb(population, lo, hi);
    if (prob <= 0) continue;
    segments.push({ lo, hi, prob, mean: segmentMean(population, lo, hi) });
  }
  if (segments.length === 0) throw new Error('切格失败：没有任何正概率的时长段');

  const combos = attrCombos(population);
  const cells = [];
  for (const seg of segments) {
    const rep = Number.isFinite(seg.hi) ? seg.lo + (seg.hi - seg.lo) / 2 : seg.lo + 1;
    for (const st of population.statuses) {
      for (const c of combos) {
        const values = { status: st.value, durationMs: rep, attrs: c.attrs };
        const pi = sampler.piOf(values);
        cells.push({
          w: seg.prob * st.w * c.w,
          pi,
          status: st.value,
          lo: seg.lo,
          hi: seg.hi,
          segProb: seg.prob,
          segMean: seg.mean,
          attrs: c.attrs,
          rep,
        });
      }
    }
  }

  const totalW = cells.reduce((a, c) => a + c.w, 0);
  if (Math.abs(totalW - 1) > 1e-9) throw new Error(`切格权重和应为 1，实际 ${totalW}`);

  const ePi = cells.reduce((a, c) => a + c.w * c.pi, 0);
  const pis = cells.map((c) => c.pi);
  const piConstant = Math.max(...pis) - Math.min(...pis) < EPS;

  return {
    cells,
    segments,
    edges,
    ePi,
    piConstant,
    n: population.traces,
    population,
  };
}

/** 单元格是否落在谓词选择集里。谓词与段边界对齐，所以用段内任一代表值都一致。 */
export function cellMatches(cell, preds) {
  if (preds.length === 0) return true;
  return matchesAll(preds, { status: cell.status, durationMs: cell.rep, attrs: cell.attrs });
}

function cellsFor(grid, leaf) {
  return grid.cells.filter((c) => cellMatches(c, leaf.where));
}

/** 选择集上的「总权重」与「加权时长和」，都是总体占比（乘 n 才是条数）。 */
export function selMass(grid, leaf) {
  let w = 0;
  let mean = 0;
  for (const c of cellsFor(grid, leaf)) {
    w += c.w;
    mean += c.w * c.segMean / c.segProb;
  }
  return { w, mean, cells: cellsFor(grid, leaf) };
}

/** 选择集内的条件 CDF。用于带 where 的分位数真值。 */
export function selCdf(grid, leaf, v) {
  let mass = 0;
  let total = 0;
  for (const c of cellsFor(grid, leaf)) {
    total += c.w;
    const fHi = Number.isFinite(c.hi) ? durationCdf(grid.population, Math.min(v, c.hi)) : durationCdf(grid.population, v);
    const fLo = durationCdf(grid.population, c.lo);
    mass += (c.w / c.segProb) * Math.max(0, fHi - fLo);
  }
  if (total <= 0) return 0;
  return mass / total;
}

/** π 加权（tilted）的条件 CDF：这就是「按全局速率修正后的样本分布」的极限。 */
export function tiltedCdf(grid, leaf, v) {
  let mass = 0;
  let total = 0;
  for (const c of cellsFor(grid, leaf)) {
    total += c.w * c.pi;
    const fHi = Number.isFinite(c.hi) ? durationCdf(grid.population, Math.min(v, c.hi)) : durationCdf(grid.population, v);
    const fLo = durationCdf(grid.population, c.lo);
    mass += c.pi * (c.w / c.segProb) * Math.max(0, fHi - fLo);
  }
  if (total <= 0) return 0;
  return mass / total;
}

function bisect(cdf, q, lo, hi) {
  let a = lo;
  let b = hi;
  if (cdf(b) < q) return b;
  for (let i = 0; i < 200; i += 1) {
    const m = (a + b) / 2;
    if (cdf(m) >= q) b = m;
    else a = m;
    if (b - a < 1e-10 * Math.max(1, b)) break;
  }
  return (a + b) / 2;
}

export function quantileOf(cdf, q, population) {
  const lo = population.duration.min;
  const hi = Math.max(durationQuantile(population, 0.999999) * 4, lo + 1);
  return bisect(cdf, q, lo, hi);
}

/** π 在指标字段上是否单调（对每个 (status, attrs) 分组检查）。 */
export function monotoneInField(grid, field) {
  if (field !== 'durationMs') return 'none';
  const groups = new Map();
  for (const c of grid.cells) {
    const key = `${c.status}|${JSON.stringify(c.attrs)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  let sawUp = false;
  let sawDown = false;
  for (const arr of groups.values()) {
    arr.sort((x, y) => x.lo - y.lo);
    for (let i = 1; i < arr.length; i += 1) {
      if (arr[i].pi > arr[i - 1].pi + EPS) sawUp = true;
      if (arr[i].pi < arr[i - 1].pi - EPS) sawDown = true;
    }
  }
  if (sawUp && sawDown) return 'none';
  if (sawUp) return 'up';
  if (sawDown) return 'down';
  return 'flat';
}
