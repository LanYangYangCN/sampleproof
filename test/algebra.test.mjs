import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { normalizePipeline, normalizeMetrics } from '../src/spec.mjs';
import { normalizePopulation, durationQuantile } from '../src/population.mjs';
import { compileSampler } from '../src/prob.mjs';
import { buildGrid } from '../src/quadrature.mjs';
import { analyzeMetric, mobiusInverse } from '../src/algebra.mjs';

const FIX = fileURLToPath(new URL('../examples/fixtures/', import.meta.url));
const readJson = (n) => JSON.parse(readFileSync(`${FIX}${n}`, 'utf8'));

const population = normalizePopulation(readJson('population.json'));

function analyze(pipelineFile, metricsFile = 'metrics.json') {
  const pipeline = normalizePipeline(readJson(pipelineFile));
  const metrics = normalizeMetrics(readJson(metricsFile));
  const sampler = compileSampler(pipeline);
  const grid = buildGrid(pipeline, population, metrics, sampler);
  return new Map(metrics.map((m) => [m.name, analyzeMetric(m, grid, sampler)]));
}

const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} 与 ${b} 相差超过 ${tol}`);

test('Möbius 反演是观测比率的真逆（多组参数往返）', () => {
  for (const p of [0.012, 0.1, 0.25, 0.5, 0.9]) {
    for (const [kNum, kRest] of [[1, 0.1], [1, 0.5], [0.8, 0.2]]) {
      const r = (p * kNum) / (p * kNum + (1 - p) * kRest);
      near(mobiusInverse(r, kNum, kRest), p, 1e-12);
    }
  }
});

test('二段结构上「除以固定倍数」必然失效 —— 这就是必须有反演的理由', () => {
  // 观测比率 0.1083 看起来像「1.2% 的 9 倍」，但真值是 1.2%，不是 0.1083/0.1。
  const p = 0.012;
  const kNum = 1;
  const kRest = 0.1;
  const r = (p * kNum) / (p * kNum + (1 - p) * kRest);
  near(r, 0.10830, 1e-4);
  const scalar = r / 0.1;
  near(scalar, 1.0830, 1e-3);
  // 标量修正给出 108%，真值是 1.2% —— 差 90 倍
  assert.ok(Math.abs(scalar - p) > 1, `标量修正居然算对了（${scalar} vs ${p}），反演就不必要了`);
  near(mobiusInverse(r, kNum, kRest), p, 1e-12);
});

test('Möbius 反演在边界上返回 null，不返回一个假数', () => {
  assert.equal(mobiusInverse(0.5, 0, 0.1), null); // 分子侧不可能被保留
  assert.equal(mobiusInverse(1, 0.5, 0.5), 1); // 比率恒为 1 时真值也是 1
  // 反解出负数或 >1 的情况必须弃权
  assert.equal(mobiusInverse(-0.1, 1, 0.1), null);
});

test('均匀采样：计数真值等于总体条数，偏差因子恰好 1', () => {
  const a = analyze('pipeline-uniform.json');
  const m = a.get('request_count');
  near(m.truth, 200000, 1e-6);
  near(m.factor, 1, 1e-12);
  assert.equal(m.correction, 'none-needed');
  assert.equal(m.direction, 'flat');
});

test('均匀采样：均值与分位数的偏差因子也是 1（π 恒定 ⇒ 无偏）', () => {
  const a = analyze('pipeline-uniform.json');
  near(a.get('avg_latency_ms').factor, 1, 1e-12);
  near(a.get('p95_latency_ms').factor, 1, 1e-12);
});

test('tail 采样：计数的极限严格大于真值（保留慢/错 ⇒ 每条被保留的轨迹代表更多条）', () => {
  const a = analyze('pipeline-tail.json');
  const m = a.get('request_count');
  near(m.truth, 200000, 1e-6);
  assert.ok(m.limit > m.truth, `极限 ${m.limit} 应大于真值 ${m.truth}`);
  assert.ok(m.factor > 1.1 && m.factor < 1.5, `偏差因子 ${m.factor} 不在预期区间`);
  assert.equal(m.correction, 'horvitz-thompson');
  assert.equal(m.direction, 'up');
});

test('均值在取值相关采样下偏高（慢请求被优先保留）', () => {
  const a = analyze('pipeline-tail.json');
  const m = a.get('avg_latency_ms');
  assert.ok(m.factor > 1.2, `均值偏差因子 ${m.factor} 应明显大于 1`);
  assert.equal(m.correction, 'horvitz-thompson');
});

test('分位数：真值等于总体 p95，极限更高，且方向由单调性可证', () => {
  const a = analyze('pipeline-tail.json');
  const m = a.get('p95_latency_ms');
  near(m.truth, durationQuantile(population, 0.95), 1e-4 * durationQuantile(population, 0.95));
  assert.ok(m.limit > m.truth);
  assert.equal(m.proof, 'monotone-pi:up');
  assert.equal(m.contradiction, false);
});

test('比率：π 恒定 ⇒ 因子被强制为 1（错误率对常数采样率免疫）', () => {
  const a = analyze('pipeline-uniform.json');
  const m = a.get('error_rate');
  near(m.truth, 0.012, 1e-9);
  assert.equal(m.factor, 1);
  assert.equal(m.limit, m.truth);
  assert.equal(m.correction, 'none-needed');
});

test('比率：二段结构给出 Möbius 修正与具体公式', () => {
  const a = analyze('pipeline-errors-only.json');
  const m = a.get('error_rate');
  near(m.truth, 0.012, 1e-9);
  assert.ok(m.factor > 5, `偏差因子 ${m.factor} 应远大于 1`);
  assert.equal(m.correction, 'mobius');
  assert.deepEqual(m.mobius, { kNum: 1, kRest: 0.1 });
  assert.match(m.correctionDetail, /^p = r·0\.1 \/ \(1 \+ r·\(0\.1 − 1\)\)$/);
  // 用观测极限代进公式必须回到真值 —— 这是「公式真的是反函数」的端到端验证
  near(mobiusInverse(m.limit, m.mobius.kNum, m.mobius.kRest), m.truth, 1e-12);
});

test('比率：选择集内 π 不是二段常数 ⇒ 没有标量修正，且明说', () => {
  const a = analyze('pipeline-tail.json');
  const m = a.get('error_rate');
  assert.equal(m.correction, 'none');
  assert.equal(m.mobius, null);
  assert.ok(m.notes.some((n) => n.includes('没有标量修正')));
});

test('去重计数：不给真值也不给因子（不可辨识就明说）', () => {
  const a = analyze('pipeline-uniform.json');
  const m = a.get('tenant_cardinality');
  assert.equal(m.kind, 'distinct');
  assert.equal(m.truth, null);
  assert.equal(m.limit, null);
  assert.equal(m.factor, null);
  assert.ok(m.notes.some((n) => n.includes('单侧界')));
});

test('错误计数的真值等于「总体条数 × 错误率」，且与选择集质量一致', () => {
  const a = analyze('pipeline-otel.json');
  const m = a.get('error_count');
  near(m.truth, 2400, 1e-6);
  assert.ok(m.factor > 5);
});

test('代数层的 truth 与 correction 在所有场景下都是自洽的枚举值', () => {
  const allowed = new Set(['none-needed', 'horvitz-thompson', 'mobius', 'none']);
  for (const f of ['pipeline-uniform.json', 'pipeline-tail.json', 'pipeline-errors-only.json', 'pipeline-otel.json']) {
    for (const [name, m] of analyze(f)) {
      assert.ok(allowed.has(m.correction), `${f} / ${name} 的 correction 是 ${m.correction}`);
      if (m.kind === 'distinct') continue;
      assert.ok(Number.isFinite(m.truth), `${f} / ${name} 缺少真值`);
      assert.ok(Number.isFinite(m.factor), `${f} / ${name} 缺少偏差因子`);
    }
  }
});

test('分位数的 note 里两个数都能被独立复算', () => {
  const a = analyze('pipeline-tail.json');
  const m = a.get('p95_latency_ms');
  const [note0, note1] = m.notes;
  assert.equal(note0, `真值 ${m.truth.toFixed(2)}ms，观测极限 ${m.limit.toFixed(2)}ms（durationMs）`);
  assert.match(note1, /^p99 真值 \d+\.\d\dms（总体模型）$/);
  near(Number(note1.match(/([\d.]+)ms/)[1]), durationQuantile(population, 0.99), 0.01);
});
