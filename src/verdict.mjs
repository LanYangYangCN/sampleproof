// L5：判定层。纯函数：只吃代数层与模拟层的结果，不 import 它们。
// 依赖 errors + expr。
//
// 这样切是为了让「两层证据矛盾」这条规则可被直接测到 —— 否则要构造一个
// 能让两层真矛盾的真实输入，那几乎不可能，规则就会变成永不触发的装饰。

import { SEVERITY, VERDICTS, worstVerdict } from './errors.mjs';

export const RULES = Object.freeze([
  { code: 'SP001', level: 'info', title: '均匀采样：全局速率修正有效', hint: 'π 在总体上恒定，计数/求和乘 1/π 无偏' },
  { code: 'SP002', level: 'warn', title: '假定速率与平均采样概率不一致', hint: '看板乘的那个数不是总体的平均保留率' },
  { code: 'SP003', level: 'error', title: '计数/求和在取值相关采样下有偏', hint: '必须逐条 HT 加权，不能除一个全局速率' },
  { code: 'SP004', level: 'error', title: '均值在取值相关采样下有偏', hint: '样本均值收敛到 π 加权均值，不是总体均值' },
  { code: 'SP005', level: 'error', title: '分位数在取值相关采样下有偏', hint: '方向由 π 的单调性决定，幅度给出极限值' },
  { code: 'SP006', level: 'error', title: '比率有偏，标量修正无效', hint: '二段结构可用 Möbius 反演；否则只能逐条加权' },
  { code: 'SP007', level: 'warn', title: '去重计数不可辨识', hint: '抽样只会漏掉稀有值，只有单侧界' },
  { code: 'SP008', level: 'error', title: 'span 级采样破坏轨迹完整性', hint: '轨迹级指标要求整条轨迹的 span 齐全' },
  { code: 'SP009', level: 'info', title: '比率对常数采样率免疫', hint: '这正是「错误率看起来总是对的」的原因' },
  { code: 'SP010', level: 'info', title: '分位数一致但有有限样本误差', hint: '给出次序统计量的近似置信区间' },
  { code: 'SP011', level: 'error', title: '两层证据矛盾，弃权', hint: '代数极限与模拟观测不一致，不给结论' },
  { code: 'SP012', level: 'warn', title: '空输入不是通过', hint: '没有指标或总体为空时退出码 3' },
  { code: 'SP013', level: 'info', title: '逐条 HT 加权后无偏', hint: '这是正确修法：按每条命中的策略权重加权' },
]);

const BY_CODE = new Map(RULES.map((r) => [r.code, r]));

export function ruleOf(code) {
  const r = BY_CODE.get(code);
  if (!r) throw new Error(`未登记的规则码 ${code}`);
  return r;
}

function levelOf(code) {
  return SEVERITY[ruleOf(code).level];
}

const SCALE_DEPENDENT = new Set(['count', 'sum']);

export function describeCorrection(al) {
  switch (al.correction) {
    case 'none-needed': return '无需修正';
    case 'horvitz-thompson': return '逐条 HT 加权';
    case 'mobius': return '比率反演（Möbius）';
    case 'none': return '无标量修正';
    default: return al.correction;
  }
}

/**
 * 结构判定（不看模拟层）。返回 verdict 与规则码。
 * 判定口径写在 README 的规则表里，两边由 sync 对账。
 */
function structuralVerdict(metric, al, ctx) {
  const codes = [];
  if (ctx.traceIncomplete) return { verdict: VERDICTS.UNKNOWN, codes: ['SP008'] };

  const kind = al.kind;
  if (kind === 'distinct') return { verdict: VERDICTS.UNKNOWN, codes: ['SP007'] };
  if (al.contradiction) return { verdict: VERDICTS.UNKNOWN, codes: ['SP011'] };

  // 假定速率只在「按倍数缩放」的估计量上起作用：count / sum 且声明用全局速率。
  // 均值、分位数、比率根本不乘这个数，对它们报 SP002 是无中生有的告警。
  const rateMismatch = al.ePi > 0 && Math.abs(al.assumedRate - al.ePi) / al.ePi > 0.05
    && SCALE_DEPENDENT.has(kind) && metric.correction === 'global-rate';
  if (rateMismatch) codes.push('SP002');

  if (al.piConstant) {
    if (SCALE_DEPENDENT.has(kind) && rateMismatch) return { verdict: VERDICTS.BIASED, codes: [...codes, 'SP002'] };
    if (kind === 'quantile') return { verdict: VERDICTS.CONSISTENT, codes: [...codes, 'SP010'] };
    if (kind === 'ratio') return { verdict: VERDICTS.EXACT, codes: [...codes, 'SP009'] };
    return { verdict: VERDICTS.EXACT, codes: [...codes, 'SP001'] };
  }

  if (metric.correction === 'horvitz-thompson') {
    const v = kind === 'count' || kind === 'sum' ? VERDICTS.EXACT : VERDICTS.CONSISTENT;
    return { verdict: v, codes: [...codes, 'SP013'] };
  }

  if (kind === 'count' || kind === 'sum') return { verdict: VERDICTS.BIASED, codes: [...codes, 'SP003'] };
  if (kind === 'avg') return { verdict: VERDICTS.BIASED, codes: [...codes, 'SP004'] };
  if (kind === 'quantile') return { verdict: VERDICTS.BIASED, codes: [...codes, 'SP005'] };
  if (kind === 'ratio') return { verdict: VERDICTS.BIASED, codes: [...codes, 'SP006'] };
  return { verdict: VERDICTS.UNKNOWN, codes: [...codes, 'SP011'] };
}

/**
 * 两层互证。判据按判定类型分开：
 * - exact：观测偏差必须在抽样噪声内
 * - biased：观测偏差必须与代数给出的因子一致（容差 = 6% 相对 + 4 倍标准误）
 * - consistent：观测偏差在 4 倍标准误或 15% 内（分位数的噪声本来就大）
 *
 * 比的是「声明的那个估计量」：声明 HT 就必须拿 HT 的观测去比。
 * 拿 naive 的偏差去验 HT 的结论，会把每一个正确修法都判成「两层矛盾」。
 */
export function crossCheck(verdict, al, sim, correction) {
  if (verdict === VERDICTS.UNKNOWN) return { ok: true, reason: 'abstained' };
  if (!sim) return { ok: true, reason: 'no-sim' };
  const useHt = correction === 'horvitz-thompson';
  const observed = useHt ? sim.htFactor : sim.biasFactor;
  const se = (useHt ? sim.htSe : sim.naiveSe) ?? 0;
  if (observed === null || observed === undefined) return { ok: true, reason: 'no-sim' };
  const tolNoise = 4 * se;
  const estimator = useHt ? 'horvitz-thompson' : 'global-rate';
  if (verdict === VERDICTS.BIASED) {
    if (al.factor === null) return { ok: true, reason: 'no-factor', estimator };
    const tol = Math.max(tolNoise, 0.06 * Math.abs(al.factor));
    const ok = Math.abs(observed - al.factor) <= tol;
    return { ok, observed, expected: al.factor, tol, estimator, reason: ok ? 'match' : 'factor-mismatch' };
  }
  const tol = Math.max(tolNoise, verdict === VERDICTS.CONSISTENT ? 0.15 : 0.03);
  const ok = Math.abs(observed - 1) <= tol;
  return { ok, observed, expected: 1, tol, estimator, reason: ok ? 'match' : 'bias-unexpected' };
}

/**
 * 第三道互证：闭式真值（切格）vs 经验真值（真值池）。
 *
 * 「真实值」这一列是工具的立身之本，它只有一条代码路径（切格）—— 单点故障。
 * 模拟层顺手在 10 万条池子上再算一遍同一个真值，两条路不一致就弃权。
 * 容差按二项比例的 4 个标准误定：n_eff 是该指标真正「数到」的条数，
 * 不是池子大小 —— 2400 个错误事件和 10 万条轨迹的可信度差 6 倍。
 */
function truthTolerance(kind, truth, sim) {
  let n;
  if (kind === 'count') n = Math.max(1, truth ?? 1);
  else if (kind === 'ratio') n = Math.max(1, (sim.poolDen ?? 0) * (truth ?? 0));
  else n = Math.max(1, sim.truthSamples ?? 1);
  return Math.max(0.05, 4 / Math.sqrt(n));
}

export function checkTruth(al, sim) {
  if (!sim || al.truth === null || al.truth === undefined
    || sim.truth === null || sim.truth === undefined) {
    return { ok: true, reason: 'no-second-source' };
  }
  if (!(Math.abs(al.truth) > 0)) return { ok: true, reason: 'no-second-source' };
  const observed = sim.truth / al.truth;
  const tol = truthTolerance(al.kind, al.truth, sim);
  const ok = Math.abs(observed - 1) <= tol;
  return { ok, observed, tol, reason: ok ? 'match' : 'truth-mismatch' };
}

export function judge(metric, al, sim, ctx) {
  const base = structuralVerdict(metric, al, ctx);
  // 真值优先取闭式那个：它没有抽样噪声，也是「真实值」列声称的东西。
  // 用经验真值当分母会让「偏差」列与「真实值」列不同源，读者拿计算器一除就对不上。
  const truth = al.truth ?? sim?.truth ?? null;
  const rescale = (se) => (se === null || se === undefined || !sim?.truth || !truth
    ? se : (se * Math.abs(sim.truth)) / Math.abs(truth));
  const factorOf = (v) => (al.kind === 'distinct' || v === null || v === undefined
    || truth === null || truth === 0 ? null : v / truth);
  const simView = sim ? {
    ...sim,
    biasFactor: factorOf(sim.naive),
    htFactor: factorOf(sim.ht),
    naiveSe: rescale(sim.naiveSe),
    htSe: rescale(sim.htSe),
  } : sim;
  const check = crossCheck(base.verdict, al, simView, metric.correction);
  const truthCheck = checkTruth(al, sim);
  let verdict = base.verdict;
  let codes = base.codes;
  if (!check.ok || !truthCheck.ok) {
    verdict = VERDICTS.UNKNOWN;
    codes = [...codes.filter((c) => c !== 'SP011'), 'SP011'];
  }
  const unique = [...new Set(codes)];
  unique.sort((a, b) => levelOf(b) - levelOf(a) || a.localeCompare(b));
  const useHt = metric.correction === 'horvitz-thompson';
  return {
    name: metric.name,
    kind: al.kind,
    verdict,
    rules: unique,
    correction: al.correction,
    correctionLabel: describeCorrection(al),
    declaredCorrection: metric.correction,
    factor: al.factor,
    direction: al.direction,
    proof: al.proof,
    truth,
    naive: sim?.naive ?? null,
    ht: sim?.ht ?? null,
    shown: (useHt ? sim?.ht : sim?.naive) ?? null,
    shownFactor: (useHt ? simView?.htFactor : simView?.biasFactor) ?? null,
    shownSe: (useHt ? simView?.htSe : simView?.naiveSe) ?? null,
    biasFactor: simView?.biasFactor ?? null,
    htFactor: simView?.htFactor ?? null,
    se: (useHt ? simView?.htSe : simView?.naiveSe) ?? null,
    ci: sim?.ci ?? null,
    hits: sim?.hits ?? null,
    mobius: al.mobius,
    notes: al.notes,
    crossCheck: check,
    truthCheck,
  };
}

export function summarize(results) {
  const verdict = worstVerdict(results.map((r) => r.verdict));
  return {
    verdict,
    counts: {
      exact: results.filter((r) => r.verdict === VERDICTS.EXACT).length,
      consistent: results.filter((r) => r.verdict === VERDICTS.CONSISTENT).length,
      biased: results.filter((r) => r.verdict === VERDICTS.BIASED).length,
      unknown: results.filter((r) => r.verdict === VERDICTS.UNKNOWN).length,
    },
    codes: [...new Set(results.flatMap((r) => r.rules))].sort(),
  };
}

/**
 * 一个指标都没有时的结论：unknown + SP012。
 * 放在判定层而不是 CLI，是因为「空输入不是通过」是一条判定，不是一段输出格式 ——
 * 规则表里登记了它，就必须在这里有发射点。
 */
export function emptySummary() {
  return {
    verdict: VERDICTS.UNKNOWN,
    counts: { exact: 0, consistent: 0, biased: 0, unknown: 0 },
    codes: ['SP012'],
  };
}
