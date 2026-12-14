import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const files = readdirSync(SRC).filter((f) => f.endsWith('.mjs')).sort();

// 分层表写在这里，然后被断言 —— 写在 ARCHITECTURE.md 里的那张表如果与代码不一致，
// 这条测试会先红。散文式的分层约定不会有人守。
const LAYER = {
  'errors.mjs': 0,
  'prng.mjs': 0,
  'expr.mjs': 1,
  'spec.mjs': 2,
  'prob.mjs': 2,
  'population.mjs': 2,
  'quadrature.mjs': 3,
  'algebra.mjs': 4,
  'simulate.mjs': 4,
  'verdict.mjs': 5,
  'report.mjs': 6,
  'cli.mjs': 7,
  'index.mjs': 8, // 纯再导出的汇总层，允许依赖任何层
};

const read = (f) => readFileSync(`${SRC}${f}`, 'utf8');

function importsOf(file) {
  const text = read(file);
  const out = [];
  for (const m of text.matchAll(/from\s+'([^']+)'/g)) out.push(m[1]);
  return out;
}

test('src 下的每个文件都在分层表里（新增文件必须先归层）', () => {
  for (const f of files) assert.ok(Object.hasOwn(LAYER, f), `${f} 没有归层，ARCHITECTURE.md 的分层表要同步`);
});

test('依赖只从上层指向下层，不出现反向或同层依赖', () => {
  for (const f of files) {
    if (f === 'index.mjs') continue;
    for (const spec of importsOf(f)) {
      if (!spec.startsWith('./')) continue;
      const target = spec.replace('./', '');
      assert.ok(Object.hasOwn(LAYER, target), `${f} 引用了未归层的 ${target}`);
      assert.ok(
        LAYER[target] < LAYER[f],
        `${f}（L${LAYER[f]}）不能依赖 ${target}（L${LAYER[target]}）：依赖必须严格向下`,
      );
    }
  }
});

test('除 CLI 外没有文件 import node 内置模块（核心逻辑与 IO 解耦）', () => {
  for (const f of files) {
    if (f === 'cli.mjs') continue;
    for (const spec of importsOf(f)) {
      assert.ok(!spec.startsWith('node:'), `${f} 不该直接 import ${spec}`);
    }
  }
  assert.ok(importsOf('cli.mjs').includes('node:fs'), 'cli 需要 node:fs 读文件');
});

test('没有任何第三方依赖（零依赖是硬约束，不是口号）', () => {
  for (const f of files) {
    for (const spec of importsOf(f)) {
      assert.ok(spec.startsWith('./') || spec.startsWith('node:'), `${f} 引入了外部包 ${spec}`);
    }
  }
});

test('每条规则的编码在判定层都有发射点（永不触发的规则比没有规则更糟）', () => {
  const text = read('verdict.mjs');
  for (let i = 1; i <= 13; i += 1) {
    const code = `SP${String(i).padStart(3, '0')}`;
    const hits = [...text.matchAll(new RegExp(`'${code}'`, 'g'))].length;
    // 规则表里定义一次 + 至少一处发射点
    assert.ok(hits >= 2, `${code} 只有 ${hits} 处出现：定义了但没发射`);
  }
});

test('index.mjs 把每个模块的导出都再导出一次（双向核对的基础）', () => {
  const index = read('index.mjs');
  for (const f of files) {
    if (f === 'index.mjs') continue;
    const names = [...read(f).matchAll(/^export (?:async )?(?:function|class|const)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]);
    for (const n of names) {
      assert.ok(
        new RegExp(`\\b${n}\\b`).test(index),
        `${f} 导出的 ${n} 没有出现在 index.mjs 里`,
      );
    }
  }
});

test('index.mjs 里没有重复的导出名（同名两次会让后一个静默覆盖）', () => {
  const names = [...read('index.mjs').matchAll(/\b(?:function|class|const)\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
  const reexported = [...read('index.mjs').matchAll(/export\s*\{([^}]+)\}/g)]
    .flatMap((m) => m[1].split(',').map((x) => x.trim().split(/\s+as\s+/).pop()))
    .filter(Boolean);
  const all = [...names, ...reexported];
  assert.equal(new Set(all).size, all.length, `index.mjs 有重复导出：${all.filter((x, i) => all.indexOf(x) !== i).join(',')}`);
});

test('源码里没有 process.exit（管道场景会丢 stdout）', () => {
  for (const f of files) {
    assert.ok(!/process\.exit\s*\(/.test(read(f)), `${f} 用了 process.exit，应改为 process.exitCode`);
  }
});

test('每个源文件的头部都写了所属层（注释里的 L0..L7 与实际分层一致）', () => {
  for (const f of files) {
    if (f === 'index.mjs') continue;
    const head = read(f).split('\n').slice(0, 3).join('\n');
    const m = head.match(/L(\d)/);
    assert.ok(m, `${f} 头部没有标注层号`);
    assert.equal(Number(m[1]), LAYER[f], `${f} 头部写 L${m[1]}，分层表是 L${LAYER[f]}`);
  }
});

// `npm test` 用的是无参数的 `node --test`（跨平台，不依赖 shell 展开 glob），
// 代价是它会**递归扫全项目**的 *.test.mjs。所以「测试文件只在 test/ 下」是一条
// 必须被守住的结构不变量 —— 本项目真踩过：README 的安装块被原样执行，
// `git clone` 把仓库 clone 进了项目根，于是用例数从 199 静默翻成 398，
// 而所有测试仍然全绿，只是那些数字不再属于这个项目。
test('测试文件只存在于 test/ 下（否则 node --test 会重复跑副本）', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const found = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const p = `${dir}${e.name}`;
      if (e.isDirectory()) walk(`${p}/`);
      else if (e.name.endsWith('.test.mjs')) found.push(p.slice(root.length));
    }
  };
  walk(root);
  const outside = found.filter((p) => !p.startsWith('test/'));
  assert.deepEqual(outside, [], `这些测试文件不在 test/ 下：${outside.join(', ')}`);
});
