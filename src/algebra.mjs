// L4：代数层。用闭式/切格算出「真值」与「看板那个估计量的极限」，给出偏差因子与修正形式。
// 依赖 expr + prob + population + quadrature。
//
// 这一层不做任何抽样：它回答的是「样本量趋于无穷时，看板上的数字会收敛到哪」。
// 有限样本的噪声由模拟层负责，两层职责不重叠。

import { durationQuantile } from './population.mjs';
import { cellMatches, monotoneInField, quantileOf, selCdf, selMass, tiltedCdf } from './quadrature.mjs';

const EPS = 1e-12;

function sign(x) {
  if (x > EPS) return 'up';
  if (x < -EPS) return 'down';
  return 'flat';
}

function safeRatio(a, b) {
  if (!(Math.abs(b) > 0)) return null;
  return a / b;
}

/** 选择集上的 π 加权质量。 */
function piMass(grid, leaf) {
  let m = 0;
  for (const c of grid.cells) if (cellMatches(c, leaf.where)) m += c.w * c.pi;
  return m;
}

/** 选择集上的 π 加权时长和（用于求和与均值）。 */
function piMeanMass(grid, leaf) {
  let m = 0;
  for (const c of grid.cells) if (cellMatches(c, leaf.where)) m += c.pi * (c.w / c.segProb) * c.segMean;
  return m;
}

/**
 * 二段式比率反演（Möbius）。
 * 观测比率 r = p·k_num / (p·k_num + (1-p)·k_rest)
 * 反解 p = r·k_rest / (k_num + r·(k_rest - k_num))
 * 注意这不是「除以某个数」：修正量随观测值变化，标量因子必然修不对。
 */
export function mobiusInverse(r, kNum, kRest) {
  if (!(kNum > 0)) return null;
  const den = kNum + r * (kRest - kNum);
  if (!(Math.abs(den) > EPS)) return null;
  const p = (r * kRest) / den;
  if (!(p >= 0 && p <= 1)) return null;
  return p;
}

function twoPartition(grid, metric) {
  const num = metric.expr.num;
  const den = metric.expr.den;
  const denCells = grid.cells.filter((c) => cellMatches(c, den.where));
  const numCells = denCells.filter((c) => cellMatches(c, num.where));
  if (numCells.length === 0) return null;
  if (numCells.length === denCells.length) return null;
  const pis = (arr) => {
    const s = new Set(arr.map((c) => c.pi.toFixed(12)));
    return s.size === 1 ? Number([...s][0]) : null;
  };
  const kNum = pis(numCells);
  const kRest = pis(denCells.filter((c) => !cellMatches(c, num.where)));
  if (kNum === null || kRest === null) return null;
  return { kNum, kRest };
}

export function analyzeMetric(metric, grid, sampler) {
  const assumedRate = sampler.assumedRate;
  const e = metric.expr;
  const result = {
    name: metric.name,
    kind: e.kind,
    assumedRate,
    ePi: grid.ePi,
    piConstant: grid.piConstant,
    truth: null,
    limit: null,
    factor: null,
    direction: 'flat',
    proof: 'none',
    correction: 'none-needed',
    correctionDetail: null,
    mobius: null,
    contradiction: false,
    notes: [],
  };

  if (e.kind === 'distinct') {
    result.notes.push('去重计数在抽样下不可辨识：只能给出「观测值 ≤ 真值」的单侧界');
    return result;
  }

  if (e.kind === 'count' || e.kind === 'sum' || e.kind === 'avg') {
    const leaf = e;
    const mass = selMass(grid, leaf);
    const truthTotal = e.kind === 'count' ? mass.w : mass.mean;
    const piTotal = e.kind === 'count' ? piMass(grid, leaf) : piMeanMass(grid, leaf);
    const truth = e.kind === 'avg' ? safeRatio(mass.mean, mass.w) : grid.n * truthTotal;
    const limit = e.kind === 'avg'
      ? safeRatio(piTotal, piMass(grid, leaf))
      : grid.n * (piTotal / assumedRate);
    result.truth = truth;
    result.limit = limit;
    result.factor = safeRatio(limit, truth);
    result.direction = sign((result.factor ?? 1) - 1);
    if (e.kind === 'avg' && grid.piConstant) result.correction = 'none-needed';
    else if (e.kind === 'avg') result.correction = 'horvitz-thompson';
    else if (grid.piConstant) result.correction = 'none-needed';
    else result.correction = 'horvitz-thompson';
    if (e.kind === 'avg' && grid.piConstant) result.direction = 'flat';
    return result;
  }

  if (e.kind === 'ratio') {
    const num = piMass(grid, e.num);
    const den = piMass(grid, e.den);
    const tNum = selMass(grid, e.num).w;
    const tDen = selMass(grid, e.den).w;
    result.truth = safeRatio(tNum, tDen);
    result.limit = safeRatio(num, den);
    result.factor = safeRatio(result.limit, result.truth);
    result.direction = sign((result.factor ?? 1) - 1);
    if (grid.piConstant) {
      result.correction = 'none-needed';
      result.direction = 'flat';
      result.factor = 1;
      result.limit = result.truth;
    } else {
      const part = twoPartition(grid, metric);
      if (part) {
        result.mobius = part;
        result.correction = 'mobius';
        result.correctionDetail = `p = r·${part.kRest} / (${part.kNum} + r·(${part.kRest} − ${part.kNum}))`;
      } else {
        result.correction = 'none';
        result.notes.push('选择集内 π 不是二段常数，没有标量修正；只能逐条 HT 加权');
      }
    }
    return result;
  }

  if (e.kind === 'quantile') {
    const truth = quantileOf((v) => selCdf(grid, e, v), e.q, grid.population);
    result.truth = truth;
    if (grid.piConstant) {
      result.limit = truth;
      result.factor = 1;
      result.direction = 'flat';
      result.correction = 'none-needed';
    } else {
      const limit = quantileOf((v) => tiltedCdf(grid, e, v), e.q, grid.population);
      result.limit = limit;
      result.factor = safeRatio(limit, truth);
      result.direction = sign(limit - truth);
      result.correction = 'horvitz-thompson';
      const mono = monotoneInField(grid, e.field);
      if (mono === 'up' || mono === 'down') {
        result.proof = `monotone-pi:${mono}`;
        const implied = mono === 'up' ? 'up' : 'down';
        if (result.direction !== 'flat' && result.direction !== implied) {
          result.contradiction = true;
          result.notes.push(`单调性证明说 ${implied}，但算出来的极限是 ${result.direction} —— 两层证据矛盾`);
        }
      }
    }
    result.notes.push(`真值 ${truth.toFixed(2)}ms，观测极限 ${(result.limit ?? truth).toFixed(2)}ms（${e.field}）`);
    result.notes.push(`p99 真值 ${durationQuantile(grid.population, 0.99).toFixed(2)}ms（总体模型）`);
    return result;
  }

  throw new Error(`代数层未实现的聚合：${e.kind}`);
}
