import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RULES, ruleOf, judge, summarize, crossCheck, checkTruth, describeCorrection } from '../src/verdict.mjs';
import { VERDICTS, SEVERITY } from '../src/errors.mjs';

// 判定层是纯函数：只吃代数层与模拟层的结构，不 import 它们。
// 这正是「两层证据矛盾」这条规则能被直接测到的原因 —— 真实输入几乎不可能造出真矛盾。

function al(over = {}) {
  return {
    name: 'm', kind: 'count', assumedRate: 0.1, ePi: 0.1, piConstant: true,
    truth: 1000, limit: 1000, factor: 1, direction: 'flat', proof: 'none',
    correction: 'none-needed', correctionDetail: null, mobius: null,
    contradiction: false, notes: [], ...over,
  };
}

function simOf(over = {}) {
  return {
    truth: 1000, naive: 1000, ht: 1000, biasFactor: 1, htFactor: 1,
    naiveSe: 0.01, htSe: 0.01, ci: null, hits: 500, samples: 48000, sampled: 4800,
    truthSamples: 100000, poolDen: 100000, ...over,
  };
}

const metric = (correction = 'global-rate') => ({ name: 'm', expr: { kind: 'count', where: [] }, correction, note: null });

test('规则表 13 条，编码唯一，级别都是合法枚举', () => {
  assert.equal(RULES.length, 13);
  assert.equal(new Set(RULES.map((r) => r.code)).size, 13);
  for (const r of RULES) {
    assert.match(r.code, /^SP\d{3}$/);
    assert.ok(Object.hasOwn(SEVERITY, r.level), `${r.code} 的级别 ${r.level} 不合法`);
    assert.ok(r.title.length > 0 && r.hint.length > 0);
  }
  assert.deepEqual(RULES.map((r) => r.code), Array.from({ length: 13 }, (_, i) => `SP${String(i + 1).padStart(3, '0')}`));
});

test('ruleOf 对未登记的编码抛错（防止拼错的规则码静默通过）', () => {
  assert.equal(ruleOf('SP001').level, 'info');
  assert.throws(() => ruleOf('SP999'), /未登记的规则码/);
});

test('π 恒定：count/avg 判 exact(SP001)，quantile 判 consistent(SP010)，ratio 判 exact(SP009)', () => {
  const a = al({ kind: 'count' });
  assert.deepEqual(judge(metric(), a, simOf(), {}).rules, ['SP001']);
  assert.equal(judge(metric(), a, simOf(), {}).verdict, VERDICTS.EXACT);

  const avg = al({ kind: 'avg' });
  assert.equal(judge(metric(), avg, simOf(), {}).verdict, VERDICTS.EXACT);

  const q = al({ kind: 'quantile' });
  const rq = judge(metric(), q, simOf(), {});
  assert.equal(rq.verdict, VERDICTS.CONSISTENT);
  assert.deepEqual(rq.rules, ['SP010']);

  const r = al({ kind: 'ratio' });
  const rr = judge(metric(), r, simOf(), {});
  assert.equal(rr.verdict, VERDICTS.EXACT);
  assert.deepEqual(rr.rules, ['SP009']);
});

test('π 不恒定 + global-rate：四类聚合各给各的规则码', () => {
  const cases = [
    ['count', 'SP003', VERDICTS.BIASED],
    ['sum', 'SP003', VERDICTS.BIASED],
    ['avg', 'SP004', VERDICTS.BIASED],
    ['quantile', 'SP005', VERDICTS.BIASED],
    ['ratio', 'SP006', VERDICTS.BIASED],
  ];
  for (const [kind, code, verdict] of cases) {
    const a = al({ kind, piConstant: false, factor: 3, limit: 3000, direction: 'up' });
    const r = judge(metric(), a, simOf({ naive: 3000, biasFactor: 3 }), {});
    assert.equal(r.verdict, verdict, `${kind} 的判定`);
    assert.ok(r.rules.includes(code), `${kind} 应包含 ${code}，实际 ${r.rules.join(',')}`);
  }
});

test('去重计数判 unknown(SP007)，且不进入两层互证', () => {
  const r = judge(metric(), al({ kind: 'distinct', truth: null, limit: null, factor: null }), simOf({ truth: 3, naive: 3, ht: 3, biasFactor: null, htFactor: null }), {});
  assert.equal(r.verdict, VERDICTS.UNKNOWN);
  assert.deepEqual(r.rules, ['SP007']);
  assert.equal(r.crossCheck.reason, 'abstained');
});

test('轨迹不完整判 unknown(SP008)，先于一切其它判定', () => {
  const r = judge(metric(), al({ kind: 'count', piConstant: false }), simOf(), { traceIncomplete: true });
  assert.equal(r.verdict, VERDICTS.UNKNOWN);
  assert.deepEqual(r.rules, ['SP008']);
});

test('SP002 只在「按倍数缩放 + 用全局速率」时发射', () => {
  // count 且声明 global-rate：假定速率 0.05 与平均 π 0.06 差 20% → 必须报
  const bad = al({ kind: 'count', assumedRate: 0.05, ePi: 0.06, piConstant: true });
  assert.ok(judge(metric(), bad, simOf(), {}).rules.includes('SP002'));
  // 差值在 5% 以内不报
  const ok = al({ kind: 'count', assumedRate: 0.1, ePi: 0.103, piConstant: true });
  assert.ok(!judge(metric(), ok, simOf(), {}).rules.includes('SP002'));
});

test('SP002 不对均值/分位数/比率误报（它们根本不乘假定速率）', () => {
  // 这条是误报修复的回归测试：曾经这三个聚合只要速率对不上就报 SP002，
  // 但它们不乘这个数，报出来是无中生有的告警。
  for (const kind of ['avg', 'quantile', 'ratio']) {
    const a = al({ kind, assumedRate: 0.02, ePi: 0.06, piConstant: true });
    const r = judge(metric(), a, simOf(), {});
    assert.ok(!r.rules.includes('SP002'), `${kind} 不应报 SP002，实际 ${r.rules.join(',')}`);
  }
});

test('SP002 不对声明 HT 的指标报（HT 不用假定速率）', () => {
  const a = al({ kind: 'count', assumedRate: 0.05, ePi: 0.06, piConstant: false, factor: 1.2 });
  const r = judge(metric('horvitz-thompson'), a, simOf({ biasFactor: 1.2, htFactor: 1 }), {});
  assert.ok(!r.rules.includes('SP002'), `实际 ${r.rules.join(',')}`);
  assert.ok(r.rules.includes('SP013'));
});

test('声明 HT 的指标拿 HT 的观测去互证，不拿 naive 的', () => {
  // 这是最贵的一个 bug 的回归测试：crossCheck 曾固定用 sim.biasFactor，
  // 于是每一个正确修法（naive 偏差 9 倍、HT 偏差 1.02 倍）都被判成「两层矛盾」。
  const a = al({ kind: 'count', piConstant: false, factor: 1, limit: 1000 });
  const s = simOf({ naive: 9000, ht: 1020, biasFactor: 9, htFactor: 1.02 });
  const r = judge(metric('horvitz-thompson'), a, s, {});
  assert.equal(r.verdict, VERDICTS.EXACT);
  assert.equal(r.crossCheck.estimator, 'horvitz-thompson');
  assert.equal(r.crossCheck.observed, 1.02);
  assert.equal(r.crossCheck.ok, true);
});

test('未声明 HT 时用 naive 的观测互证，估计量标注为 global-rate', () => {
  const a = al({ kind: 'count', piConstant: false, factor: 3, limit: 3000 });
  const r = judge(metric(), a, simOf({ naive: 3000, biasFactor: 3 }), {});
  assert.equal(r.crossCheck.estimator, 'global-rate');
  assert.equal(r.crossCheck.observed, 3);
});

test('两层真矛盾 ⇒ unknown(SP011)，且把预测值与观测值一起留下', () => {
  // 代数说偏差因子 3，模拟观测到 1.0 —— 真实输入几乎造不出这种矛盾，所以只能构造。
  const a = al({ kind: 'count', piConstant: false, factor: 3, limit: 3000 });
  const r = judge(metric(), a, simOf({ naive: 1000, biasFactor: 1 }), {});
  assert.equal(r.verdict, VERDICTS.UNKNOWN);
  assert.ok(r.rules.includes('SP011'));
  assert.equal(r.crossCheck.reason, 'factor-mismatch');
  assert.equal(r.crossCheck.expected, 3);
  assert.equal(r.crossCheck.observed, 1);
});

test('单调性证明与算出来的方向打架 ⇒ unknown(SP011)', () => {
  const a = al({ kind: 'quantile', piConstant: false, contradiction: true, proof: 'monotone-pi:up', factor: 0.5 });
  const r = judge(metric(), a, simOf({ naive: 500, biasFactor: 0.5 }), {});
  assert.equal(r.verdict, VERDICTS.UNKNOWN);
  assert.ok(r.rules.includes('SP011'));
});

test('闭式真值与经验真值打架 ⇒ unknown(SP011)', () => {
  // 「真实值」列只有一条代码路径（切格）。第三条证据来自真值池，不一致就弃权。
  const a = al({ kind: 'count', truth: 1000, limit: 1000, factor: 1 });
  const r = judge(metric(), a, simOf({ truth: 2000 }), {});
  assert.equal(r.verdict, VERDICTS.UNKNOWN);
  assert.ok(r.rules.includes('SP011'));
  assert.equal(r.truthCheck.reason, 'truth-mismatch');
});

test('两条真值来源一致时不弃权', () => {
  const a = al({ kind: 'count', truth: 1000 });
  const r = judge(metric(), a, simOf({ truth: 1040 }), {});
  assert.equal(r.verdict, VERDICTS.EXACT);
  assert.equal(r.truthCheck.reason, 'match');
});

test('checkTruth 的容差随「真正数到的条数」缩放，不随池子大小', () => {
  // 2400 个错误事件与 200000 条轨迹的可信度差 9 倍：容差必须跟着 n_eff 走。
  const big = checkTruth(al({ truth: 200000 }), simOf({ truth: 203000 }));
  const small = checkTruth(al({ truth: 2400 }), simOf({ truth: 2460 }));
  assert.ok(small.tol > big.tol, `小样本容差 ${small.tol} 应大于大样本 ${big.tol}`);
  assert.ok(big.tol >= 0.05 - 1e-12, '容差有 5% 地板');
});

test('checkTruth 在缺一方数据时明确说「没有第二个来源」，而不是判成通过', () => {
  const r = checkTruth(al({ kind: 'distinct', truth: null }), simOf({ truth: 3 }));
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'no-second-source');
  assert.equal(checkTruth(al(), null).reason, 'no-second-source');
});

test('真值优先取闭式那个：偏差因子必须用「看板值 / 真实值」算', () => {
  // 曾经用 sim.truth 当分母，于是「真实值」列显示 1100、「偏差」列按 1100 算 ——
  // 读者拿计算器一除对不上。现在两列同源。
  const a = al({ kind: 'count', truth: 1000 });
  const r = judge(metric(), a, simOf({ truth: 1100, naive: 500 }), {});
  assert.equal(r.truth, 1000);
  assert.equal(r.shownFactor, 0.5); // 500/1000，不是 500/1100
});

test('去重计数不给偏差因子（3/3 = 1.00× 是无意义的数）', () => {
  const r = judge(metric(), al({ kind: 'distinct', truth: null }), simOf({ truth: 3, naive: 3, biasFactor: null }), {});
  assert.equal(r.shownFactor, null);
});

test('rules 按严重度降序排，同级按编码升序', () => {
  const a = al({ kind: 'count', piConstant: false, assumedRate: 0.01, ePi: 0.06, factor: 1 });
  const r = judge(metric(), a, simOf({ naive: 1000, biasFactor: 1 }), {});
  const levels = r.rules.map((c) => SEVERITY[ruleOf(c).level]);
  for (let i = 1; i < levels.length; i += 1) assert.ok(levels[i] <= levels[i - 1], `规则顺序不是按严重度降序：${r.rules.join(',')}`);
});

test('crossCheck 对无模拟数据返回 no-sim，不判成通过也不判成失败', () => {
  const r = crossCheck(VERDICTS.EXACT, al(), null, 'global-rate');
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'no-sim');
});

test('crossCheck 对 exact 的容差是 3%（或 4 倍标准误，取大者）', () => {
  const a = al({ factor: 1 });
  assert.equal(crossCheck(VERDICTS.EXACT, a, simOf({ biasFactor: 1.02 }), 'global-rate').ok, true);
  assert.equal(crossCheck(VERDICTS.EXACT, a, simOf({ biasFactor: 1.05 }), 'global-rate').ok, false);
  // 噪声大时容差自动放大
  assert.equal(crossCheck(VERDICTS.EXACT, a, simOf({ biasFactor: 1.12, naiveSe: 0.05 }), 'global-rate').ok, true);
});

test('summarize 统计四个判定并给出去重排序的规则码', () => {
  const rows = [
    { verdict: VERDICTS.EXACT, rules: ['SP001'] },
    { verdict: VERDICTS.EXACT, rules: ['SP001'] },
    { verdict: VERDICTS.BIASED, rules: ['SP003', 'SP002'] },
    { verdict: VERDICTS.UNKNOWN, rules: ['SP007'] },
  ];
  const s = summarize(rows);
  assert.deepEqual(s.counts, { exact: 2, consistent: 0, biased: 1, unknown: 1 });
  assert.deepEqual(s.codes, ['SP001', 'SP002', 'SP003', 'SP007']);
  assert.equal(s.verdict, VERDICTS.UNKNOWN);
});

test('describeCorrection 把内部枚举翻成人话', () => {
  assert.equal(describeCorrection({ correction: 'none-needed' }), '无需修正');
  assert.equal(describeCorrection({ correction: 'horvitz-thompson' }), '逐条 HT 加权');
  assert.equal(describeCorrection({ correction: 'mobius' }), '比率反演（Möbius）');
  assert.equal(describeCorrection({ correction: 'none' }), '无标量修正');
});
