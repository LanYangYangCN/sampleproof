// 变异测试：把源码改坏，看测试有没有红，并断言「红在预期的那一条」。
//
// 两个纪律：
// 1. 先跑基线，基线不绿就不许变异（否则「红了」说明不了任何事）。
// 2. 会改写源码的脚本必须有互斥锁 + 启动快照 + 退出前逐字节比对 —— 光靠 finally 不够，
//    Ctrl-C 或崩溃时 finally 也可能不执行，留下一个改坏的文件比没跑过更糟。

import { readFileSync, writeFileSync, existsSync, unlinkSync, mkdirSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LOCK = `${ROOT}.mutate.lock`;

const MUTATIONS = [
  {
    id: 'M01-verdict-quantile-exact',
    file: 'src/verdict.mjs',
    from: "  if (kind === 'quantile') return { verdict: VERDICTS.CONSISTENT, codes: [...codes, 'SP010'] };",
    to: "  if (kind === 'quantile') return { verdict: VERDICTS.EXACT, codes: [...codes, 'SP010'] };",
    test: 'test/verdict.test.mjs',
    expect: /π 恒定：count\/avg 判 exact/,
    why: '分位数的 consistent 被改成 exact —— 有限样本误差被说成「精确」',
  },
  {
    id: 'M02-verdict-crosscheck-ignores-ht',
    file: 'src/verdict.mjs',
    from: "  const useHt = correction === 'horvitz-thompson';",
    to: '  const useHt = false;',
    test: 'test/verdict.test.mjs',
    expect: /声明 HT 的指标拿 HT 的观测去互证/,
    why: '互证时永远拿 naive 的观测 —— 这是本项目历史上最贵的 bug',
  },
  {
    id: 'M03-verdict-truthcheck-blind',
    file: 'src/verdict.mjs',
    from: '  const ok = Math.abs(observed - 1) <= tol;\n  return { ok, observed, tol, reason: ok ? \'match\' : \'truth-mismatch\' };',
    to: '  const ok = true;\n  return { ok, observed, tol, reason: ok ? \'match\' : \'truth-mismatch\' };',
    test: 'test/verdict.test.mjs',
    expect: /闭式真值与经验真值打架/,
    why: '第三条互证变成只产绿灯的机器',
  },
  {
    id: 'M04-verdict-sp002-false-positive',
    file: 'src/verdict.mjs',
    from: '    && SCALE_DEPENDENT.has(kind) && metric.correction === \'global-rate\';',
    to: '    ;',
    test: 'test/verdict.test.mjs',
    expect: /SP002 不对均值/,
    why: 'SP002 对不乘假定速率的聚合误报（曾经真的发生过）',
  },
  {
    id: 'M05-algebra-mobius-numerator',
    file: 'src/algebra.mjs',
    from: '  const p = (r * kRest) / den;',
    to: '  const p = (r * kNum) / den;',
    test: 'test/algebra.test.mjs',
    expect: /Möbius 反演是观测比率的真逆/,
    why: '反演公式的分子写错一个变量',
  },
  {
    id: 'M06-quadrature-epi-ignores-pi',
    file: 'src/quadrature.mjs',
    from: '  const ePi = cells.reduce((a, c) => a + c.w * c.pi, 0);',
    to: '  const ePi = cells.reduce((a, c) => a + c.w, 0);',
    test: 'test/quadrature.test.mjs',
    expect: /均匀采样下平均 π 就等于 head 速率/,
    why: '平均 π 忘乘 π —— 永远算出 1',
  },
  {
    id: 'M07-spec-assumed-rate-ignores-default',
    file: 'src/spec.mjs',
    from: '    else if (s.kind === \'tail\') r *= s.defaultKeep;',
    to: '    else if (s.kind === \'tail\') r *= 1;',
    test: 'test/spec.test.mjs',
    expect: /defaultAssumedRate/,
    why: '假定速率忽略 tail 的 default.keep —— 差一个数量级',
  },
  {
    id: 'M08-errors-exit-unknown-zero',
    file: 'src/errors.mjs',
    from: '  UNKNOWN: 3,',
    to: '  UNKNOWN: 0,',
    test: 'test/errors.test.mjs',
    expect: /退出码取值固定/,
    why: '弃权退出码改成 0 —— 「算不出来」被折叠成「没问题」',
  },
  {
    id: 'M09-report-width-no-cjk',
    file: 'src/report.mjs',
    from: '  for (const ch of String(s)) w += WIDE.test(ch) ? 2 : 1;',
    to: '  for (const ch of String(s)) w += 1;',
    test: 'test/report.test.mjs',
    expect: /displayWidth：CJK/,
    why: 'CJK 按 1 格算 —— 中文表格必然错位',
  },
  {
    id: 'M10-prob-pi-overwrites-head',
    file: 'src/prob.mjs',
    from: '      p *= k;',
    to: '      p = k;',
    test: 'test/spec.test.mjs',
    expect: /compileSampler 的 π/,
    why: 'tail 的 keep 覆盖 head 的乘积而不是相乘',
  },
  {
    id: 'M11-simulate-quantile-stepwise',
    file: 'src/simulate.mjs',
    from: '      return pairs[i - 1].v + (pairs[i].v - pairs[i - 1].v) * frac;',
    to: '      return pairs[i - 1].v;',
    test: 'test/simulate.test.mjs',
    expect: /加权分位数是中点定义/,
    why: '加权分位数退回阶梯定义 —— 均匀采样下 HT 与 naive 不再一致',
  },
  {
    id: 'M12-population-segmentprob-no-lower',
    file: 'src/population.mjs',
    from: '  return Math.max(0, fHi - fLo);',
    to: '  return Math.max(0, fHi);',
    test: 'test/population.test.mjs',
    expect: /segmentProb 在任意分割上求和为 1/,
    why: '段概率忘减下界 —— 分段求和大于 1',
  },
  {
    id: 'M13-cli-biased-exit-ok',
    file: 'src/cli.mjs',
    from: '  if (summary.counts.biased > 0) return EXIT.BIASED;',
    to: '  if (summary.counts.biased > 0) return EXIT.OK;',
    test: 'test/cli.test.mjs',
    expect: /tail 采样保留错误与慢请求/,
    why: '有偏却退出 0 —— 门禁形同虚设',
  },
  {
    id: 'M14-expr-count-accepts-field',
    file: 'src/expr.mjs',
    from: "    checkKeys(raw, ['kind', 'where'], path);",
    to: "    checkKeys(raw, ['kind', 'where', 'field'], path);",
    test: 'test/expr.test.mjs',
    expect: /未知字段直接报错/,
    why: 'count 带 field 被静默忽略 —— 用户以为过滤了',
  },
];

// ---------- 互斥锁 ----------
if (existsSync(LOCK)) {
  console.error(`变异测试已在运行（存在 ${LOCK}）。若确认没有别的实例，手动删掉它。`);
  process.exit(2);
}
mkdirSync(ROOT, { recursive: true });
writeFileSync(LOCK, String(process.pid));

const FILES = [...new Set(MUTATIONS.map((m) => m.file))];
const snapshot = new Map(FILES.map((f) => [f, readFileSync(`${ROOT}${f}`)]));
const digest = (buf) => createHash('sha256').update(buf).digest('hex');

function restoreAll() {
  for (const [f, buf] of snapshot) writeFileSync(`${ROOT}${f}`, buf);
}

function cleanup(code) {
  restoreAll();
  for (const f of FILES) {
    const now = readFileSync(`${ROOT}${f}`);
    if (digest(now) !== digest(snapshot.get(f))) {
      console.error(`严重：${f} 没能还原到启动快照！`);
      process.exit(9);
    }
  }
  if (existsSync(LOCK)) unlinkSync(LOCK);
  process.exit(code);
}

process.on('SIGINT', () => cleanup(130));
process.on('SIGTERM', () => cleanup(143));
process.on('uncaughtException', (err) => {
  console.error('未捕获异常：', err.message);
  cleanup(9);
});

// ---------- 跑测试 ----------
function runTest(file) {
  const env = { ...process.env };
  // 测试里 spawn 测试运行器时必须清掉 NODE_TEST_CONTEXT，否则子进程会静默返回 0。
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--test', file], { cwd: ROOT, encoding: 'utf8', env });
  const failing = [...(r.stdout ?? '').matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1].trim());
  return { status: r.status, failing, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

// ---------- 基线 ----------
// 基线只跑「变异涉及的」测试文件 —— 但屏幕上必须写清分母，否则「基线 10 个文件全绿」
// 会被读成「全部测试都绿了」，而实际 test/ 下有 11 个文件（layers.test.mjs 没有对应变异）。
const totalTestFiles = readdirSync(`${ROOT}test`).filter((f) => f.endsWith('.test.mjs')).length;
const baselineFiles = [...new Set(MUTATIONS.map((m) => m.test))];
const baseline = new Map();
let baselineOk = true;
for (const f of baselineFiles) {
  const r = runTest(f);
  baseline.set(f, r);
  if (r.status !== 0) {
    baselineOk = false;
    console.error(`基线不绿：${f} 退出码 ${r.status}`);
    console.error(r.stdout.split('\n').filter((l) => /^not ok/.test(l)).join('\n'));
  }
}
if (!baselineOk) {
  console.error('\n基线不绿就不许变异 —— 「红了」说明不了任何事。');
  cleanup(1);
}

// ---------- 逐条变异 ----------
const rows = [];
let caught = 0;
for (const m of MUTATIONS) {
  const path = `${ROOT}${m.file}`;
  const original = readFileSync(path, 'utf8');
  const count = original.split(m.from).length - 1;
  if (count !== 1) {
    rows.push([m.id, 'BAD-PATTERN', `原文出现 ${count} 次，应为 1 次`]);
    writeFileSync(path, original);
    continue;
  }
  writeFileSync(path, original.replace(m.from, m.to));
  const r = runTest(m.test);
  writeFileSync(path, original);

  if (r.status === 0) {
    rows.push([m.id, 'SURVIVED', m.why]);
  } else {
    const hit = r.failing.find((name) => m.expect.test(name));
    if (hit) {
      caught += 1;
      rows.push([m.id, 'caught', hit.slice(0, 46)]);
    } else {
      rows.push([m.id, 'WRONG-TEST', `红了但不在预期用例：${r.failing[0] ?? '(无)'}`]);
    }
  }
}

// ---------- 报告 ----------
const width = (s) => [...String(s)].reduce((a, ch) => a + (/[\u4E00-\u9FFF\uFF00-\uFF60]/.test(ch) ? 2 : 1), 0);
const pad = (s, w) => String(s) + ' '.repeat(Math.max(0, w - width(s)));
const w0 = Math.max(...rows.map((r) => width(r[0]))) + 2;
const w1 = 12;
console.log('变异测试 — 基线绿 + 每条变异都被预期的用例抓住');
console.log('');
console.log(`${pad('变异', w0)}${pad('结果', w1)}说明 / 抓它的用例`);
console.log(`${'─'.repeat(w0 + w1 + 40)}`);
for (const r of rows) console.log(`${pad(r[0], w0)}${pad(r[1], w1)}${r[2]}`);
console.log('');
const bad = rows.filter((r) => r[1] !== 'caught').length;
console.log(`基线 ${baselineFiles.length}/${totalTestFiles} 个测试文件全绿（变异涉及的）· 变异 ${MUTATIONS.length} 条 · 被抓住 ${caught} 条 · 异常 ${bad} 条`);
console.log(`源码已还原，${FILES.length} 个文件的 SHA-256 与启动快照逐字节一致`);

cleanup(bad === 0 ? 0 : 1);
