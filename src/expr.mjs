// L1：指标表达式的规范化、校验与描述。只依赖 errors。
//
// 表达式是有意做小的：只覆盖「采样会改变其期望」的那几类聚合。
// 不支持正则、不支持 join、不支持嵌套聚合 —— 因为判据要求真值可闭式计算，
// 表达力一旦超出闭式可算的范围，工具就只能输出「看着像个数」的东西。

import { SpecError } from './errors.mjs';

export const METRIC_KINDS = Object.freeze(['count', 'sum', 'avg', 'quantile', 'ratio', 'distinct']);
export const OPS = Object.freeze(['=', '!=', '>', '>=', '<', '<=']);

const NUMERIC_FIELDS = new Set(['status', 'durationMs']);

export function isNumericField(field) {
  return NUMERIC_FIELDS.has(field);
}

function checkKeys(obj, allowed, path) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw new SpecError(`未知字段 "${k}"（允许：${allowed.join(', ')}）`, path);
  }
}

export function normalizePredicate(raw, path) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SpecError('谓词必须是对象', path);
  checkKeys(raw, ['field', 'op', 'value'], path);
  const field = raw.field;
  if (typeof field !== 'string' || field.length === 0) throw new SpecError('谓词缺少 field', path);
  if (!isNumericField(field) && !field.startsWith('attrs.')) {
    throw new SpecError(`不支持的谓词字段 "${field}"（只允许 status / durationMs / attrs.<key>）`, path);
  }
  if (field.startsWith('attrs.') && field.length <= 'attrs.'.length) {
    throw new SpecError('attrs. 后必须给键名', path);
  }
  const op = raw.op;
  if (!OPS.includes(op)) throw new SpecError(`不支持的比较符 "${op}"（允许：${OPS.join(' ')}）`, path);
  const value = raw.value;
  if (isNumericField(field)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new SpecError(`字段 ${field} 的比较值必须是有限数字`, path);
    }
    if (field === 'durationMs' && value < 0) throw new SpecError('durationMs 不能为负', path);
  } else if (typeof value !== 'string') {
    throw new SpecError(`字段 ${field} 的比较值必须是字符串`, path);
  }
  return { field, op, value };
}

function normalizeWhere(raw, path) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new SpecError('where 必须是数组', path);
  return raw.map((p, i) => normalizePredicate(p, `${path}.where[${i}]`));
}

export function normalizeExpr(raw, path = 'expr') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SpecError('表达式必须是对象', path);
  const kind = raw.kind;
  if (!METRIC_KINDS.includes(kind)) {
    throw new SpecError(`不支持的聚合 "${kind}"（允许：${METRIC_KINDS.join(', ')}）`, path);
  }
  if (kind === 'ratio') {
    checkKeys(raw, ['kind', 'num', 'den'], path);
    const num = normalizeExpr(raw.num, `${path}.num`);
    const den = normalizeExpr(raw.den, `${path}.den`);
    if (num.kind !== 'count' || den.kind !== 'count') {
      throw new SpecError('ratio 的分子分母必须都是 count（其它组合的真值不是比率）', path);
    }
    if (num.where.length === 0 && den.where.length === 0) {
      throw new SpecError('ratio 的分子分母不能都无谓词（恒等于 1，没有信息）', path);
    }
    return { kind, num, den, where: [], field: null, q: null };
  }
  checkKeys(raw, ['kind', 'field', 'where', 'q'], path);
  const where = normalizeWhere(raw.where, path);
  // 每个聚合只接受它真正用得上的键：`count` 带 field 会被静默丢掉，
  // 而用户以为自己过滤了 —— 那会让真值算成全量。
  if (kind === 'count') {
    checkKeys(raw, ['kind', 'where'], path);
    return { kind, field: null, q: null, where };
  }
  const field = raw.field;
  if (typeof field !== 'string' || field.length === 0) throw new SpecError(`${kind} 需要 field`, path);
  if (kind !== 'quantile' && raw.q !== undefined) {
    throw new SpecError(`未知字段 "q"（只有 quantile 需要 q）`, path);
  }
  if (kind === 'distinct') {
    if (!isNumericField(field) && !field.startsWith('attrs.')) {
      throw new SpecError(`distinct 的 field 不支持 "${field}"`, path);
    }
    return { kind, field, q: null, where };
  }
  if (!isNumericField(field)) {
    throw new SpecError(`${kind} 的 field 必须是数值字段（status / durationMs），收到 "${field}"`, path);
  }
  if (kind === 'quantile') {
    const q = raw.q;
    if (typeof q !== 'number' || !(q > 0 && q < 1)) throw new SpecError('quantile 的 q 必须在 (0,1) 内', path);
    return { kind, field, q, where };
  }
  return { kind, field, q: null, where };
}

export function evalPredicate(pred, values) {
  const left = pred.field.startsWith('attrs.')
    ? values.attrs?.[pred.field.slice('attrs.'.length)]
    : values[pred.field];
  if (left === undefined || left === null) return false;
  const right = pred.value;
  switch (pred.op) {
    case '=': return left === right;
    case '!=': return left !== right;
    case '>': return left > right;
    case '>=': return left >= right;
    case '<': return left < right;
    case '<=': return left <= right;
    default: throw new SpecError(`未实现的比较符 ${pred.op}`);
  }
}

export function matchesAll(preds, values) {
  for (const p of preds) if (!evalPredicate(p, values)) return false;
  return true;
}

export function describePredicate(p) {
  return `${p.field}${p.op}${typeof p.value === 'string' ? JSON.stringify(p.value) : p.value}`;
}

export function describeExpr(e) {
  const w = e.where.length > 0 ? e.where.map(describePredicate).join(' & ') : '';
  switch (e.kind) {
    case 'count': return w ? `count(${w})` : 'count()';
    case 'sum': return `sum(${e.field}${w ? `; ${w}` : ''})`;
    case 'avg': return `avg(${e.field}${w ? `; ${w}` : ''})`;
    case 'quantile': return `quantile(${e.field}, ${e.q}${w ? `; ${w}` : ''})`;
    case 'distinct': return `distinct(${e.field}${w ? `; ${w}` : ''})`;
    case 'ratio': return `ratio(${describeExpr(e.num)} / ${describeExpr(e.den)})`;
    default: throw new SpecError(`未实现的聚合 ${e.kind}`);
  }
}

/** 收集表达式里所有对某个数值字段的阈值，用于把总体切成「π 与选择都不变」的段。 */
export function thresholdsOf(expr, field, out = new Set()) {
  if (expr.kind === 'ratio') {
    thresholdsOf(expr.num, field, out);
    thresholdsOf(expr.den, field, out);
    return out;
  }
  for (const p of expr.where) {
    if (p.field === field) out.add(p.value);
  }
  return out;
}

/** 展开成叶子计数：ratio 展开成两项，其它返回自身。用于统一「选择集」的计算。 */
export function leavesOf(expr) {
  return expr.kind === 'ratio' ? [expr.num, expr.den] : [expr];
}
