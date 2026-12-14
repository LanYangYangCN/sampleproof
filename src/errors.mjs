// L0 叶子模块：错误类型与退出码。不 import 任何内部模块。

export const EXIT = Object.freeze({
  OK: 0,
  BIASED: 1,
  USAGE: 2,
  UNKNOWN: 3,
});

export class SpecError extends Error {
  constructor(message, path) {
    super(path ? `${path}: ${message}` : message);
    this.name = 'SpecError';
    this.path = path ?? null;
  }
}

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

/** 判定枚举。unknown 必须在场：不可辨识不等于「没问题」。 */
export const VERDICTS = Object.freeze({
  EXACT: 'exact',
  CONSISTENT: 'consistent',
  BIASED: 'biased',
  UNKNOWN: 'unknown',
});

/** 严重度只用于排序与渲染，不参与判定。 */
export const SEVERITY = Object.freeze({
  info: 0,
  warn: 1,
  error: 2,
});

export function worstVerdict(verdicts) {
  const order = [VERDICTS.EXACT, VERDICTS.CONSISTENT, VERDICTS.BIASED, VERDICTS.UNKNOWN];
  // 空集合不返回 exact：那会让「一个指标都没判」伪装成「全部精确」。
  if (verdicts.length === 0) return VERDICTS.UNKNOWN;
  let worst = VERDICTS.EXACT;
  for (const v of verdicts) {
    if (order.indexOf(v) > order.indexOf(worst)) worst = v;
  }
  return worst;
}
