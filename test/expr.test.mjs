import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  METRIC_KINDS, OPS, normalizeExpr, normalizePredicate, describeExpr, describePredicate,
  evalPredicate, matchesAll, thresholdsOf, leavesOf, isNumericField,
} from '../src/expr.mjs';
import { SpecError } from '../src/errors.mjs';

const count = (where = []) => normalizeExpr({ kind: 'count', where });

test('支持的聚合是六个，多一个都不行', () => {
  assert.deepEqual([...METRIC_KINDS].sort(), ['avg', 'count', 'distinct', 'quantile', 'ratio', 'sum']);
  assert.throws(() => normalizeExpr({ kind: 'median' }), SpecError);
  assert.throws(() => normalizeExpr({ kind: 'p99' }), SpecError);
});

test('表达式必须是对象，数组也不行', () => {
  assert.throws(() => normalizeExpr(null), SpecError);
  assert.throws(() => normalizeExpr([]), SpecError);
  assert.throws(() => normalizeExpr('count()'), SpecError);
});

test('未知字段直接报错，不静默忽略', () => {
  // 把 where 写成 filters 这类手误如果被忽略，工具会拿「全量」当真值。
  assert.throws(() => normalizeExpr({ kind: 'count', filters: [] }), /未知字段 "filters"/);
  // count 没有 field：带上就是手误，不能静默丢掉（丢掉 = 用户以为过滤了，实际没过滤）
  assert.throws(() => normalizeExpr({ kind: 'count', field: 'durationMs' }), /未知字段 "field"/);
  // 只有 quantile 需要 q
  assert.throws(() => normalizeExpr({ kind: 'avg', field: 'durationMs', q: 0.9 }), /未知字段 "q"/);
});

test('谓词字段只允许 status / durationMs / attrs.<key>', () => {
  assert.ok(isNumericField('status'));
  assert.ok(isNumericField('durationMs'));
  assert.ok(!isNumericField('attrs.tenant'));
  assert.throws(() => normalizePredicate({ field: 'name', op: '=', value: 'x' }), /不支持的谓词字段/);
  assert.throws(() => normalizePredicate({ field: 'attrs.', op: '=', value: 'x' }), /attrs\. 后必须给键名/);
});

test('比较符白名单是六个', () => {
  assert.deepEqual([...OPS], ['=', '!=', '>', '>=', '<', '<=']);
  assert.throws(() => normalizePredicate({ field: 'status', op: '==', value: 500 }), /不支持的比较符/);
});

test('数值字段的比较值必须是有限数字；attrs 的必须是字符串', () => {
  assert.throws(() => normalizePredicate({ field: 'durationMs', op: '>', value: '1000' }), /必须是有限数字/);
  assert.throws(() => normalizePredicate({ field: 'durationMs', op: '>', value: NaN }), /必须是有限数字/);
  assert.throws(() => normalizePredicate({ field: 'status', op: '>=', value: '500' }), /必须是有限数字/);
  assert.throws(() => normalizePredicate({ field: 'durationMs', op: '>', value: -1 }), /不能为负/);
  // status 是 HTTP 状态码，按数字比较（>= 500 就是 5xx）
  assert.deepEqual(normalizePredicate({ field: 'status', op: '>=', value: 500 }), { field: 'status', op: '>=', value: 500 });
  assert.throws(() => normalizePredicate({ field: 'attrs.tenant', op: '=', value: 1 }), /必须是字符串/);
});

test('quantile 的 q 必须在开区间 (0,1)', () => {
  assert.throws(() => normalizeExpr({ kind: 'quantile', field: 'durationMs', q: 0 }), /q 必须在 \(0,1\)/);
  assert.throws(() => normalizeExpr({ kind: 'quantile', field: 'durationMs', q: 1 }), /q 必须在 \(0,1\)/);
  assert.throws(() => normalizeExpr({ kind: 'quantile', field: 'durationMs' }), /q 必须在 \(0,1\)/);
  assert.equal(normalizeExpr({ kind: 'quantile', field: 'durationMs', q: 0.95 }).q, 0.95);
});

test('sum / avg 的 field 必须是数值字段', () => {
  assert.throws(() => normalizeExpr({ kind: 'avg', field: 'attrs.tenant' }), /必须是数值字段/);
  assert.throws(() => normalizeExpr({ kind: 'sum', field: 'attrs.tenant' }), /必须是数值字段/);
  assert.equal(normalizeExpr({ kind: 'sum', field: 'status' }).field, 'status');
});

test('distinct 允许 attrs 字段（去重的通常是标签而不是数值）', () => {
  const e = normalizeExpr({ kind: 'distinct', field: 'attrs.tenant' });
  assert.equal(e.kind, 'distinct');
  assert.equal(e.field, 'attrs.tenant');
});

test('ratio 的分子分母必须都是 count', () => {
  assert.throws(() => normalizeExpr({
    kind: 'ratio',
    num: { kind: 'sum', field: 'durationMs' },
    den: { kind: 'count' },
  }), /分子分母必须都是 count/);
});

test('ratio 的分子分母不能都无谓词（恒等于 1）', () => {
  assert.throws(() => normalizeExpr({
    kind: 'ratio', num: { kind: 'count' }, den: { kind: 'count' },
  }), /不能都无谓词/);
});

test('ratio 规范化后 where 为空，选择集在 num/den 里', () => {
  const e = normalizeExpr({
    kind: 'ratio',
    num: { kind: 'count', where: [{ field: 'status', op: '>=', value: 500 }] },
    den: { kind: 'count' },
  });
  assert.equal(e.where.length, 0);
  assert.equal(e.num.where.length, 1);
  assert.equal(e.den.where.length, 0);
  assert.equal(e.field, null);
});

test('describeExpr 的字符串是稳定的（README 示例靠它对齐）', () => {
  assert.equal(describeExpr(count()), 'count()');
  assert.equal(describeExpr(count([{ field: 'status', op: '>=', value: 500 }])), 'count(status>=500)');
  assert.equal(describeExpr(normalizeExpr({ kind: 'avg', field: 'durationMs' })), 'avg(durationMs)');
  assert.equal(describeExpr(normalizeExpr({ kind: 'quantile', field: 'durationMs', q: 0.95 })), 'quantile(durationMs, 0.95)');
  assert.equal(describeExpr(normalizeExpr({ kind: 'distinct', field: 'attrs.tenant' })), 'distinct(attrs.tenant)');
  assert.equal(
    describeExpr(normalizeExpr({
      kind: 'ratio',
      num: { kind: 'count', where: [{ field: 'status', op: '>=', value: 500 }] },
      den: { kind: 'count' },
    })),
    'ratio(count(status>=500) / count())',
  );
});

test('describePredicate 给字符串加引号，给数字不加', () => {
  assert.equal(describePredicate({ field: 'attrs.tenant', op: '=', value: 'acme' }), 'attrs.tenant="acme"');
  assert.equal(describePredicate({ field: 'durationMs', op: '>=', value: 1000 }), 'durationMs>=1000');
});

test('evalPredicate 六个比较符逐个验证', () => {
  const v = { status: 500, durationMs: 1200, attrs: { tenant: 'a' } };
  assert.equal(evalPredicate({ field: 'durationMs', op: '>', value: 1000 }, v), true);
  assert.equal(evalPredicate({ field: 'durationMs', op: '>', value: 1200 }, v), false);
  assert.equal(evalPredicate({ field: 'durationMs', op: '>=', value: 1200 }, v), true);
  assert.equal(evalPredicate({ field: 'durationMs', op: '<', value: 1200 }, v), false);
  assert.equal(evalPredicate({ field: 'durationMs', op: '<=', value: 1200 }, v), true);
  assert.equal(evalPredicate({ field: 'status', op: '=', value: 500 }, v), true);
  assert.equal(evalPredicate({ field: 'status', op: '!=', value: 500 }, v), false);
  assert.equal(evalPredicate({ field: 'attrs.tenant', op: '=', value: 'a' }, v), true);
});

test('字段缺失一律不匹配（不是「匹配一切」）', () => {
  assert.equal(evalPredicate({ field: 'attrs.missing', op: '=', value: 'a' }, { status: 200, durationMs: 1, attrs: {} }), false);
  assert.equal(evalPredicate({ field: 'attrs.missing', op: '!=', value: 'a' }, { status: 200, durationMs: 1, attrs: {} }), false);
});

test('matchesAll 是全称：空谓词表恒真', () => {
  assert.equal(matchesAll([], { status: 200, durationMs: 1, attrs: {} }), true);
  assert.equal(matchesAll(
    [{ field: 'status', op: '<', value: 400 }, { field: 'durationMs', op: '<', value: 10 }],
    { status: 200, durationMs: 5, attrs: {} },
  ), true);
  assert.equal(matchesAll(
    [{ field: 'status', op: '<', value: 400 }, { field: 'durationMs', op: '<', value: 10 }],
    { status: 200, durationMs: 50, attrs: {} },
  ), false);
});

test('thresholdsOf 只收集指定字段的阈值', () => {
  const e = count([
    { field: 'durationMs', op: '>=', value: 1000 },
    { field: 'durationMs', op: '<', value: 50 },
    { field: 'status', op: '>=', value: 500 },
  ]);
  assert.deepEqual([...thresholdsOf(e, 'durationMs')].sort((a, b) => a - b), [50, 1000]);
  assert.deepEqual([...thresholdsOf(e, 'status')], [500]);
});

test('thresholdsOf 会下钻 ratio 的分子分母', () => {
  const e = normalizeExpr({
    kind: 'ratio',
    num: { kind: 'count', where: [{ field: 'durationMs', op: '>', value: 900 }] },
    den: { kind: 'count', where: [{ field: 'durationMs', op: '>', value: 100 }] },
  });
  assert.deepEqual([...thresholdsOf(e, 'durationMs')].sort((a, b) => a - b), [100, 900]);
});

test('leavesOf 把 ratio 展开成两项，其它返回自身', () => {
  const r = normalizeExpr({
    kind: 'ratio',
    num: { kind: 'count', where: [{ field: 'status', op: '>=', value: 500 }] },
    den: { kind: 'count' },
  });
  assert.equal(leavesOf(r).length, 2);
  assert.deepEqual(leavesOf(count()).length, 1);
});

test('谓词路径会带上下标，出错时能定位到第几个', () => {
  try {
    normalizeExpr({ kind: 'count', where: [{ field: 'nope', op: '=', value: 1 }] }, 'metrics[2].expr');
    assert.fail('应当抛错');
  } catch (err) {
    assert.ok(err instanceof SpecError);
    assert.equal(err.path, 'metrics[2].expr.where[0]');
  }
});
