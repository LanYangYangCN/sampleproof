// L7：公开 API。所有跨模块组合都在这里显式列出，便于 sync 双向核对导出数。

export { EXIT, SEVERITY, VERDICTS, SpecError, UsageError, worstVerdict } from './errors.mjs';
export { METRIC_KINDS, OPS, normalizeExpr, normalizePredicate, describeExpr, describePredicate, evalPredicate, matchesAll, thresholdsOf, leavesOf, isNumericField } from './expr.mjs';
export { STAGE_KINDS, CORRECTIONS, normalizePipeline, normalizeMetrics, defaultAssumedRate } from './spec.mjs';
export { compileSampler, piIsConstant, policyThresholds, attrKeysUsed, assertFinitePi } from './prob.mjs';
export {
  erfc, normCdf, invNorm, normalizePopulation, durationCdf, durationQuantile, meanDuration,
  segmentMean, segmentProb, attrCombos, fitPopulation, describePopulation,
} from './population.mjs';
export { buildGrid, cellMatches, selMass, selCdf, tiltedCdf, quantileOf, monotoneInField } from './quadrature.mjs';
export { analyzeMetric, mobiusInverse } from './algebra.mjs';
export { simulateAll, p95Of, weightedQuantile } from './simulate.mjs';
export { RULES, ruleOf, judge, summarize, emptySummary, crossCheck, checkTruth, describeCorrection } from './verdict.mjs';
export { renderCheck, renderExplain, renderRules, renderStrata, renderJson, table, pad, displayWidth, formatValue, formatFactor } from './report.mjs';
export { main, parseArgs, VERSION } from './cli.mjs';
export { makeRng, pickWeighted } from './prng.mjs';
