// L7：CLI。依赖 report + spec + population + prob + quadrature + algebra + simulate + verdict + errors。
//
// 退出码语义：0 全部可用 · 1 有指标不可信 · 2 用法/规格错误 · 3 证据不足（不可辨识或两层矛盾）。
// 描述型子命令（explain / strata / rules / fit / version）成功即 0，不继承 check 的推断码。

import { readFileSync } from 'node:fs';
import { EXIT, SpecError, UsageError, VERDICTS } from './errors.mjs';
import { normalizeMetrics, normalizePipeline } from './spec.mjs';
import { normalizePopulation, describePopulation, fitPopulation } from './population.mjs';
import { compileSampler, piIsConstant } from './prob.mjs';
import { buildGrid, monotoneInField } from './quadrature.mjs';
import { analyzeMetric } from './algebra.mjs';
import { simulateAll } from './simulate.mjs';
import { judge, summarize, emptySummary, RULES } from './verdict.mjs';
import { renderCheck, renderExplain, renderRules, renderStrata, renderJson, displayWidth } from './report.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const USAGE = `sampleproof ${VERSION} — 判定采样之后哪些指标还能代表真实值

用法：
  sampleproof check <spec.json>                 单文件（{ pipeline, population, metrics }）
  sampleproof check <pipeline.json> <metrics.json> --population <pop.json>
  sampleproof explain <pipeline.json> --population <pop.json>
  sampleproof strata <pipeline.json> --population <pop.json> [--limit N]
  sampleproof fit --p50 120 --p95 900 [--error-rate 0.012] [--traces N] [--min N]
  sampleproof rules
  sampleproof version

选项：
  --population <file>   总体模型（check 的单文件形式不需要）
  --json                输出 JSON（供 CI 消费）
  --samples N           模拟轨迹数，默认 48000，需能被 24 整除
  --seed N              模拟种子，默认 20261213（同种子输出逐字节一致）
  --fail-on any|biased|none   哪种判定算失败，默认 any

退出码：
  0 全部 exact/consistent   1 有指标有偏   2 用法或规格错误   3 证据不足（弃权）

文件可写 "-" 从 stdin 读。`;

function readJson(arg, label) {
  const text = arg === '-' ? readFileSync(0, 'utf8') : readFileSync(arg, 'utf8');
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new SpecError(`不是合法 JSON：${err.message}`, label);
  }
}

export function parseArgs(argv) {
  const opts = {};
  const pos = [];
  const takesValue = new Set(['population', 'samples', 'seed', 'fail-on', 'limit', 'p50', 'p95', 'error-rate', 'traces', 'min', 'name']);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    let key = a.slice(2);
    let value = null;
    const eq = key.indexOf('=');
    if (eq >= 0) { value = key.slice(eq + 1); key = key.slice(0, eq); }
    if (key === 'json') { opts.json = true; continue; }
    if (key === 'help') { opts.help = true; continue; }
    if (!takesValue.has(key)) throw new UsageError(`未知选项 --${key}（用 --help 看用法）`);
    if (value === null) {
      if (i + 1 >= argv.length) throw new UsageError(`--${key} 缺少值`);
      value = argv[i + 1];
      i += 1;
    }
    opts[key] = value;
  }
  return { opts, pos };
}

function intOpt(opts, key, dflt) {
  if (opts[key] === undefined) return dflt;
  const n = Number(opts[key]);
  if (!Number.isInteger(n)) throw new UsageError(`--${key} 必须是整数，收到 "${opts[key]}"`);
  return n;
}

function loadPipeline(raw, label) {
  return normalizePipeline(raw, label);
}

function loadPopulation(raw, label) {
  return normalizePopulation(raw, label);
}

function stagesLabel(pipeline) {
  return pipeline.stages.map((s) => {
    if (s.kind === 'head') return `head ${s.rate}`;
    if (s.kind === 'span') return `span ${s.rate}`;
    return `tail ${s.policies.length}+1`;
  }).join(' → ');
}

function buildContext(pipeline, population, metrics, opts) {
  const sampler = compileSampler(pipeline);
  const grid = buildGrid(pipeline, population, metrics, sampler);
  if (pipeline.traceIncomplete) {
    // span 级采样下「一条轨迹是否完整」取决于它的 span 数分布，v0.1 不建模该分布。
    // 与其拿「忽略 span 阶段」的模拟数字糊弄，不如把数字列全部留空 —— 那才是诚实的输出。
    const results = metrics.map((m) => ({
      name: m.name,
      kind: m.expr.kind,
      verdict: VERDICTS.UNKNOWN,
      rules: ['SP008'],
      correction: 'none',
      correctionLabel: '无法判定',
      declaredCorrection: m.correction,
      factor: null,
      direction: 'flat',
      proof: 'none',
      truth: null,
      naive: null,
      ht: null,
      shown: null,
      shownFactor: null,
      shownSe: null,
      biasFactor: null,
      htFactor: null,
      se: null,
      ci: null,
      hits: null,
      mobius: null,
      notes: ['轨迹完整性 = ∏(该轨迹每个 span 被保留)，依赖 span 数分布；v0.1 不建模该分布，故弃权'],
      crossCheck: { ok: true, reason: 'abstained' },
    }));
    return { sampler, grid, sim: { samples: 0, sampled: 0, seed: opts.seed, skipped: true }, results };
  }
  const sim = simulateAll(metrics, { population, sampler }, {
    samples: opts.samples,
    seed: opts.seed,
  });
  const results = metrics.map((m, i) => {
    const al = analyzeMetric(m, grid, sampler);
    return judge(m, al, sim[i], { traceIncomplete: pipeline.traceIncomplete });
  });
  return { sampler, grid, sim, results };
}

// 退出码优先看「确证的坏消息」：biased 是确定结论，unknown 只是没结论。
// 反过来（unknown 盖住 biased）会让「5 个指标已确证有偏」被报成「证据不足」，
// 用户看到 3 会以为工具没算出来，其实它算出来了。
function failOnCode(summary, mode) {
  if (mode === 'none') return EXIT.OK;
  if (summary.counts.biased > 0) return EXIT.BIASED;
  if (mode === 'any' && summary.counts.unknown > 0) return EXIT.UNKNOWN;
  return EXIT.OK;
}

// 结论行必须与退出码同源，否则屏幕上会出现「结论 证据不足 · 退出码 1」这种自相矛盾。
function headline(summary) {
  if (summary.counts.biased > 0) return '有偏';
  if (summary.counts.unknown > 0) return '证据不足';
  return '可用';
}

function cmdCheck(pos, opts) {
  let pipelineRaw;
  let populationRaw;
  let metricsRaw;
  if (pos.length === 1) {
    const bundle = readJson(pos[0], pos[0]);
    if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
      throw new SpecError('单文件形式必须是 { pipeline, population, metrics }', pos[0]);
    }
    pipelineRaw = bundle.pipeline;
    populationRaw = bundle.population;
    metricsRaw = bundle.metrics;
    if (opts.population) populationRaw = readJson(opts.population, '--population');
  } else if (pos.length === 2) {
    pipelineRaw = readJson(pos[0], pos[0]);
    metricsRaw = readJson(pos[1], pos[1]);
    if (!opts.population) throw new UsageError('两文件形式必须给 --population <file>（真值需要总体模型）');
    populationRaw = readJson(opts.population, '--population');
  } else {
    throw new UsageError('check 需要 1 或 2 个位置参数（用 --help 看用法）');
  }

  const pipeline = loadPipeline(pipelineRaw, 'pipeline');
  const population = loadPopulation(populationRaw, 'population');
  const metrics = normalizeMetrics(metricsRaw, 'metrics');
  const samples = intOpt(opts, 'samples', 48000);
  const seed = intOpt(opts, 'seed', 20261213);
  if (samples % 24 !== 0) throw new UsageError('--samples 必须能被 24 整除（分 24 批算标准误）');
  const failOn = opts['fail-on'] ?? 'any';
  if (!['any', 'biased', 'none'].includes(failOn)) throw new UsageError(`--fail-on 只能是 any|biased|none，收到 "${failOn}"`);

  if (metrics.length === 0) {
    const summary = emptySummary();
    if (opts.json) {
      process.stdout.write(`${renderJson({ version: VERSION, empty: true, summary, exitCode: EXIT.UNKNOWN })}\n`);
    } else {
      process.stdout.write(`sampleproof ${VERSION}\n\n没有任何指标 —— 空输入不是通过。\n规则 SP012 · 退出码 ${EXIT.UNKNOWN}\n`);
    }
    return EXIT.UNKNOWN;
  }

  const { sampler, grid, sim, results } = buildContext(pipeline, population, metrics, { samples, seed });
  const summary = summarize(results);
  const exitCode = failOnCode(summary, failOn);
  const report = {
    version: VERSION,
    pipeline: { name: pipeline.name, stages: stagesLabel(pipeline) },
    population: describePopulation(population),
    sampler: {
      assumedRate: sampler.assumedRate,
      ePi: grid.ePi,
      piConstant: grid.piConstant,
      traceIncomplete: pipeline.traceIncomplete,
    },
    sim: {
      samples: sim.samples ?? sim[0]?.samples ?? 0,
      sampled: sim.sampled ?? sim[0]?.sampled ?? 0,
      seed,
      skipped: sim.skipped === true,
    },
    results,
    summary,
    headline: headline(summary),
    exitCode,
    failOn,
  };
  if (opts.json) process.stdout.write(`${renderJson(report)}\n`);
  else process.stdout.write(`${renderCheck(report)}\n`);
  return exitCode;
}

function cmdExplain(pos, opts) {
  if (pos.length !== 1) throw new UsageError('explain 需要 1 个位置参数');
  if (!opts.population) throw new UsageError('explain 必须给 --population（平均 π 依赖总体，凭空算会给出假数字）');
  const pipeline = loadPipeline(readJson(pos[0], pos[0]), 'pipeline');
  const population = loadPopulation(readJson(opts.population, '--population'), 'population');
  const sampler = compileSampler(pipeline);
  const grid = buildGrid(pipeline, population, [{ name: 'edge', expr: { kind: 'count', where: [], field: null, q: null } }], sampler);
  const rows = [];
  let i = 1;
  for (const s of pipeline.stages) {
    if (s.kind === 'head') rows.push([String(i), 'head', String(s.rate), '按轨迹独立抽']);
    else if (s.kind === 'span') rows.push([String(i), 'span', String(s.rate), '按 span 独立抽（破坏轨迹完整性）']);
    else {
      for (let j = 0; j < s.policies.length; j += 1) {
        const p = s.policies[j];
        rows.push([String(i), 'tail', String(p.keep), `policies[${j}]：${p.when.map((x) => `${x.field}${x.op}${x.value}`).join(' & ')}`]);
      }
      rows.push([String(i), 'tail', String(s.defaultKeep), 'default（first-match 之后剩下的）']);
    }
    i += 1;
  }
  const mono = [];
  for (const field of ['durationMs']) {
    const m = monotoneInField(grid, field);
    mono.push(`${field}: ${m === 'flat' ? '恒定' : m === 'none' ? '非单调' : `单调${m === 'up' ? '不减' : '不增'}`}`);
  }
  const info = {
    version: VERSION,
    name: pipeline.name,
    stages: stagesLabel(pipeline),
    rows,
    assumedRate: sampler.assumedRate,
    ePi: grid.ePi,
    piConstant: piIsConstant(pipeline) && grid.piConstant,
    traceIncomplete: pipeline.traceIncomplete,
    monotone: mono,
  };
  if (opts.json) process.stdout.write(`${renderJson(info)}\n`);
  else process.stdout.write(`${renderExplain(info)}\n`);
  return EXIT.OK;
}

function cmdStrata(pos, opts) {
  if (pos.length !== 1) throw new UsageError('strata 需要 1 个位置参数');
  if (!opts.population) throw new UsageError('strata 必须给 --population');
  const pipeline = loadPipeline(readJson(pos[0], pos[0]), 'pipeline');
  const population = loadPopulation(readJson(opts.population, '--population'), 'population');
  const sampler = compileSampler(pipeline);
  const grid = buildGrid(pipeline, population, [{ name: 'edge', expr: { kind: 'count', where: [], field: null, q: null } }], sampler);
  const limit = intOpt(opts, 'limit', 40);
  const rows = grid.cells
    .slice()
    .sort((a, b) => b.w - a.w)
    .slice(0, limit)
    .map((c) => ({
      w: c.w,
      pi: c.pi,
      status: c.status,
      seg: `${c.lo}~${Number.isFinite(c.hi) ? c.hi : '∞'}`,
      attrs: Object.keys(c.attrs).length === 0 ? '—' : Object.entries(c.attrs).map(([k, v]) => `${k}=${v}`).join(','),
    }));
  if (opts.json) process.stdout.write(`${renderJson({ version: VERSION, ePi: grid.ePi, assumedRate: sampler.assumedRate, rows })}\n`);
  else process.stdout.write(`${renderStrata(rows, { version: VERSION, ePi: grid.ePi, assumedRate: sampler.assumedRate })}\n`);
  return EXIT.OK;
}

function cmdFit(opts) {
  if (opts.p50 === undefined || opts.p95 === undefined) throw new UsageError('fit 需要 --p50 与 --p95（这两个数每个看板都有）');
  const p50 = Number(opts.p50);
  const p95 = Number(opts.p95);
  const errorRate = opts['error-rate'] === undefined ? 0 : Number(opts['error-rate']);
  const traces = intOpt(opts, 'traces', 200000);
  const min = opts.min === undefined ? 0 : Number(opts.min);
  for (const [k, v] of [['p50', p50], ['p95', p95], ['error-rate', errorRate], ['min', min]]) {
    if (!Number.isFinite(v)) throw new UsageError(`--${k} 必须是数字`);
  }
  const spec = fitPopulation({ p50, p95, errorRate, traces, min });
  process.stdout.write(`${renderJson(spec)}\n`);
  return EXIT.OK;
}

export function main(argv) {
  try {
    if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
      process.stdout.write(`${USAGE}\n`);
      return EXIT.OK;
    }
    const cmd = argv[0];
    const { opts, pos } = parseArgs(argv.slice(1));
    if (opts.help) { process.stdout.write(`${USAGE}\n`); return EXIT.OK; }
    switch (cmd) {
      case 'check': return cmdCheck(pos, opts);
      case 'explain': return cmdExplain(pos, opts);
      case 'strata': return cmdStrata(pos, opts);
      case 'fit': return cmdFit(opts);
      case 'rules':
        process.stdout.write(`${renderRules()}\n`);
        return EXIT.OK;
      case 'version':
        process.stdout.write(`${VERSION}\n`);
        return EXIT.OK;
      default:
        throw new UsageError(`未知子命令 "${cmd}"（用 --help 看用法）`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`用法错误：${err.message}\n`);
      return EXIT.USAGE;
    }
    if (err instanceof SpecError) {
      process.stderr.write(`规格错误：${err.message}\n`);
      return EXIT.USAGE;
    }
    process.stderr.write(`内部错误：${err.message}\n`);
    return EXIT.USAGE;
  }
}

export { VERSION, RULES, displayWidth };
