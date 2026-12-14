// 压测：并发跑同一份输入，看输出是否逐字节一致。
//
// 为什么需要这个：模拟层是确定性的（同 seed），但只要有任何一处共享可变状态
// （模块级缓存、全局计数器、就地排序的数组被复用），并发下就会抖。
// 抖出来的表现是「同样的输入两次跑出不同的数」—— 那种 bug 在单线程测试里永远看不见。

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = `${ROOT}bin/sampleproof.mjs`;
const FIX = 'examples/fixtures';

const CONCURRENCY = 4;
const ROUNDS = 3;

function runOnce(args) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [BIN, ...args], { cwd: ROOT });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, out, err, ms: Date.now() - started }));
  });
}

const sha = (s) => createHash('sha256').update(s).digest('hex');

const CASES = [
  { id: 'uniform', args: ['check', `${FIX}/pipeline-uniform.json`, `${FIX}/metrics.json`, '--population', `${FIX}/population.json`], expect: 3 },
  { id: 'tail', args: ['check', `${FIX}/pipeline-tail.json`, `${FIX}/metrics.json`, '--population', `${FIX}/population.json`], expect: 1 },
  { id: 'errors-only-ht', args: ['check', `${FIX}/pipeline-errors-only.json`, `${FIX}/metrics-ht.json`, '--population', `${FIX}/population.json`], expect: 0 },
  { id: 'span', args: ['check', `${FIX}/pipeline-span.json`, `${FIX}/metrics.json`, '--population', `${FIX}/population.json`], expect: 3 },
  { id: 'otel', args: ['check', `${FIX}/pipeline-otel.json`, `${FIX}/metrics.json`, '--population', `${FIX}/population.json`], expect: 1 },
];

const rows = [];
let failures = 0;

// ---------- 第一段：并发 × 轮次 ----------
for (const c of CASES) {
  const all = [];
  const t0 = Date.now();
  for (let r = 0; r < ROUNDS; r += 1) {
    const batch = await Promise.all(Array.from({ length: CONCURRENCY }, () => runOnce(c.args)));
    all.push(...batch);
  }
  const wall = Date.now() - t0;
  const digests = new Set(all.map((r) => sha(r.out)));
  const codes = new Set(all.map((r) => r.code));
  const ok = digests.size === 1 && codes.size === 1 && [...codes][0] === c.expect;
  if (!ok) failures += 1;
  rows.push([
    c.id,
    `${CONCURRENCY}×${ROUNDS}`,
    String(all.length),
    `${(wall / all.length).toFixed(0)}ms`,
    [...codes].join(','),
    digests.size === 1 ? digests.values().next().value.slice(0, 12) : `${digests.size} 种输出`,
    ok ? 'ok' : 'FAIL',
  ]);
}

// ---------- 第二段：每份夹具单独 × 3 轮（含 explain / strata / rules / fit） ----------
const extra = [];
// 只跑管线夹具：把 metrics.json 当管线喂进去会得到退出码 2 和空 stdout，
// 那样「输出一致」是真空通过 —— 哈希一样是因为两边都空。
const pipelines = readdirSync(`${ROOT}${FIX}`).filter((x) => /^pipeline-.*\.json$/.test(x));
for (const f of pipelines) {
  const args = ['check', `${FIX}/${f}`, `${FIX}/metrics.json`, '--population', `${FIX}/population.json`, '--json'];
  const outs = [];
  for (let i = 0; i < 3; i += 1) outs.push(await runOnce(args));
  const digests = new Set(outs.map((o) => sha(o.out)));
  const codes = new Set(outs.map((o) => o.code));
  const code = codes.values().next().value;
  // 退出码 2 说明参数/规格错了，那种情况下「输出一致」没有意义
  const ok = digests.size === 1 && codes.size === 1 && code !== 2 && outs[0].out.length > 0;
  if (!ok) failures += 1;
  extra.push([f, String(code), digests.size === 1 ? digests.values().next().value.slice(0, 12) : `${digests.size} 种`, ok ? 'ok' : 'FAIL']);
}

// ---------- 第三段：描述型子命令必须稳定且退出 0 ----------
const MISC = [
  ['explain', ['explain', `${FIX}/pipeline-tail.json`, '--population', `${FIX}/population.json`]],
  ['strata', ['strata', `${FIX}/pipeline-tail.json`, '--population', `${FIX}/population.json`, '--limit', '20']],
  ['rules', ['rules']],
  ['fit', ['fit', '--p50', '120', '--p95', '900', '--error-rate', '0.012']],
  ['version', ['version']],
];
const miscRows = [];
for (const [id, args] of MISC) {
  const outs = [];
  for (let i = 0; i < 3; i += 1) outs.push(await runOnce(args));
  const digests = new Set(outs.map((o) => sha(o.out)));
  const codes = new Set(outs.map((o) => o.code));
  const ok = digests.size === 1 && codes.size === 1 && [...codes][0] === 0;
  if (!ok) failures += 1;
  miscRows.push([id, [...codes].join(','), digests.size === 1 ? '1 种' : `${digests.size} 种`, ok ? 'ok' : 'FAIL']);
}

// ---------- 打印 ----------
const width = (s) => [...String(s)].reduce((a, ch) => a + (/[\u4E00-\u9FFF\uFF00-\uFF60]/.test(ch) ? 2 : 1), 0);
const pad = (s, w) => String(s) + ' '.repeat(Math.max(0, w - width(s)));
function printTable(title, headers, data, aligns = []) {
  const widths = headers.map((h, i) => Math.max(width(h), ...data.map((r) => width(r[i] ?? ''))));
  const line = (cells) => cells.map((c, i) => (aligns[i] === 'right'
    ? ' '.repeat(Math.max(0, widths[i] - width(c))) + c
    : c + ' '.repeat(Math.max(0, widths[i] - width(c))))).join('  ');
  console.log(title);
  console.log(line(headers));
  console.log(widths.map((w) => '─'.repeat(w)).join('  '));
  for (const r of data) console.log(line(r));
  console.log('');
}

console.log('压测 — 并发与重复运行下输出必须逐字节一致');
console.log('');
printTable(
  '第一段：同一输入 4 并发 × 3 轮',
  ['管线', '并发×轮', '次数', '均耗时', '退出码', '输出哈希', '结果'],
  rows,
  ['left', 'left', 'right', 'right', 'right', 'left', 'left'],
);
printTable(
  '第二段：每份夹具 3 轮（--json）',
  ['夹具', '退出码', '输出哈希', '结果'],
  extra,
  ['left', 'right', 'left', 'left'],
);
printTable(
  '第三段：描述型子命令 3 轮',
  ['子命令', '退出码', '输出种类', '结果'],
  miscRows,
  ['left', 'right', 'left', 'left'],
);

const total = rows.length * CONCURRENCY * ROUNDS + extra.length * 3 + miscRows.length * 3;
console.log(`${total} 次运行 · 失败 ${failures} 项`);
if (failures > 0) console.log('并发下输出不一致 —— 有共享可变状态，或模拟层不是确定性的。');

process.exitCode = failures === 0 ? 0 : 1;
