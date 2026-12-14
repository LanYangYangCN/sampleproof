import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STAGE_KINDS, CORRECTIONS, normalizePipeline, normalizeMetrics, defaultAssumedRate,
} from '../src/spec.mjs';
import { SpecError } from '../src/errors.mjs';
import { compileSampler, piIsConstant } from '../src/prob.mjs';

const head = (rate) => ({ kind: 'head', rate });
const tail = (policies, dflt) => ({ kind: 'tail', policies, default: { keep: dflt } });
const errPred = { field: 'status', op: '>=', value: 500 };

test('stage 类型三种，correction 两种', () => {
  assert.deepEqual([...STAGE_KINDS], ['head', 'tail', 'span']);
  assert.deepEqual([...CORRECTIONS], ['global-rate', 'horvitz-thompson']);
});

test('管线必须至少一个 stage（没有采样阶段就不是采样管线）', () => {
  assert.throws(() => normalizePipeline({ stages: [] }), /至少要有一个 stage/);
  assert.throws(() => normalizePipeline({}), /至少要有一个 stage/);
});

test('未知 stage 类型报错', () => {
  assert.throws(() => normalizePipeline({ stages: [{ kind: 'sampler', rate: 0.1 }] }), /不支持的 stage 类型/);
});

test('采样率必须是 (0,1]，keep 可以是 0 或 1', () => {
  assert.throws(() => normalizePipeline({ stages: [head(0)] }), /采样率必须是 \(0,1\]/);
  assert.throws(() => normalizePipeline({ stages: [head(1.5)] }), /采样率必须是 \(0,1\]/);
  assert.throws(() => normalizePipeline({ stages: [head('0.1')] }), /采样率必须是 \(0,1\]/);
  assert.equal(normalizePipeline({ stages: [head(1)] }).stages[0].rate, 1);
  // keep 允许 0（这个策略等于全丢）与 1（全留）
  assert.equal(normalizePipeline({ stages: [tail([], 0)] }).stages[0].defaultKeep, 0);
  assert.equal(normalizePipeline({ stages: [tail([], 1)] }).stages[0].defaultKeep, 1);
  assert.throws(() => normalizePipeline({ stages: [tail([], 1.01)] }), /keep 必须是 \[0,1\]/);
});

test('head 上多写 policies 是手误，直接报错', () => {
  assert.throws(() => normalizePipeline({ stages: [{ kind: 'head', rate: 0.5, policies: [] }] }), /未知字段 "policies"/);
});

test('tail 必须给 default.keep', () => {
  assert.throws(() => normalizePipeline({ stages: [{ kind: 'tail', policies: [] }] }), /必须给 default\.keep/);
  assert.throws(() => normalizePipeline({ stages: [{ kind: 'tail', default: {} }] }), /keep 必须是 \[0,1\]/);
  assert.throws(() => normalizePipeline({ stages: [{ kind: 'tail', default: { rate: 0.1 } }] }), /未知字段 "rate"/);
});

test('tail 策略的 when 不能为空（要匹配全部用 default）', () => {
  assert.throws(
    () => normalizePipeline({ stages: [tail([{ when: [], keep: 1 }], 0.1)] }),
    /when 必须是非空谓词数组/,
  );
});

test('tail 策略的谓词也要过校验（field/op/value 都查）', () => {
  assert.throws(
    () => normalizePipeline({ stages: [tail([{ when: [{ field: 'nope', op: '=', value: 1 }], keep: 1 }], 0.1)] }),
    /不支持的谓词字段/,
  );
});

test('span 级采样最多一个', () => {
  assert.throws(
    () => normalizePipeline({ stages: [{ kind: 'span', rate: 0.5 }, { kind: 'span', rate: 0.5 }] }),
    /span 级采样最多一个/,
  );
});

test('span 阶段让 traceIncomplete 为真', () => {
  assert.equal(normalizePipeline({ stages: [head(0.5)] }).traceIncomplete, false);
  assert.equal(normalizePipeline({ stages: [head(0.5), { kind: 'span', rate: 0.2 }] }).traceIncomplete, true);
});

test('defaultAssumedRate = 各 head 相乘 × 各 tail 的 default.keep', () => {
  assert.equal(defaultAssumedRate([{ kind: 'head', rate: 0.5 }]), 0.5);
  assert.equal(defaultAssumedRate([
    { kind: 'head', rate: 0.5 },
    { kind: 'tail', policies: [], defaultKeep: 0.1 },
  ]), 0.05);
  // span 不参与「按轨迹」的速率乘积
  assert.equal(defaultAssumedRate([
    { kind: 'head', rate: 0.5 },
    { kind: 'span', rate: 0.2 },
  ]), 0.5);
});

test('显式声明的 assumedRate 覆盖默认推导，并被标记为 declared', () => {
  const p = normalizePipeline({ assumedRate: 0.02, stages: [head(0.5), tail([], 0.1)] });
  assert.equal(p.assumedRate, 0.02);
  assert.equal(p.assumedRateDeclared, true);
  const q = normalizePipeline({ stages: [head(0.5), tail([], 0.1)] });
  assert.equal(q.assumedRate, 0.05);
  assert.equal(q.assumedRateDeclared, false);
});

test('指标清单：名字必填且不能重复', () => {
  assert.throws(() => normalizeMetrics([{ expr: { kind: 'count' } }]), /缺少 name/);
  assert.throws(() => normalizeMetrics([
    { name: 'a', expr: { kind: 'count' } },
    { name: 'a', expr: { kind: 'count' } },
  ]), /指标名重复/);
});

test('指标清单也接受 { metrics: [...] } 的包装', () => {
  const list = normalizeMetrics({ metrics: [{ name: 'a', expr: { kind: 'count' } }] });
  assert.equal(list.length, 1);
  assert.equal(list[0].correction, 'global-rate');
});

test('correction 只允许两个枚举值', () => {
  assert.throws(
    () => normalizeMetrics([{ name: 'a', expr: { kind: 'count' }, correction: 'weighted' }]),
    /不支持的 correction/,
  );
  const ok = normalizeMetrics([{ name: 'a', expr: { kind: 'count' }, correction: 'horvitz-thompson' }]);
  assert.equal(ok[0].correction, 'horvitz-thompson');
});

test('指标上多写字段报错（防止 weight 之类的手误被忽略）', () => {
  assert.throws(
    () => normalizeMetrics([{ name: 'a', expr: { kind: 'count' }, weight: 2 }]),
    /未知字段 "weight"/,
  );
});

test('compileSampler 的 π = head 乘积 × first-match 的 keep', () => {
  const p = normalizePipeline({
    stages: [head(0.5), tail([
      { when: [errPred], keep: 1 },
      { when: [{ field: 'durationMs', op: '>=', value: 1000 }], keep: 0.5 },
    ], 0.1)],
  });
  const s = compileSampler(p);
  assert.equal(s.headProduct, 0.5);
  assert.equal(s.piOf({ status: 500, durationMs: 10, attrs: {} }), 0.5);
  assert.equal(s.piOf({ status: 200, durationMs: 2000, attrs: {} }), 0.25);
  assert.equal(s.piOf({ status: 200, durationMs: 10, attrs: {} }), 0.05);
  // first-match：同时满足错误与慢，取第一条策略
  assert.equal(s.piOf({ status: 500, durationMs: 2000, attrs: {} }), 0.5);
});

test('piIsConstant 只看 tail 的 keep 取值是否全等', () => {
  assert.equal(piIsConstant(normalizePipeline({ stages: [head(0.1)] })), true);
  assert.equal(piIsConstant(normalizePipeline({ stages: [tail([], 0.1)] })), true);
  assert.equal(piIsConstant(normalizePipeline({ stages: [tail([{ when: [errPred], keep: 1 }], 0.1)] })), false);
  // 两个策略 keep 相同也算恒定（谓词没造成分化）
  assert.equal(piIsConstant(normalizePipeline({ stages: [tail([{ when: [errPred], keep: 0.3 }], 0.3)] })), true);
});

test('compileSampler.describe 能说清每条轨迹为什么被保留', () => {
  const p = normalizePipeline({
    stages: [head(0.5), tail([{ when: [errPred], keep: 1 }], 0.1)],
  });
  const s = compileSampler(p);
  assert.equal(s.describe({ status: 500, durationMs: 10, attrs: {} }), 'head×0.5 × tail(policies[0] 1)');
  assert.equal(s.describe({ status: 200, durationMs: 10, attrs: {} }), 'head×0.5 × tail(default 0.1)');
});

test('SpecError 的 path 能定位到第几个 stage / 第几个策略', () => {
  try {
    normalizePipeline({ stages: [head(0.5), { kind: 'tail', policies: [{ when: [errPred], keep: 2 }], default: { keep: 0.1 } }] }, 'pipeline');
    assert.fail('应当抛错');
  } catch (err) {
    assert.ok(err instanceof SpecError);
    assert.equal(err.path, 'pipeline.stages[1].policies[0].keep');
  }
});
