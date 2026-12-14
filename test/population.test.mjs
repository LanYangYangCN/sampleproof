import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  erfc, normCdf, invNorm, normalizePopulation, durationCdf, durationQuantile, meanDuration,
  segmentMean, segmentProb, attrCombos, fitPopulation, describePopulation,
} from '../src/population.mjs';
import { SpecError } from '../src/errors.mjs';

const base = {
  name: 't',
  traces: 100000,
  durationMs: { dist: 'lognormal', min: 0, median: 120, sigma: 1.1 },
  status: { errorRate: 0.012, errorStatus: 500, okStatus: 200 },
  attrs: { tenant: { values: ['a', 'b'], weights: [0.7, 0.3] } },
};

const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} 与 ${b} 相差超过 ${tol}`);

test('erfc 与已知值一致（含负半轴与尾部）', () => {
  near(erfc(0), 1, 1e-14);
  near(erfc(0.5), 0.4795001221869535, 1e-14);
  near(erfc(1), 0.15729920705028513, 1e-14);
  near(erfc(2), 0.004677734981047266, 1e-15);
  near(erfc(-1), 1.8427007929497148, 1e-14);
  near(erfc(3), 2.2090496998585441e-5, 1e-16);
});

test('erfc 在尾部没有灾难性抵消（1e-30 量级仍为正且单调）', () => {
  // 这条正是「不用 1 - erf(x)」的理由：尾部必须能算，否则 1e-6 的分位数会失真。
  let prev = Infinity;
  for (const x of [5, 6, 7, 8, 9, 10]) {
    const v = erfc(x);
    assert.ok(v > 0, `erfc(${x}) 应当为正，得到 ${v}`);
    assert.ok(v < prev, `erfc 应当单调下降，在 ${x} 处失败`);
    prev = v;
  }
  // 尾部比值 ~ (9/10)·e^{-(100-81)} = 5.05e-9 —— 这条只有真的算出尾部才能过
  near(erfc(10) / erfc(9), 5.048275458660605e-9, 1e-10 * 5.048275458660605e-9);
});

test('normCdf 的对称性与已知分位点', () => {
  near(normCdf(0), 0.5, 1e-15);
  near(normCdf(1.959963984540054), 0.975, 1e-9);
  near(normCdf(-1.959963984540054), 0.025, 1e-9);
  near(normCdf(1) + normCdf(-1), 1, 1e-14);
});

test('invNorm 与 normCdf 互为逆（两条不同代码路径）', () => {
  // invNorm 用 Acklam 有理逼近，normCdf 用 Chebyshev erfc —— 不是同一段代码的反函数，
  // 因此这条往返测试是真的互证，不是自证。
  for (const p of [1e-6, 0.001, 0.024, 0.025, 0.3, 0.5, 0.7, 0.975, 0.999, 1 - 1e-6]) {
    near(normCdf(invNorm(p)), p, 1e-7);
  }
});

test('invNorm 已知值', () => {
  near(invNorm(0.5), 0, 1e-12);
  near(invNorm(0.95), 1.6448536269514722, 1e-8);
  near(invNorm(0.975), 1.959963984540054, 1e-8);
});

test('invNorm 定义域是开区间 (0,1)', () => {
  assert.throws(() => invNorm(0), SpecError);
  assert.throws(() => invNorm(1), SpecError);
});

test('总体校验：median 必须大于 min，sigma 必须为正', () => {
  assert.throws(() => normalizePopulation({ ...base, durationMs: { dist: 'lognormal', min: 100, median: 100, sigma: 1 } }), /median 必须大于 min/);
  assert.throws(() => normalizePopulation({ ...base, durationMs: { dist: 'lognormal', min: 0, median: 120, sigma: 0 } }), /必须 > 0/);
  assert.throws(() => normalizePopulation({ ...base, durationMs: { dist: 'weibull', min: 0, median: 120, sigma: 1 } }), /只支持 lognormal/);
});

test('总体校验：未知字段报错（防止 duration 写成 durationMs 的手误被忽略）', () => {
  assert.throws(() => normalizePopulation({ ...base, duration: base.durationMs }), /未知字段 "duration"/);
});

test('status 权重被归一化，错误率 0 时只剩一个状态', () => {
  const m = normalizePopulation(base);
  assert.equal(m.statuses.length, 2);
  near(m.statuses.reduce((a, s) => a + s.w, 0), 1, 1e-15);
  const ok = normalizePopulation({ ...base, status: { errorRate: 0 } });
  assert.equal(ok.statuses.length, 1);
  assert.equal(ok.statuses[0].value, 200);
});

test('status 可以用显式的 statuses 列表', () => {
  const m = normalizePopulation({ ...base, status: { statuses: [{ value: 500, weight: 1 }, { value: 200, weight: 3 }] } });
  assert.equal(m.statuses.length, 2);
  near(m.statuses[0].w, 0.25, 1e-15);
});

test('attrs 权重归一化，长度不匹配报错', () => {
  const m = normalizePopulation(base);
  near(m.attrs.tenant.weights.reduce((a, b) => a + b, 0), 1, 1e-15);
  assert.throws(() => normalizePopulation({
    ...base, attrs: { t: { values: ['a', 'b'], weights: [1] } },
  }), /weights 长度必须与 values 一致/);
  assert.throws(() => normalizePopulation({
    ...base, attrs: { t: { values: [1, 2] } },
  }), /values 必须是字符串数组/);
});

test('durationCdf 与 durationQuantile 往返一致', () => {
  const m = normalizePopulation(base);
  for (const q of [0.01, 0.25, 0.5, 0.75, 0.95, 0.99, 0.999]) {
    near(durationCdf(m, durationQuantile(m, q)), q, 1e-7);
  }
});

test('durationQuantile 对 median 与 min 的边界行为', () => {
  const m = normalizePopulation({ ...base, durationMs: { dist: 'lognormal', min: 50, median: 170, sigma: 1 } });
  near(durationQuantile(m, 0.5), 170, 1e-9);
  assert.ok(durationQuantile(m, 0.01) > 50, '分位数不能低于 min');
  assert.equal(durationCdf(m, 50), 0);
  assert.equal(durationCdf(m, 10), 0);
});

test('meanDuration 与「按段求和」两条路径一致', () => {
  // segmentMean 走的是截断对数正态的闭式（带 σ² 平移），meanDuration 走 σ²/2 —— 两条式子。
  const m = normalizePopulation(base);
  const edges = [0, 50, 200, 1000, Infinity];
  let sum = 0;
  for (let i = 0; i + 1 < edges.length; i += 1) sum += segmentMean(m, edges[i], edges[i + 1]);
  near(sum, meanDuration(m), 1e-6 * meanDuration(m));
});

test('segmentProb 在任意分割上求和为 1', () => {
  const m = normalizePopulation(base);
  for (const edges of [[0, Infinity], [0, 100, Infinity], [0, 10, 100, 500, 2000, Infinity]]) {
    let s = 0;
    for (let i = 0; i + 1 < edges.length; i += 1) s += segmentProb(m, edges[i], edges[i + 1]);
    near(s, 1, 1e-12);
  }
});

test('segmentMean 落在段的区间内（不能出现负数或越界）', () => {
  const m = normalizePopulation(base);
  for (const [lo, hi] of [[0, 100], [100, 500], [500, 2000]]) {
    const v = segmentMean(m, lo, hi) / segmentProb(m, lo, hi);
    assert.ok(v >= lo && v <= hi, `段 [${lo},${hi}] 的条件均值 ${v} 越界`);
  }
});

test('fitPopulation 反推的模型能还原输入的 p50 / p95', () => {
  // 这是 fit 子命令唯一的正确性判据：喂进去两个数，模型算回来必须是这两个数。
  for (const [p50, p95] of [[120, 900], [50, 200], [300, 5000]]) {
    const spec = fitPopulation({ p50, p95, errorRate: 0.01 });
    const m = normalizePopulation(spec);
    near(durationQuantile(m, 0.5), p50, 1e-6 * p50);
    near(durationQuantile(m, 0.95), p95, 1e-4 * p95);
  }
});

test('fitPopulation 支持 min 偏移（延迟下界不为 0）', () => {
  const m = normalizePopulation(fitPopulation({ p50: 120, p95: 900, min: 40 }));
  near(durationQuantile(m, 0.5), 120, 1e-6 * 120);
  near(durationQuantile(m, 0.95), 900, 1e-4 * 900);
});

test('fitPopulation 拒绝非递增的分位点', () => {
  assert.throws(() => fitPopulation({ p50: 900, p95: 120 }), /需要 min < p50 < p95/);
  assert.throws(() => fitPopulation({ p50: 120, p95: 120 }), /需要 min < p50 < p95/);
  assert.throws(() => fitPopulation({ p50: 100, p95: 900, min: 100 }), /需要 min < p50 < p95/);
});

test('attrCombos 是笛卡尔积，权重相乘且和为 1', () => {
  const m = normalizePopulation({
    ...base,
    attrs: { a: { values: ['x', 'y'] }, b: { values: ['p', 'q', 'r'] } },
  });
  const combos = attrCombos(m);
  assert.equal(combos.length, 6);
  near(combos.reduce((acc, c) => acc + c.w, 0), 1, 1e-12);
  assert.deepEqual(combos[0].attrs, { a: 'x', b: 'p' });
});

test('attrCombos 超过上限直接报错，不静默截断', () => {
  // 截断会让 strata 表少几行而没人发现 —— 少的那几行正是权重最小的，最容易被忽略。
  const many = { values: Array.from({ length: 30 }, (_, i) => `v${i}`) };
  assert.throws(() => attrCombos(normalizePopulation({ ...base, attrs: { a: many, b: many } })), /超过上限/);
});

test('describePopulation 的字符串里每个数都能被独立复算', () => {
  const m = normalizePopulation(base);
  const s = describePopulation(m);
  assert.match(s, /traces=100000/);
  assert.match(s, /p50=120ms/);
  assert.match(s, /错误率=1\.200%/);
  assert.match(s, /attrs=\[tenant\]/);
  // p95 是算出来的，不是抄的
  assert.match(s, new RegExp(`p95=${durationQuantile(m, 0.95).toFixed(1)}ms`));
});
