// L6：渲染层。依赖 verdict + errors。
//
// 列宽一律按显示宽度算（CJK 记 2），不手写空格数 ——
// 手写列宽在中文表头下必然错位，错位后两列会粘成一个看着像新值的字符串。

import { VERDICTS } from './errors.mjs';
import { RULES, ruleOf } from './verdict.mjs';

const WIDE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/;

export function displayWidth(s) {
  let w = 0;
  for (const ch of String(s)) w += WIDE.test(ch) ? 2 : 1;
  return w;
}

export function pad(s, width, align = 'left') {
  const str = String(s);
  const fill = Math.max(0, width - displayWidth(str));
  if (align === 'right') return ' '.repeat(fill) + str;
  return str + ' '.repeat(fill);
}

export function table(headers, rows, aligns = []) {
  const widths = headers.map((h, i) => Math.max(displayWidth(h), ...rows.map((r) => displayWidth(r[i] ?? ''))));
  const lines = [];
  lines.push(headers.map((h, i) => pad(h, widths[i], aligns[i] ?? 'left')).join('  ').trimEnd());
  lines.push(widths.map((w) => '─'.repeat(w)).join('  '));
  for (const r of rows) {
    lines.push(r.map((c, i) => pad(c ?? '', widths[i], aligns[i] ?? 'left')).join('  ').trimEnd());
  }
  return lines.join('\n');
}

function fmtInt(x) {
  if (x === null || x === undefined || !Number.isFinite(x)) return '—';
  return Math.round(x).toLocaleString('en-US');
}

function fmtRatio(x) {
  if (x === null || x === undefined || !Number.isFinite(x)) return '—';
  if (x !== 0 && Math.abs(x) < 0.01) return `${(x * 100).toFixed(4)}%`;
  return `${(x * 100).toFixed(2)}%`;
}

export function formatFactor(x) {
  if (x === null || x === undefined || !Number.isFinite(x)) return '—';
  return `${x.toFixed(2)}×`;
}

function fmtMs(x) {
  if (x === null || x === undefined || !Number.isFinite(x)) return '—';
  return x >= 100 ? `${x.toFixed(1)}` : `${x.toFixed(3)}`;
}

export function formatValue(kind, x) {
  if (kind === 'count') return fmtInt(x);
  if (kind === 'ratio') return fmtRatio(x);
  if (kind === 'quantile') return fmtMs(x);
  if (kind === 'distinct') return fmtInt(x);
  if (kind === 'sum') return fmtInt(x);
  return fmtMs(x);
}

function verdictLabel(v) {
  switch (v) {
    case VERDICTS.EXACT: return 'exact';
    case VERDICTS.CONSISTENT: return 'consistent';
    case VERDICTS.BIASED: return 'BIASED';
    case VERDICTS.UNKNOWN: return 'UNKNOWN';
    default: return String(v);
  }
}

export function renderCheck(report) {
  const out = [];
  out.push(`sampleproof ${report.version} — 采样后的指标还能不能信`);
  out.push('');
  out.push(`管线   ${report.pipeline.name}（${report.pipeline.stages}）`);
  out.push(`总体   ${report.population}`);
  out.push(`采样   假定速率 ${report.sampler.assumedRate.toFixed(4)} · 平均 π ${report.sampler.ePi.toFixed(4)} · `
    + `π 恒定=${report.sampler.piConstant ? '是' : '否'} · 轨迹完整=${report.sampler.traceIncomplete ? '否' : '是'}`);
  out.push(report.sim.skipped
    ? `模拟   未运行（span 级采样：v0.1 不建模 span 数分布，数字列一律留空）· seed=${report.sim.seed}`
    : `模拟   ${fmtInt(report.sim.samples)} 条轨迹（保留 ${fmtInt(report.sim.sampled)}）· seed=${report.sim.seed}`);
  out.push('');

  const rows = report.results.map((r) => [
    r.name,
    verdictLabel(r.verdict),
    r.rules.join(','),
    formatValue(r.kind, r.truth),
    formatValue(r.kind, r.shown),
    formatFactor(r.shownFactor),
    r.shownSe === null || r.shownSe === undefined ? '—' : `±${(r.shownSe * 100).toFixed(1)}%`,
    r.declaredCorrection === 'horvitz-thompson' ? '逐条 HT 加权（已生效）' : r.correctionLabel,
  ]);
  out.push(table(
    ['指标', '判定', '规则', '真实值', '看板值', '偏差', '噪声', '修正'],
    rows,
    ['left', 'left', 'left', 'right', 'right', 'right', 'right', 'left'],
  ));

  const lowHits = report.results.filter((r) => r.hits !== null && r.hits !== undefined && r.hits < 200);
  if (lowHits.length > 0) {
    out.push('');
    out.push('注意');
    out.push(`  ${lowHits.map((r) => `${r.name}（${r.hits} 条命中）`).join('、')} 在保留样本里事件太少，`);
    out.push('  偏差列里大部分是抽样噪声，应结合噪声列一起读；要压噪声就加 --samples。');
  }

  const interesting = report.results.filter((r) => r.verdict !== VERDICTS.EXACT);
  if (interesting.length > 0) {
    out.push('');
    out.push('为什么');
    const seenNotes = new Set();
    for (const r of interesting) {
      out.push(`  ${r.name}  [${r.rules.join(',')}] ${ruleOf(r.rules[0]).title}`);
      if (r.mobius) {
        out.push(`    二段结构：分子侧 keep=${r.mobius.kNum}，其余 keep=${r.mobius.kRest}`);
        out.push(`    ${r.correctionLabel}：把观测值代进去才是真值，除以固定倍数不行`);
      }
      if (r.proof.startsWith('monotone-pi')) {
        out.push(`    方向可证：π 随取值 ${r.proof.endsWith('up') ? '单调不减' : '单调不增'} ⇒ 分位数只会${r.proof.endsWith('up') ? '偏高' : '偏低'}`);
      }
      if (r.declaredCorrection === 'global-rate' && r.ht !== null && r.kind !== 'distinct'
        && r.factor !== null && Math.abs(r.factor - 1) > 0.05) {
        out.push(`    逐条 HT 加权得到 ${formatValue(r.kind, r.ht)}（${formatFactor(r.htFactor)}）—— 这是正确修法`);
      }
      if (r.declaredCorrection === 'horvitz-thompson' && r.naive !== null && r.kind !== 'distinct') {
        const cost = r.biasFactor === null ? 0 : Math.abs(r.biasFactor - 1);
        out.push(cost > 0.05
          ? `    按全局速率乘 1/${report.sampler.assumedRate} 会得到 ${formatValue(r.kind, r.naive)}（${formatFactor(r.biasFactor)}）—— 这就是不做 HT 的代价`
          : `    这个指标上不做 HT 也几乎无偏（${formatFactor(r.biasFactor)}）：π 与它的取值不相关，HT 只是保险`);
      }
      if (r.ci) {
        out.push(`    保留样本上算出的分位数（${fmtInt(r.ci.n)} 个样本）近似 95% 区间 `
          + `[${fmtMs(r.ci.lo)}, ${fmtMs(r.ci.hi)}] —— 这是「这个观测值本身有多不稳」，不是真值的区间`);
      }
      for (const n of r.notes) {
        if (seenNotes.has(n)) continue;
        seenNotes.add(n);
        out.push(`    · ${n}`);
      }
      if (r.hits !== null && r.hits !== undefined && r.hits < 200) {
        out.push(`    · 保留样本里只有 ${fmtInt(r.hits)} 条命中 —— 这一次观测的噪声本身就有 `
          + `${r.se === null ? '—' : `±${(r.se * 100).toFixed(1)}%`}，偏差里大部分是噪声，不是系统性错误`);
      }
      if (r.crossCheck && r.crossCheck.reason === 'factor-mismatch') {
        out.push(`    · 代数预测 ${formatFactor(r.crossCheck.expected)}，模拟观测 ${formatFactor(r.crossCheck.observed)}，`
          + `容差 ${(r.crossCheck.tol * 100).toFixed(1)}% —— 不一致，弃权`);
      }
    }
  }

  out.push('');
  // 结论标签描述「报告里最坏的判定」，退出码描述「门禁是否阻断」。
  // 两者可以不一致（--fail-on biased 时 unknown 不阻断），但必须当场说清为什么。
  const gate = report.exitCode === 0 && report.headline !== '可用'
    ? `（--fail-on ${report.failOn}：这类判定不阻断）` : '';
  out.push(`结论   ${report.headline} · exact ${report.summary.counts.exact} / `
    + `consistent ${report.summary.counts.consistent} / biased ${report.summary.counts.biased} / `
    + `unknown ${report.summary.counts.unknown} · 退出码 ${report.exitCode}${gate}`);
  return out.join('\n');
}

export function renderExplain(info) {
  const out = [];
  out.push(`sampleproof ${info.version} — 采样链逐阶段展开`);
  out.push('');
  out.push(`管线 ${info.name}（${info.stages}）`);
  out.push('');
  out.push(table(
    ['阶段', '类型', '保留概率', '说明'],
    info.rows,
    ['right', 'left', 'right', 'left'],
  ));
  out.push('');
  out.push(`假定速率 ${info.assumedRate.toFixed(6)} · 总体平均 π ${info.ePi.toFixed(6)} · `
    + `相对差 ${((info.assumedRate - info.ePi) / info.ePi * 100).toFixed(2)}%`);
  out.push(`π 恒定=${info.piConstant ? '是' : '否'} · 轨迹完整=${info.traceIncomplete ? '否（含 span 级采样）' : '是'}`);
  if (info.monotone.length > 0) {
    out.push('');
    out.push('π 对时长单调性');
    for (const m of info.monotone) out.push(`  ${m}`);
  }
  return out.join('\n');
}

export function renderStrata(rows, meta) {
  const out = [];
  out.push(`sampleproof ${meta.version} — 分层：每一层的权重、采样概率与贡献`);
  out.push('');
  out.push(`共 ${rows.length} 层 · 平均 π ${meta.ePi.toFixed(6)} · 假定速率 ${meta.assumedRate.toFixed(6)}`);
  out.push('');
  out.push(table(
    ['权重', 'π', 'π×权重', '状态', '时长段', '属性'],
    rows.map((r) => [
      r.w.toFixed(6),
      r.pi.toFixed(6),
      (r.w * r.pi).toFixed(6),
      String(r.status),
      r.seg,
      r.attrs,
    ]),
    ['right', 'right', 'right', 'right', 'left', 'left'],
  ));
  return out.join('\n');
}

export function renderRules() {
  const out = [];
  out.push(`sampleproof — 规则表（${RULES.length} 条）`);
  out.push('');
  out.push(table(
    ['规则', '级别', '标题', '含义'],
    RULES.map((r) => [r.code, r.level, r.title, r.hint]),
    ['left', 'left', 'left', 'left'],
  ));
  return out.join('\n');
}

export function renderJson(obj) {
  return JSON.stringify(obj, null, 2);
}
