import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { normalizePipeline, normalizeMetrics } from '../src/spec.mjs';
import { normalizePopulation } from '../src/population.mjs';
import { compileSampler } from '../src/prob.mjs';
import { simulateAll, p95Of, weightedQuantile } from '../src/simulate.mjs';
import { makeRng, pickWeighted } from '../src/prng.mjs';
import { durationQuantile } from '../src/population.mjs';

const FIX = fileURLToPath(new URL('../examples/fixtures/', import.meta.url));
const readJson = (n) => JSON.parse(readFileSync(`${FIX}${n}`, 'utf8'));

const population = normalizePopulation(readJson('population.json'));

function sim(pipelineFile, metricsFile = 'metrics.json', opts = {}) {
  const pipeline = normalizePipeline(readJson(pipelineFile));
  const metrics = normalizeMetrics(readJson(metricsFile));
  const sampler = compileSampler(pipeline);
  return simulateAll(metrics, { population, sampler }, { samples: 4800, ...opts });
}

const byName = (rows) => new Map(rows.map((r) => [r.name, r]));

test('同 seed 输出逐字节一致（否则「两层不一致」判据会被随机性污染）', () => {
  const a = sim('pipeline-tail.json');
  const b = sim('pipeline-tail.json');
  assert.deepEqual(a, b);
});

test('换 seed 会改变观测值（说明随机数真的在用）', () => {
  const a = byName(sim('pipeline-uniform.json', 'metrics.json', { seed: 1 }));
  const b = byName(sim('pipeline-uniform.json', 'metrics.json', { seed: 2 }));
  assert.notEqual(a.get('request_count').naive, b.get('request_count').naive);
});

test('samples 必须能被 batches 整除', () => {
  assert.throws(() => sim('pipeline-uniform.json', 'metrics.json', { samples: 100, batches: 24 }), /必须能被 batches 整除/);
});

test('π 恒定时 naive 与 HT 都无偏（偏差不超过自身报出的 4 倍标准误）', () => {
  // 判据不能写「因子必须落在 1±0.1」：48000 样本下 p95 的 SE 本来就有 3%，
  // 而 4800 样本下能到 10% —— 那是噪声，不是偏差。判据必须是「偏差能被噪声解释」。
  const m = byName(sim('pipeline-uniform.json', 'metrics.json', { samples: 24000 }));
  for (const name of ['request_count', 'avg_latency_ms', 'p95_latency_ms']) {
    const r = m.get(name);
    const tol = Math.max(0.1, 4 * (r.naiveSe ?? 0));
    assert.ok(Math.abs(r.biasFactor - 1) <= tol, `${name} 的 naive 因子 ${r.biasFactor} 超出噪声解释范围 ±${tol.toFixed(3)}`);
    assert.ok(Math.abs(r.htFactor - 1) <= tol, `${name} 的 HT 因子 ${r.htFactor} 超出噪声解释范围 ±${tol.toFixed(3)}`);
  }
});

test('π 恒定时 HT 与 naive 收敛到同一个数（同一条性质的另一个侧面）', () => {
  const r = byName(sim('pipeline-uniform.json')).get('request_count');
  assert.ok(Math.abs(r.ht / r.naive - 1) < 0.03, `HT ${r.ht} 与 naive ${r.naive} 差距过大`);
});

test('tail 采样下 naive 明显偏高，HT 把它拉回来', () => {
  const r = byName(sim('pipeline-tail.json')).get('request_count');
  assert.ok(r.biasFactor > 1.1, `naive 因子 ${r.biasFactor} 应当明显大于 1`);
  assert.ok(Math.abs(r.htFactor - 1) < Math.abs(r.biasFactor - 1),
    `HT 因子 ${r.htFactor} 没有比 naive 因子 ${r.biasFactor} 更接近 1`);
  assert.ok(Math.abs(r.htFactor - 1) < 0.1, `HT 因子 ${r.htFactor} 仍偏离 1 超过 10%`);
});

test('tail 采样下错误计数的 naive 偏差是数量级的（9 倍以上）', () => {
  const r = byName(sim('pipeline-tail.json')).get('error_count');
  assert.ok(r.biasFactor > 5, `错误计数 naive 因子只有 ${r.biasFactor}，与实测的 9× 不符`);
  assert.ok(Math.abs(r.htFactor - 1) < 0.35, `HT 因子 ${r.htFactor} 没能把错误计数拉回来`);
});

test('模拟层的经验真值逼近代数真值（两条独立路径算同一件事）', () => {
  const m = byName(sim('pipeline-uniform.json'));
  // 代数真值：request_count = 200000；error_count = 2400；error_rate = 1.2%
  assert.ok(Math.abs(m.get('request_count').truth / 200000 - 1) < 0.02);
  assert.ok(Math.abs(m.get('error_count').truth / 2400 - 1) < 0.25);
  assert.ok(Math.abs(m.get('error_rate').truth / 0.012 - 1) < 0.25);
  assert.ok(Math.abs(m.get('p95_latency_ms').truth / durationQuantile(population, 0.95) - 1) < 0.05);
});

test('分位数带近似 95% 区间，且区间包含点估计', () => {
  const r = byName(sim('pipeline-uniform.json')).get('p95_latency_ms');
  assert.ok(r.ci, '应当给出区间');
  assert.ok(r.ci.n >= 30);
  assert.ok(r.ci.lo <= r.ci.hi);
  assert.ok(r.ci.lo <= r.truth && r.truth <= r.ci.hi, `真值 ${r.truth} 不在区间 [${r.ci.lo}, ${r.ci.hi}] 内`);
});

test('非分位数指标不给区间（给了也是假的）', () => {
  const m = byName(sim('pipeline-uniform.json'));
  assert.equal(m.get('request_count').ci, null);
  assert.equal(m.get('avg_latency_ms').ci, null);
});

test('去重计数的因子与标准误一律为 null', () => {
  const r = byName(sim('pipeline-uniform.json')).get('tenant_cardinality');
  assert.equal(r.biasFactor, null);
  assert.equal(r.htFactor, null);
  assert.equal(r.naiveSe, null);
  assert.equal(r.htSe, null);
  assert.equal(r.truth, 3); // 三个租户全都至少出现一次
});

test('hits 是保留样本里落在分母选择集上的条数，且不超过 sampled', () => {
  for (const f of ['pipeline-uniform.json', 'pipeline-tail.json']) {
    for (const r of sim(f)) {
      assert.ok(r.hits <= r.sampled, `${f} / ${r.name}: hits ${r.hits} > sampled ${r.sampled}`);
      assert.ok(r.sampled <= r.samples);
    }
  }
});

test('poolDen 等于真值池的大小（分母无谓词时）', () => {
  const r = byName(sim('pipeline-uniform.json', 'metrics.json', { truthSamples: 20000 })).get('request_count');
  assert.equal(r.poolDen, 20000);
  assert.equal(r.truthSamples, 20000);
});

test('标准误是相对量级（不是绝对值），且样本越多越小', () => {
  const few = byName(sim('pipeline-uniform.json', 'metrics.json', { samples: 2400 })).get('request_count');
  const many = byName(sim('pipeline-uniform.json', 'metrics.json', { samples: 48000 })).get('request_count');
  assert.ok(few.naiveSe > many.naiveSe, `样本少的 SE ${few.naiveSe} 应大于样本多的 ${many.naiveSe}`);
  assert.ok(many.naiveSe < 0.05, `48000 样本下 SE ${many.naiveSe} 仍超过 5%`);
});

test('PRNG 是确定性的且落在 [0,1)', () => {
  const a = makeRng(42);
  const b = makeRng(42);
  for (let i = 0; i < 50; i += 1) {
    const v = a();
    assert.equal(v, b());
    assert.ok(v >= 0 && v < 1);
  }
});

test('pickWeighted 按权重挑，权重和非法时抛错（不静默返回 0）', () => {
  const rng = makeRng(7);
  assert.throws(() => pickWeighted(rng, [0, 0]), /权重/);
  assert.throws(() => pickWeighted(rng, []), /权重/);
  // 权重 [1,0] 必然挑到 0
  for (let i = 0; i < 20; i += 1) assert.equal(pickWeighted(rng, [1, 0]), 0);
});

test('加权分位数是中点定义：等权重时必须在相邻两点之间插值', () => {
  // 判据选得死一点，因为这里正是两种定义分道扬镳的地方：
  // 4 个等权点的累计中点位置是 0.125 / 0.375 / 0.625 / 0.875，
  // q=0.5 落在 2 与 3 的正中间 ⇒ 2.5；阶梯定义会给 2。
  const eq = [1, 2, 3, 4].map((v) => ({ v, w: 1 }));
  assert.equal(weightedQuantile(eq, 0.5), 2.5);
  assert.equal(weightedQuantile(eq, 0.75), 3.5);
  assert.equal(weightedQuantile(eq, 0.125), 1); // 恰在第一个中点，取下界
  assert.equal(weightedQuantile(eq, 0.875), 4); // 恰在最后一个中点，取上界
});

test('加权分位数尊重权重：重的一侧把分位数拉过去', () => {
  // 判据用「相对等权重的位置」而不是绝对值：绝对值依赖插值细节，位置是单调性事实。
  const even = weightedQuantile([{ v: 1, w: 1 }, { v: 100, w: 1 }], 0.5);
  const leftHeavy = weightedQuantile([{ v: 1, w: 9 }, { v: 100, w: 1 }], 0.5);
  const rightHeavy = weightedQuantile([{ v: 1, w: 1 }, { v: 100, w: 9 }], 0.5);
  assert.ok(leftHeavy < even, `左重 ${leftHeavy} 应小于等权 ${even}`);
  assert.ok(rightHeavy > even, `右重 ${rightHeavy} 应大于等权 ${even}`);
});

test('加权分位数在空输入与零权重上返回 null，不返回 0', () => {
  assert.equal(weightedQuantile([], 0.5), null);
  assert.equal(weightedQuantile([{ v: 5, w: 0 }], 0.5), null);
});

test('加权分位数不修改调用方传入的顺序（内部排序是就地做的）', () => {
  const pairs = [{ v: 3, w: 1 }, { v: 1, w: 1 }, { v: 2, w: 1 }];
  weightedQuantile(pairs, 0.5);
  assert.deepEqual(pairs.map((p) => p.v), [1, 2, 3]); // 就地排序，且是升序
});

test('p95Of 与 durationQuantile 给出同一个数（fit 自检用的就是它）', () => {
  const q = p95Of(population);
  assert.equal(q.toFixed(6), durationQuantile(population, 0.95).toFixed(6));
});
