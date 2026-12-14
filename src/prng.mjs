// L0 叶子模块：确定性伪随机数。不 import 任何内部模块。
//
// 为什么不用 Math.random：报告要能逐字节复现（同一 seed 两次运行输出必须相同），
// 否则「代数层与模拟层不一致」这条判据会被随机性污染成偶发弃权。

/** mulberry32：32 位状态，周期 2^32，足够做蒙特卡洛；实现只有 6 行，便于审计。 */
export function makeRng(seed) {
  let a = (seed >>> 0) || 0x9e3779b9;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 按权重抽一个下标。权重和为 0 时抛错，不静默返回 0（那会伪造出一个分布）。 */
export function pickWeighted(rng, weights) {
  let total = 0;
  for (const w of weights) total += w;
  if (!(total > 0)) throw new Error('pickWeighted: 权重和必须为正');
  let u = rng() * total;
  for (let i = 0; i < weights.length; i += 1) {
    u -= weights[i];
    if (u < 0) return i;
  }
  return weights.length - 1;
}
