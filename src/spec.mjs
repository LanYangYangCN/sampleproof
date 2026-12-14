// L2：管线规格与指标清单的校验。依赖 errors + expr。
//
// 校验一律严格：未知字段直接报错。原因很实际 —— 把 `keep` 写成 `rate`、
// 把 `default` 写成 `fallback`，如果静默忽略，工具会拿一个「默认全保留」的管线
// 给出全绿结论，而用户以为自己配的是 10% 采样。

import { SpecError } from './errors.mjs';
import { normalizeExpr } from './expr.mjs';

export const STAGE_KINDS = Object.freeze(['head', 'tail', 'span']);
export const CORRECTIONS = Object.freeze(['global-rate', 'horvitz-thompson']);

function checkKeys(obj, allowed, path) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw new SpecError(`未知字段 "${k}"（允许：${allowed.join(', ')}）`, path);
  }
}

function rate(raw, path) {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !(raw > 0) || raw > 1) {
    throw new SpecError('采样率必须是 (0,1] 内的数字', path);
  }
  return raw;
}

function keep(raw, path) {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) {
    throw new SpecError('keep 必须是 [0,1] 内的数字', path);
  }
  return raw;
}

function normalizePolicy(raw, path) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SpecError('策略必须是对象', path);
  checkKeys(raw, ['when', 'keep'], path);
  const when = raw.when;
  if (!Array.isArray(when) || when.length === 0) {
    throw new SpecError('策略的 when 必须是非空谓词数组（要匹配全部用 default）', path);
  }
  const preds = when.map((p, i) => {
    const np = normalizeExpr({ kind: 'count', where: [p] }, `${path}.when[${i}]`);
    return np.where[0];
  });
  return { when: preds, keep: keep(raw.keep, `${path}.keep`) };
}

export function normalizePipeline(raw, path = 'pipeline') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SpecError('管线必须是对象', path);
  checkKeys(raw, ['name', 'assumedRate', 'stages'], path);
  const stagesRaw = raw.stages;
  if (!Array.isArray(stagesRaw) || stagesRaw.length === 0) {
    throw new SpecError('管线至少要有一个 stage（没有采样阶段就不是采样管线）', path);
  }
  const stages = stagesRaw.map((s, i) => {
    const p = `${path}.stages[${i}]`;
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new SpecError('stage 必须是对象', p);
    if (!STAGE_KINDS.includes(s.kind)) {
      throw new SpecError(`不支持的 stage 类型 "${s.kind}"（允许：${STAGE_KINDS.join(', ')}）`, p);
    }
    if (s.kind === 'head') {
      checkKeys(s, ['kind', 'rate'], p);
      return { kind: 'head', rate: rate(s.rate, `${p}.rate`) };
    }
    if (s.kind === 'span') {
      checkKeys(s, ['kind', 'rate'], p);
      return { kind: 'span', rate: rate(s.rate, `${p}.rate`) };
    }
    checkKeys(s, ['kind', 'policies', 'default'], p);
    const policies = Array.isArray(s.policies) ? s.policies.map((x, j) => normalizePolicy(x, `${p}.policies[${j}]`)) : [];
    if (s.policies !== undefined && !Array.isArray(s.policies)) throw new SpecError('policies 必须是数组', p);
    if (!s.default || typeof s.default !== 'object' || Array.isArray(s.default)) {
      throw new SpecError('tail stage 必须给 default.keep（first-match 之后剩下的那些保留多少）', p);
    }
    checkKeys(s.default, ['keep'], `${p}.default`);
    return { kind: 'tail', policies, defaultKeep: keep(s.default.keep, `${p}.default.keep`) };
  });

  const spanStages = stages.filter((s) => s.kind === 'span');
  if (spanStages.length > 1) throw new SpecError('span 级采样最多一个（多个 span stage 的复合仍是 span 级）', path);

  let assumedRate = raw.assumedRate;
  if (assumedRate !== undefined) assumedRate = rate(assumedRate, `${path}.assumedRate`);

  return {
    name: typeof raw.name === 'string' ? raw.name : 'unnamed',
    stages,
    assumedRate: assumedRate ?? defaultAssumedRate(stages),
    assumedRateDeclared: assumedRate !== undefined,
    traceIncomplete: spanStages.length > 0,
    hasTail: stages.some((s) => s.kind === 'tail'),
  };
}

/**
 * 看板默认乘的那个「采样率」：各 head 阶段相乘 × 各 tail 的 default.keep。
 * 这就是「忽略 tail 策略分化」的那个假设 —— 也正是偏差的来源。
 */
export function defaultAssumedRate(stages) {
  let r = 1;
  for (const s of stages) {
    if (s.kind === 'head') r *= s.rate;
    else if (s.kind === 'tail') r *= s.defaultKeep;
  }
  return r;
}

export function normalizeMetrics(raw, path = 'metrics') {
  const list = Array.isArray(raw) ? raw : raw?.metrics;
  if (!Array.isArray(list)) throw new SpecError('指标清单必须是数组，或 { "metrics": [...] }', path);
  const seen = new Set();
  return list.map((m, i) => {
    const p = `${path}[${i}]`;
    if (!m || typeof m !== 'object' || Array.isArray(m)) throw new SpecError('指标必须是对象', p);
    checkKeys(m, ['name', 'expr', 'correction', 'note'], p);
    if (typeof m.name !== 'string' || m.name.length === 0) throw new SpecError('指标缺少 name', p);
    if (seen.has(m.name)) throw new SpecError(`指标名重复："${m.name}"`, p);
    seen.add(m.name);
    const correction = m.correction ?? 'global-rate';
    if (!CORRECTIONS.includes(correction)) {
      throw new SpecError(`不支持的 correction "${correction}"（允许：${CORRECTIONS.join(', ')}）`, p);
    }
    if (m.note !== undefined && typeof m.note !== 'string') throw new SpecError('note 必须是字符串', p);
    return { name: m.name, expr: normalizeExpr(m.expr, `${p}.expr`), correction, note: m.note ?? null };
  });
}
