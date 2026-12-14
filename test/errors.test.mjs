import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXIT, SEVERITY, VERDICTS, SpecError, UsageError, worstVerdict } from '../src/errors.mjs';

test('退出码取值固定，改动必须同步改 README 与 CLI 用法', () => {
  assert.deepEqual({ ...EXIT }, { OK: 0, BIASED: 1, USAGE: 2, UNKNOWN: 3 });
});

test('判定枚举四个都在场（unknown 不可省）', () => {
  assert.deepEqual(Object.values(VERDICTS).sort(), ['biased', 'consistent', 'exact', 'unknown']);
});

test('worstVerdict 的偏序：exact < consistent < biased < unknown', () => {
  assert.equal(worstVerdict([VERDICTS.EXACT]), VERDICTS.EXACT);
  assert.equal(worstVerdict([VERDICTS.EXACT, VERDICTS.CONSISTENT]), VERDICTS.CONSISTENT);
  assert.equal(worstVerdict([VERDICTS.CONSISTENT, VERDICTS.BIASED]), VERDICTS.BIASED);
  assert.equal(worstVerdict([VERDICTS.BIASED, VERDICTS.UNKNOWN]), VERDICTS.UNKNOWN);
  // 顺序无关
  assert.equal(worstVerdict([VERDICTS.UNKNOWN, VERDICTS.BIASED]), VERDICTS.UNKNOWN);
});

test('worstVerdict 对空数组返回 unknown，不返回 exact', () => {
  // 这条是防「真空通过」：没有任何判定时返回 exact 会让空输入看起来全绿。
  assert.equal(worstVerdict([]), VERDICTS.UNKNOWN);
});

test('SpecError 把路径拼进 message，并保留 path 字段', () => {
  const err = new SpecError('采样率必须是 (0,1]', 'pipeline.stages[0].rate');
  assert.equal(err.name, 'SpecError');
  assert.equal(err.path, 'pipeline.stages[0].rate');
  assert.equal(err.message, 'pipeline.stages[0].rate: 采样率必须是 (0,1]');
  assert.ok(err instanceof Error);
});

test('SpecError 无路径时不加前缀', () => {
  const err = new SpecError('孤零零的错误');
  assert.equal(err.path, null);
  assert.equal(err.message, '孤零零的错误');
});

test('UsageError 是可捕获的 Error 子类', () => {
  const err = new UsageError('未知选项 --nope');
  assert.equal(err.name, 'UsageError');
  assert.ok(err instanceof UsageError);
});

test('严重度顺序只用于排序：info < warn < error', () => {
  assert.ok(SEVERITY.info < SEVERITY.warn);
  assert.ok(SEVERITY.warn < SEVERITY.error);
});
