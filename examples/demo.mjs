// 演示：五种采样管线跑一遍，把「同一个看板、不同的采样方式」的判定并排放在一起。
// 用法：node examples/demo.mjs

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.mjs';
import { normalizePipeline, normalizeMetrics } from '../src/spec.mjs';
import { normalizePopulation } from '../src/population.mjs';
import { compileSampler } from '../src/prob.mjs';
import { buildGrid } from '../src/quadrature.mjs';
import { analyzeMetric } from '../src/algebra.mjs';
import { simulateAll } from '../src/simulate.mjs';
import { judge, summarize, emptySummary } from '../src/verdict.mjs';
import { table, formatValue, formatFactor } from '../src/report.mjs';

const FIX = fileURLToPath(new URL('./fixtures/', import.meta.url));
const readJson = (n) => JSON.parse(readFileSync(`${FIX}${n}`, 'utf8'));

const population = normalizePopulation(readJson('population.json'));

const SCENARIOS = [
  ['head 10%', 'pipeline-uniform.json', 'metrics.json', '均匀采样，看板除以 10 就对'],
  ['head 50% → tail 保错误与慢', 'pipeline-tail.json', 'metrics.json', '常见反模式：看板乘 0.05'],
  ['tail 只保错误', 'pipeline-errors-only.json', 'metrics.json', '二段结构，比率可用 Möbius 反演'],
  ['tail 只保错误 + 声明 HT', 'pipeline-errors-only.json', 'metrics-ht.json', '同一管线，改用逐条加权'],
  ['head 50% → span 20%', 'pipeline-span.json', 'metrics.json', 'span 级采样破坏轨迹完整性'],
];

function runOne(pipelineFile, metricsFile) {
  const pipeline = normalizePipeline(readJson(pipelineFile));
  const metrics = normalizeMetrics(readJson(metricsFile));
  const sampler = compileSampler(pipeline);
  const grid = buildGrid(pipeline, population, metrics, sampler);
  if (pipeline.traceIncomplete) {
    const results = metrics.map((m) => ({
      name: m.name, verdict: 'unknown', rules: ['SP008'],
    }));
    return { results, summary: summarize(results), ePi: grid.ePi };
  }
  const sim = simulateAll(metrics, { population, sampler }, { samples: 48000 });
  const results = metrics.map((m, i) => judge(m, analyzeMetric(m, grid, sampler), sim[i], {}));
  return { results, summary: summarize(results), ePi: grid.ePi };
}

const out = [];
out.push('sampleproof 演示 — 同一条看板，五种采样方式');
out.push('');
out.push(`总体：${population.traces} 条轨迹 · p50=${population.duration.median}ms · σ=${population.duration.sigma}`
  + ` · 错误率 ${(population.statuses.filter((s) => s.value >= 500).reduce((a, s) => a + s.w, 0) * 100).toFixed(1)}%`);
out.push('');

const rows = [];
const label = [];
for (const [name, pf, mf, why] of SCENARIOS) {
  const { results, summary, ePi } = runOne(pf, mf);
  rows.push([
    name,
    ePi.toFixed(4),
    String(summary.counts.exact),
    String(summary.counts.consistent),
    String(summary.counts.biased),
    String(summary.counts.unknown),
  ]);
  label.push(`  ${name}  ——  ${why}`);
}
out.push(table(
  ['采样方式', '平均 π', 'exact', 'consistent', 'biased', 'unknown'],
  rows,
  ['left', 'right', 'right', 'right', 'right', 'right'],
));
out.push('');
out.push('五种方式的说明：');
out.push(...label);
out.push('');
out.push('结论：判定完全由「π 是否与指标取值相关」决定，与采样率高低无关。');
out.push('      均匀采样哪怕只留 1%，计数仍然无偏；tail 采样哪怕留 50%，错误率也能偏 9 倍。');
out.push('');

// 逐指标的偏差明细：只演示最有代表性的两个场景
for (const [name, pf, mf] of [SCENARIOS[0], SCENARIOS[1]]) {
  const { results } = runOne(pf, mf);
  out.push(`指标明细 · ${name}`);
  const r2 = results.map((r) => [
    r.name,
    r.verdict.toUpperCase(),
    r.rules.join(','),
    formatValue(r.kind, r.truth),
    formatValue(r.kind, r.shown),
    formatFactor(r.shownFactor),
    r.shownSe === null || r.shownSe === undefined ? '—' : `±${(r.shownSe * 100).toFixed(1)}%`,
  ]);
  out.push(table(['指标', '判定', '规则', '真实值', '看板值', '偏差', '噪声'], r2,
    ['left', 'left', 'left', 'right', 'right', 'right', 'right']));
  out.push('');
}

out.push('想看单条管线的完整报告：');
out.push('  node bin/sampleproof.mjs check examples/fixtures/pipeline-tail.json examples/fixtures/metrics.json \\');
out.push('    --population examples/fixtures/population.json');
out.push('退出码：0 全部可用 · 1 有指标有偏 · 2 用法错误 · 3 证据不足');

process.stdout.write(`${out.join('\n')}\n`);
