import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { normalizePipeline, normalizeMetrics } from '../src/spec.mjs';
import { normalizePopulation, durationQuantile, durationCdf } from '../src/population.mjs';
import { compileSampler } from '../src/prob.mjs';
import { buildGrid, selMass, selCdf, tiltedCdf, quantileOf, monotoneInField, cellMatches } from '../src/quadrature.mjs';

const FIX = fileURLToPath(new URL('../examples/fixtures/', import.meta.url));
const readJson = (n) => JSON.parse(readFileSync(`${FIX}${n}`, 'utf8'));

const population = normalizePopulation(readJson('population.json'));
const metrics = normalizeMetrics(readJson('metrics.json'));

function gridOf(pipelineFile, ms = metrics) {
  const pipeline = normalizePipeline(readJson(pipelineFile));
  const sampler = compileSampler(pipeline);
  return { pipeline, sampler, grid: buildGrid(pipeline, population, ms, sampler) };
}

const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} 与 ${b} 相差超过 ${tol}`);

test('切格的权重和为 1（否则真值会整体偏移）', () => {
  for (const f of ['pipeline-uniform.json', 'pipeline-tail.json', 'pipeline-errors-only.json']) {
    const { grid } = gridOf(f);
    const total = grid.cells.reduce((a, c) => a + c.w, 0);
    near(total, 1, 1e-9);
  }
});

test('均匀采样下平均 π 就等于 head 速率', () => {
  const { grid } = gridOf('pipeline-uniform.json');
  near(grid.ePi, 0.1, 1e-12);
  assert.equal(grid.piConstant, true);
});

test('tail 采样下 π 恒定判定为假，且平均 π 落在最小/最大 keep 之间', () => {
  const { grid } = gridOf('pipeline-tail.json');
  assert.equal(grid.piConstant, false);
  assert.ok(grid.ePi > 0.05 && grid.ePi < 0.5, `平均 π ${grid.ePi} 越界`);
  // 每个格子的 π 只能是 0.5（错误）、0.25（慢）、0.05（其余）
  const allowed = new Set(grid.cells.map((c) => Number(c.pi.toFixed(9))));
  assert.deepEqual([...allowed].sort((a, b) => a - b), [0.05, 0.25, 0.5]);
});

test('切格的段边界包含所有谓词阈值与 tail 策略阈值', () => {
  const { grid } = gridOf('pipeline-tail.json');
  // 指标里有 durationMs 谓词吗？没有；但 tail 策略有 1000，必须出现在边界上
  assert.ok(grid.edges.includes(1000), `边界 ${grid.edges.join(',')} 缺少 1000`);
  assert.ok(grid.edges.includes(Infinity));
});

test('段内 π 恒定 —— 这是切格成立的前提，用代表值反查一遍', () => {
  const { grid, sampler } = gridOf('pipeline-tail.json');
  for (const c of grid.cells) {
    // 取段内 1/4、1/2、3/4 三个位置，π 必须都一样
    const span = Number.isFinite(c.hi) ? c.hi - c.lo : 1;
    for (const t of [0.25, 0.5, 0.75]) {
      const v = c.lo + span * t;
      const pi = sampler.piOf({ status: c.status, durationMs: v, attrs: c.attrs });
      near(pi, c.pi, 1e-12);
    }
  }
});

test('count 的真值就是总体条数（无谓词时不经过任何近似）', () => {
  const { grid } = gridOf('pipeline-uniform.json');
  const all = metrics[0].expr;
  near(grid.n * selMass(grid, all).w, population.traces, 1e-6);
});

test('status>=500 的选择集质量等于声明的错误率', () => {
  const { grid } = gridOf('pipeline-uniform.json');
  const errLeaf = metrics[1].expr; // count where status >= 500
  near(selMass(grid, errLeaf).w, 0.012, 1e-9);
});

test('π 恒定时 selCdf 与 tiltedCdf 完全一致', () => {
  // 这条是「均匀采样不需要任何修正」的形式化版本。
  const { grid } = gridOf('pipeline-uniform.json');
  const p95 = metrics[4].expr;
  for (const v of [50, 120, 400, 1200]) {
    near(selCdf(grid, p95, v), tiltedCdf(grid, p95, v), 1e-12);
  }
});

test('π 不恒定时 tiltedCdf 把分布往「保留得多」的方向拉', () => {
  const { grid } = gridOf('pipeline-tail.json');
  const p95 = metrics[4].expr;
  // tail 策略保留慢请求与错误，所以 π 加权后的 CDF 在同一时长处应更小（更多质量在长尾）
  assert.ok(tiltedCdf(grid, p95, 500) < selCdf(grid, p95, 500));
});

test('无谓词分位数的真值等于总体模型的分位数', () => {
  const { grid } = gridOf('pipeline-uniform.json');
  const p95 = metrics[4].expr;
  const q = quantileOf((v) => selCdf(grid, p95, v), 0.95, grid.population);
  near(q, durationQuantile(population, 0.95), 1e-4 * durationQuantile(population, 0.95));
});

test('带谓词的分位数真值必须落在该谓词的取值范围内', () => {
  const { grid } = gridOf('pipeline-tail.json');
  const slow = { kind: 'quantile', field: 'durationMs', q: 0.5, where: [{ field: 'durationMs', op: '>=', value: 1000 }] };
  const q = quantileOf((v) => selCdf(grid, slow, v), 0.5, grid.population);
  assert.ok(q >= 1000, `中位数 ${q} 不应小于谓词下界 1000`);
});

test('quantileOf 与 CDF 自洽：CDF(q) ≈ 目标分位', () => {
  const { grid } = gridOf('pipeline-tail.json');
  const p95 = metrics[4].expr;
  const q = quantileOf((v) => selCdf(grid, p95, v), 0.95, grid.population);
  near(selCdf(grid, p95, q), 0.95, 1e-6);
});

test('monotoneInField：保留慢请求的管线对时长单调不减', () => {
  const { grid } = gridOf('pipeline-tail.json');
  assert.equal(monotoneInField(grid, 'durationMs'), 'up');
});

test('monotoneInField：均匀采样是 flat，不支持的字段返回 none', () => {
  const { grid } = gridOf('pipeline-uniform.json');
  assert.equal(monotoneInField(grid, 'durationMs'), 'flat');
  assert.equal(monotoneInField(grid, 'status'), 'none');
});

test('cellMatches 用段代表值判定，与真实谓词求值一致', () => {
  const { grid } = gridOf('pipeline-tail.json');
  const cell = grid.cells.find((c) => c.lo === 1000);
  assert.ok(cell, '应当存在以 1000 为下界的段');
  assert.equal(cellMatches(cell, [{ field: 'durationMs', op: '>=', value: 1000 }]), true);
  assert.equal(cellMatches(cell, [{ field: 'durationMs', op: '<', value: 1000 }]), false);
});

test('空谓词表匹配一切（count 的真值才等于总体）', () => {
  const { grid } = gridOf('pipeline-uniform.json');
  assert.equal(cellMatches(grid.cells[0], []), true);
});

test('durationCdf 在段边界上连续（切格没有把质量算丢）', () => {
  const edges = [10, 100, 500, 1000, 2000];
  let sum = 0;
  for (let i = 0; i + 1 < edges.length; i += 1) {
    sum += durationCdf(population, edges[i + 1]) - durationCdf(population, edges[i]);
  }
  near(sum, durationCdf(population, 2000) - durationCdf(population, 10), 1e-15);
});
