import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { displayWidth, pad, table, renderCheck, renderExplain, renderRules, renderStrata, renderJson } from '../src/report.mjs';
import { RULES } from '../src/verdict.mjs';

const BIN = fileURLToPath(new URL('../bin/sampleproof.mjs', import.meta.url));
const FIX = fileURLToPath(new URL('../examples/fixtures/', import.meta.url));

function run(args) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
}

/** 真的跑一遍 CLI 拿 JSON，再喂给渲染层 —— 渲染层与生产者共用同一份结构。 */
function realReport() {
  const r = run(['check', `${FIX}pipeline-tail.json`, `${FIX}metrics.json`, '--population', `${FIX}population.json`, '--json']);
  assert.equal(r.status, 1, r.stderr);
  return JSON.parse(r.stdout);
}

test('displayWidth：CJK 记 2，ASCII 记 1，混排相加', () => {
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('指标'), 4);
  assert.equal(displayWidth('p95延迟'), 7); // 'p95' 3 + '延迟' 4
});

test('displayWidth 对全角标点与半角标点区分对待', () => {
  assert.equal(displayWidth('（'), 2);
  assert.equal(displayWidth('('), 1);
  assert.equal(displayWidth('─'), 1); // 制表符按半角算，表格分隔线才不会歪
  assert.equal(displayWidth(''), 0);
});

test('pad 按显示宽度补齐，右对齐也一样', () => {
  assert.equal(pad('ab', 4), 'ab  ');
  assert.equal(pad('指标', 6), '指标  ');
  assert.equal(pad('ab', 4, 'right'), '  ab');
  assert.equal(pad('指标', 6, 'right'), '  指标');
  assert.equal(pad('abcd', 2), 'abcd'); // 超宽不截断
});

test('table 的每一行显示宽度都相同（列不对齐就是两个值粘成一个）', () => {
  const t = table(
    ['指标', '判定', '值'],
    [['request_count', 'exact', '200,000'], ['p95', 'consistent', '732.8'], ['错误率', 'BIASED', '1.20%']],
    ['left', 'left', 'right'],
  );
  const lines = t.split('\n');
  const widths = lines.map((l) => displayWidth(l.replace(/\s+$/, '')));
  // 分隔线整行都是 ─，宽度必须与表头一致
  assert.equal(widths[1], widths[0], `分隔线宽度 ${widths[1]} 与表头 ${widths[0]} 不一致`);
  for (let i = 2; i < lines.length; i += 1) {
    assert.equal(widths[i], widths[0], `第 ${i} 行宽度 ${widths[i]} 与表头 ${widths[0]} 不一致：${JSON.stringify(lines[i])}`);
  }
});

test('table 不会把两列粘成一个看着像新值的字符串', () => {
  // 曾经手写列宽时 '1.20%' 与 '无标量修正' 粘成 '1.20%无标量修正'，看起来像一个新指标。
  const t = table(['值', '修正'], [['1.20%', '无标量修正']]);
  const row = t.split('\n')[2];
  assert.ok(/1\.20%\s+无标量修正/.test(row), `两列之间没有分隔：${JSON.stringify(row)}`);
});

test('renderCheck 的结论行与退出码同源', () => {
  const report = realReport();
  const text = renderCheck(report);
  const line = text.split('\n').find((l) => l.startsWith('结论'));
  assert.ok(line, '缺少结论行');
  assert.match(line, new RegExp(`退出码 ${report.exitCode}`));
  assert.match(line, new RegExp(`biased ${report.summary.counts.biased}`));
  // 结论标签必须由 counts 推出，不能是另一套话术
  const expected = report.summary.counts.biased > 0 ? '有偏'
    : report.summary.counts.unknown > 0 ? '证据不足' : '可用';
  assert.ok(line.startsWith(`结论   ${expected}`), `结论行是 ${line}，按 counts 应为 ${expected}`);
});

test('renderCheck 的表格列数与表头一致', () => {
  const text = renderCheck(realReport());
  const header = text.split('\n').find((l) => l.startsWith('指标'));
  const sep = text.split('\n')[text.split('\n').indexOf(header) + 1];
  assert.equal(sep.split('  ').length, 8, '表头应有 8 列');
});

test('renderCheck 对 span 弃权的报告不留任何假数字', () => {
  const r = run(['check', `${FIX}pipeline-span.json`, `${FIX}metrics.json`, '--population', `${FIX}population.json`, '--json']);
  const report = JSON.parse(r.stdout);
  const text = renderCheck(report);
  assert.match(text, /模拟   未运行/);
  for (const row of report.results) {
    assert.equal(row.truth, null, `${row.name} 在弃权时不该有真值`);
  }
  // 四个数字列（真实值/看板值/偏差/噪声）必须全是占位符
  const body = text.split('\n').filter((l) => /^(request_count|error_count|error_rate|avg_latency_ms|p95_latency_ms|tenant_cardinality)\s/.test(l));
  assert.equal(body.length, 6);
  for (const l of body) {
    const cols = l.split(/\s{2,}/);
    assert.equal(cols.length, 8, `列数不对：${l}`);
    for (let i = 3; i <= 6; i += 1) assert.equal(cols[i], '—', `第 ${i + 1} 列不是占位符：${l}`);
  }
});

test('renderCheck 的「为什么」段只讲非 exact 的指标', () => {
  const report = realReport();
  const text = renderCheck(report);
  const why = text.slice(text.indexOf('为什么'));
  for (const r of report.results.filter((x) => x.verdict === 'exact')) {
    assert.ok(!why.includes(`${r.name}  [`), `exact 指标 ${r.name} 不该出现在「为什么」里`);
  }
});

test('renderRules 列出全部 13 条规则，一条不少', () => {
  const text = renderRules();
  for (const r of RULES) {
    assert.ok(text.includes(r.code), `规则表缺少 ${r.code}`);
    assert.ok(text.includes(r.title), `规则表缺少 ${r.code} 的标题`);
  }
  assert.match(text, /规则表（13 条）/);
});

test('renderExplain 的表里每行都有阶段类型', () => {
  const r = run(['explain', `${FIX}pipeline-tail.json`, '--population', `${FIX}population.json`, '--json']);
  const info = JSON.parse(r.stdout);
  const text = renderExplain(info);
  assert.match(text, /管线 tail-keeps-errors-and-slow/);
  const stageRows = text.split('\n').filter((l) => /^\s*\d+\s+(head|tail|span)\s/.test(l));
  assert.equal(stageRows.length, info.rows.length, `阶段表行数 ${stageRows.length} 与数据 ${info.rows.length} 不一致`);
});

test('renderStrata 的表头列数与数据一致', () => {
  const r = run(['strata', `${FIX}pipeline-tail.json`, '--population', `${FIX}population.json`, '--json']);
  const data = JSON.parse(r.stdout);
  const text = renderStrata(data.rows, data);
  const lines = text.split('\n');
  const hi = lines.findIndex((l) => l.trim().startsWith('权重'));
  assert.ok(hi > 0);
  assert.match(lines[hi + 1], /^[─\s]+$/, '表头下一行应当是分隔线');
  for (let i = hi + 2; i < lines.length; i += 1) {
    assert.equal(lines[i].split(/\s{2,}/).length, 6, `第 ${i} 行列数不对：${lines[i]}`);
  }
});

test('renderJson 输出可被 JSON.parse 且保留 null（不把 null 变成 0）', () => {
  const obj = { a: null, b: 0, c: [1, null] };
  assert.deepEqual(JSON.parse(renderJson(obj)), obj);
});
