// L2：把采样管线编译成「采样概率函数」π(x)。依赖 errors + expr。
//
// π 的定义：一条轨迹（含其全部 span）被最终保留的概率。
// head 阶段按轨迹独立抽；tail 阶段对整条轨迹做一次决定（first-match），
// 因此两者相乘仍是「按轨迹」的概率 —— 这是 HT 估计量能用的前提。
// span 阶段不在这里相乘：它破坏的是轨迹完整性，不是给轨迹一个权重。

import { SpecError } from './errors.mjs';
import { matchesAll } from './expr.mjs';

export function compileSampler(pipeline) {
  const headProduct = pipeline.stages
    .filter((s) => s.kind === 'head')
    .reduce((acc, s) => acc * s.rate, 1);
  const tails = pipeline.stages.filter((s) => s.kind === 'tail');

  function matchedPolicy(values) {
    for (const stage of tails) {
      for (let i = 0; i < stage.policies.length; i += 1) {
        if (matchesAll(stage.policies[i].when, values)) {
          return { stage, index: i, keep: stage.policies[i].keep, label: `policies[${i}]` };
        }
      }
    }
    return null;
  }

  function piOf(values) {
    let p = headProduct;
    for (const stage of tails) {
      let k = stage.defaultKeep;
      for (let i = 0; i < stage.policies.length; i += 1) {
        if (matchesAll(stage.policies[i].when, values)) { k = stage.policies[i].keep; break; }
      }
      p *= k;
    }
    return p;
  }

  function keepOf(values) {
    let k = 1;
    for (const stage of tails) {
      let kk = stage.defaultKeep;
      for (let i = 0; i < stage.policies.length; i += 1) {
        if (matchesAll(stage.policies[i].when, values)) { kk = stage.policies[i].keep; break; }
      }
      k *= kk;
    }
    return k;
  }

  return {
    headProduct,
    tailCount: tails.length,
    traceIncomplete: pipeline.traceIncomplete,
    assumedRate: pipeline.assumedRate,
    piOf,
    keepOf,
    matchedPolicy,
    describe(values) {
      const parts = [];
      if (headProduct !== 1) parts.push(`head×${headProduct}`);
      for (const stage of tails) {
        let label = `default ${stage.defaultKeep}`;
        for (let i = 0; i < stage.policies.length; i += 1) {
          if (matchesAll(stage.policies[i].when, values)) { label = `policies[${i}] ${stage.policies[i].keep}`; break; }
        }
        parts.push(`tail(${label})`);
      }
      return parts.length === 0 ? 'π=1（无采样）' : parts.join(' × ');
    },
  };
}

/** tail 策略里对某个数值字段的阈值，用于把总体切成 π 恒定的段。 */
export function policyThresholds(pipeline, field) {
  const out = new Set();
  for (const stage of pipeline.stages) {
    if (stage.kind !== 'tail') continue;
    for (const p of stage.policies) {
      for (const pred of p.when) if (pred.field === field) out.add(pred.value);
    }
  }
  return out;
}

/** 所有谓词涉及的非数值字段（attrs.*），用于构造属性笛卡尔积。 */
export function attrKeysUsed(pipeline) {
  const out = new Set();
  const add = (preds) => { for (const p of preds) if (p.field.startsWith('attrs.')) out.add(p.field.slice(6)); };
  for (const stage of pipeline.stages) {
    if (stage.kind !== 'tail') continue;
    for (const p of stage.policies) add(p.when);
  }
  return out;
}

/**
 * π 是否在整个声明域上恒定。
 * 判据是「所有 tail 阶段的所有 keep 取值都相等」—— 只要出现两个不同的 keep，
 * 就一定存在两条轨迹的 π 不同（谓词覆盖域可能为空，但那是另一回事，由 strata 显式展示）。
 */
export function piIsConstant(pipeline) {
  const keeps = new Set();
  for (const stage of pipeline.stages) {
    if (stage.kind !== 'tail') continue;
    keeps.add(stage.defaultKeep);
    for (const p of stage.policies) keeps.add(p.keep);
  }
  return keeps.size <= 1;
}

export function assertFinitePi(pi, where) {
  if (!Number.isFinite(pi) || pi < 0 || pi > 1) {
    throw new SpecError(`采样概率非法（${pi}）`, where);
  }
  return pi;
}
