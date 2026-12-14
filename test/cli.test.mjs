import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = `${ROOT}bin/sampleproof.mjs`;
const FIX = `${ROOT}examples/fixtures/`;
const VERSION = JSON.parse(readFileSync(`${ROOT}package.json`, 'utf8')).version;

// 入口必须端到端测：直接调 main() 会漏掉「bin 里忘了设 exitCode」这类问题。
function run(args, input) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', input });
}

const check = (pipeline, metrics = 'metrics.json', extra = []) =>
  run(['check', `${FIX}${pipeline}`, `${FIX}${metrics}`, '--population', `${FIX}population.json`, ...extra]);

test('--help 打印用法并以 0 退出', () => {
  const r = run(['--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /用法：/);
  assert.match(r.stdout, /退出码：/);
  assert.match(r.stdout, /0 全部 exact\/consistent/);
});

test('无参数也打印用法（不是静默成功）', () => {
  const r = run([]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /sampleproof \d+\.\d+\.\d+/);
});

test('version 打印 package.json 里的版本', () => {
  const r = run(['version']);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), VERSION);
});

test('rules 列出 13 条并含 SP001..SP013', () => {
  const r = run(['rules']);
  assert.equal(r.status, 0);
  for (let i = 1; i <= 13; i += 1) assert.ok(r.stdout.includes(`SP${String(i).padStart(3, '0')}`));
});

test('均匀采样：只有去重计数不可辨识 ⇒ 退出码 3（证据不足，不是 0）', () => {
  const r = check('pipeline-uniform.json');
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stdout, /结论   证据不足/);
  assert.match(r.stdout, /unknown 1/);
});

test('tail 采样保留错误与慢请求 ⇒ 退出码 1（有偏）', () => {
  const r = check('pipeline-tail.json');
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /结论   有偏/);
  assert.match(r.stdout, /biased 5/);
});

test('span 级采样 ⇒ 全部弃权，退出码 3，且明说模拟没跑', () => {
  const r = check('pipeline-span.json');
  assert.equal(r.status, 3);
  assert.match(r.stdout, /模拟   未运行/);
  assert.match(r.stdout, /unknown 6/);
});

test('声明 HT 修正后同一管线 ⇒ 退出码 0（修法有效）', () => {
  const r = check('pipeline-errors-only.json', 'metrics-ht.json');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /结论   可用/);
  assert.match(r.stdout, /退出码 0/);
});

test('未知选项 ⇒ 退出码 2，错误走 stderr', () => {
  const r = run(['check', 'a.json', '--nope']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /用法错误：未知选项 --nope/);
  assert.equal(r.stdout, '');
});

test('两文件形式缺 --population ⇒ 退出码 2（真值没有来源）', () => {
  const r = run(['check', `${FIX}pipeline-tail.json`, `${FIX}metrics.json`]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /必须给 --population/);
});

test('check 的位置参数个数不对 ⇒ 退出码 2', () => {
  assert.equal(run(['check']).status, 2);
  assert.equal(run(['check', 'a', 'b', 'c']).status, 2);
});

test('非法 JSON ⇒ 退出码 2 且提示是 JSON 问题', () => {
  const r = run(['check', '-', '--population', `${FIX}population.json`], '{not json');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /规格错误：.*不是合法 JSON/);
});

test('未知子命令 ⇒ 退出码 2', () => {
  const r = run(['inspect']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /未知子命令 "inspect"/);
});

test('空指标清单 ⇒ 退出码 3 且报 SP012（空输入不是通过）', () => {
  const r = run(['check', `${FIX}pipeline-uniform.json`, '-', '--population', `${FIX}population.json`], '{"metrics":[]}');
  assert.equal(r.status, 3);
  assert.match(r.stdout, /没有任何指标/);
  assert.match(r.stdout, /SP012/);
});

test('--json 的 exitCode 字段与实际退出码一致', () => {
  for (const [file, expected] of [['pipeline-uniform.json', 3], ['pipeline-tail.json', 1], ['pipeline-span.json', 3]]) {
    const r = check(file, 'metrics.json', ['--json']);
    assert.equal(r.status, expected, `${file} 的退出码`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.exitCode, expected, `${file} 的 JSON exitCode`);
    assert.equal(out.failOn, 'any');
  }
});

test('--fail-on biased：只有 unknown 时不阻断（退出码 0）', () => {
  const r = check('pipeline-uniform.json', 'metrics.json', ['--fail-on', 'biased']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /unknown 1/);
});

test('--fail-on none：有偏也不阻断，但结论行说明为什么是 0', () => {
  const r = check('pipeline-tail.json', 'metrics.json', ['--fail-on', 'none']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /结论   有偏/);
  assert.match(r.stdout, /（--fail-on none：这类判定不阻断）/);
});

test('--fail-on 非法值 ⇒ 退出码 2', () => {
  const r = check('pipeline-tail.json', 'metrics.json', ['--fail-on', 'sometimes']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /只能是 any\|biased\|none/);
});

test('--samples 不能被 24 整除 ⇒ 退出码 2（分 24 批算标准误）', () => {
  const r = check('pipeline-tail.json', 'metrics.json', ['--samples', '1000']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /必须能被 24 整除/);
});

test('同 seed 两次运行逐字节一致（可复现是硬要求）', () => {
  const a = check('pipeline-tail.json');
  const b = check('pipeline-tail.json');
  assert.equal(a.stdout, b.stdout);
});

test('换 seed 会改变数字但不改变判定', () => {
  const a = check('pipeline-tail.json', 'metrics.json', ['--seed', '1']);
  const b = check('pipeline-tail.json', 'metrics.json', ['--seed', '2']);
  assert.notEqual(a.stdout, b.stdout);
  assert.equal(a.status, b.status);
});

test('单文件 bundle 形式（{pipeline, population, metrics}）可用', () => {
  const bundle = JSON.stringify({
    pipeline: JSON.parse(readFileSync(`${FIX}pipeline-tail.json`, 'utf8')),
    population: JSON.parse(readFileSync(`${FIX}population.json`, 'utf8')),
    metrics: JSON.parse(readFileSync(`${FIX}metrics.json`, 'utf8')),
  });
  const r = run(['check', '-'], bundle);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /管线   tail-keeps-errors-and-slow/);
});

test('explain 缺 --population ⇒ 退出码 2（平均 π 依赖总体）', () => {
  const r = run(['explain', `${FIX}pipeline-tail.json`]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /explain 必须给 --population/);
});

test('explain 逐阶段展开 tail 的每个策略与 default', () => {
  const r = run(['explain', `${FIX}pipeline-tail.json`, '--population', `${FIX}population.json`]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /policies\[0\]：status>=500/);
  assert.match(r.stdout, /policies\[1\]：durationMs>=1000/);
  assert.match(r.stdout, /default（first-match 之后剩下的）/);
  assert.match(r.stdout, /π 对时长单调性/);
});

test('strata 列出分层，权重之和为 1', () => {
  const r = run(['strata', `${FIX}pipeline-tail.json`, '--population', `${FIX}population.json`, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.ok(out.rows.length > 0);
  const sum = out.rows.reduce((a, row) => a + row.w, 0);
  assert.ok(Math.abs(sum - 1) < 1e-6, `权重和 ${sum} 不等于 1`);
});

test('fit 缺参数 ⇒ 退出码 2', () => {
  assert.equal(run(['fit']).status, 2);
  assert.equal(run(['fit', '--p50', '120']).status, 2);
});

test('fit 输出的模型能还原输入的 p50/p95（自检）', () => {
  const r = run(['fit', '--p50', '120', '--p95', '900', '--error-rate', '0.012']);
  assert.equal(r.status, 0, r.stderr);
  const spec = JSON.parse(r.stdout);
  assert.equal(spec.durationMs.median, 120);
  // 用同一套公式复算 p95
  const { invNorm } = { invNorm: null };
  assert.ok(spec.durationMs.sigma > 0);
  // 直接交给 CLI 跑一遍，看它自己认不认这个总体
  const r2 = run(['check', `${FIX}pipeline-tail.json`, `${FIX}metrics.json`, '--population', '-'], JSON.stringify(spec));
  assert.equal(r2.status, 1, r2.stderr);
  assert.match(r2.stdout, /p95=900\.0ms/);
});

test('fit 拒绝 p95 <= p50', () => {
  const r = run(['fit', '--p50', '900', '--p95', '120']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /需要 min < p50 < p95/);
});

test('stdout 走管道不丢内容（bin 不用 process.exit）', () => {
  const r = run(['rules']);
  assert.equal(r.status, 0);
  assert.ok(r.stdout.length > 500, `stdout 只有 ${r.stdout.length} 字节，像是被 process.exit 截断`);
  assert.ok(r.stdout.trimEnd().split('\n').length > 15);
});
