// 文档 ↔ 实现对账。12 项，每项独立判据 —— 分开打印才查得出，合成一个「全绿」就看不见了。
//
// 对账的每一处都必须是「两边都有权威来源」：文档里的表、代码里的常量、磁盘上的文件。
// 只在一处出现的东西没法对账，那类一致性只能靠人记 —— 所以这里只查能双向核对的。

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RULES } from '../src/verdict.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(`${ROOT}${p}`, 'utf8');
const pkg = JSON.parse(read('package.json'));
const readme = read('README.md');
const arch = read('ARCHITECTURE.md');

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail: String(detail) });
}

/** 从 markdown 里抽一张表：返回 [{ 列名: 值 }]，跳过表头与分隔线。 */
function tableAfter(text, headerFirstCell) {
  const lines = text.split('\n');
  const hi = lines.findIndex((l) => l.startsWith('|') && l.split('|')[1].trim() === headerFirstCell);
  if (hi < 0) return [];
  const headers = lines[hi].split('|').slice(1, -1).map((s) => s.trim());
  const rows = [];
  for (let i = hi + 2; i < lines.length && lines[i].startsWith('|'); i += 1) {
    const cells = lines[i].split('|').slice(1, -1).map((s) => s.trim());
    if (cells.length !== headers.length) continue;
    rows.push(Object.fromEntries(headers.map((h, k) => [h, cells[k]])));
  }
  return rows;
}

// ---------- 1–5：规则表 ----------
const ruleRows = tableAfter(readme, '规则');
check('1. README 规则表条数', ruleRows.length === RULES.length, `${ruleRows.length} 行 vs RULES ${RULES.length} 条`);

const codesInReadme = ruleRows.map((r) => r['规则']);
check('2. 规则码集合一致', codesInReadme.join(',') === RULES.map((r) => r.code).join(','), codesInReadme.join(','));

const levelBad = RULES.filter((r) => (ruleRows.find((x) => x['规则'] === r.code) ?? {})['级别'] !== r.level);
check('3. 级别逐条一致', levelBad.length === 0, levelBad.map((r) => r.code).join(',') || '全部一致');

const titleBad = RULES.filter((r) => (ruleRows.find((x) => x['规则'] === r.code) ?? {})['标题'] !== r.title);
check('4. 标题逐条一致', titleBad.length === 0, titleBad.map((r) => `${r.code} 期望「${r.title}」`).join('；') || '全部一致');

const hintBad = RULES.filter((r) => (ruleRows.find((x) => x['规则'] === r.code) ?? {})['含义'] !== r.hint);
check('5. 含义逐条一致', hintBad.length === 0, hintBad.map((r) => r.code).join(',') || '全部一致');

// ---------- 6：README 里不能出现未登记的规则码 ----------
const mentioned = [...new Set([...readme.matchAll(/SP\d{3}/g)].map((m) => m[0]))].sort();
const unknown = mentioned.filter((c) => !RULES.some((r) => r.code === c));
check('6. README 无未登记的规则码', unknown.length === 0, unknown.join(',') || `${mentioned.length} 个码全部登记在案`);

// ---------- 7：rules 子命令输出与 RULES 逐条一致 ----------
const rulesOut = spawnSync(process.execPath, [`${ROOT}bin/sampleproof.mjs`, 'rules'], { encoding: 'utf8' });
const missingInCli = RULES.filter((r) => !rulesOut.stdout.includes(r.code) || !rulesOut.stdout.includes(r.title));
check('7. `rules` 命令输出覆盖全部规则', rulesOut.status === 0 && missingInCli.length === 0,
  missingInCli.map((r) => r.code).join(',') || `${RULES.length} 条全部出现`);

// ---------- 8：退出码表 ----------
const exitRows = tableAfter(arch, '码');
const exitCodes = exitRows.map((r) => r['码']);
check('8. ARCHITECTURE 退出码表含 0/1/2/3', ['0', '1', '2', '3'].every((c) => exitCodes.includes(c)), exitCodes.join(',') || '(没找到表)');

// ---------- 9：ARCHITECTURE 模块表覆盖 src 下所有文件 ----------
const archRows = tableAfter(arch, '层');
const archFiles = archRows.map((r) => (r['文件'] ?? '').replace(/`/g, '').replace('src/', ''));
const srcFiles = readdirSync(`${ROOT}src`).filter((f) => f.endsWith('.mjs')).sort();
const notInArch = srcFiles.filter((f) => !archFiles.includes(f));
const notOnDisk = archFiles.filter((f) => !srcFiles.includes(f));
check('9. ARCHITECTURE 模块表 ↔ src 目录',
  notInArch.length === 0 && notOnDisk.length === 0,
  [...notInArch.map((f) => `缺 ${f}`), ...notOnDisk.map((f) => `多 ${f}`)].join(',') || `${srcFiles.length} 个文件双向一致`);

// ---------- 10：ARCHITECTURE 的层号 ↔ 测试里的分层断言 ----------
const layerSrc = read('test/layers.test.mjs');
const layerMap = new Map(
  [...layerSrc.matchAll(/'([\w.]+\.mjs)':\s*(\d+)/g)].map((m) => [m[1], Number(m[2])]),
);
const layerBad = archRows
  .map((r) => ({ file: (r['文件'] ?? '').replace(/`/g, '').replace('src/', ''), layer: Number(String(r['层'] ?? '').replace(/\D/g, '')) }))
  .filter((r) => r.file && layerMap.has(r.file) && layerMap.get(r.file) !== r.layer);
check('10. ARCHITECTURE 层号 ↔ 分层断言一致',
  layerBad.length === 0 && layerMap.size === srcFiles.length,
  layerBad.map((r) => `${r.file} 文档 L${r.layer} vs 断言 L${layerMap.get(r.file)}`).join(',')
  || `${layerMap.size} 个文件层号一致`);

// ---------- 11：文档里「数出来」的数字必须是数出来的 ----------
// 两个口径都要核：静态（test/ 里 test( 的个数）与实跑（TAP 的 # tests）。
// 只核静态会漏掉「实跑扫到了别的目录」这类错 —— 本项目就踩过：README 的安装块
// 被原样执行，`git clone` 把仓库 clone 进了项目根，`node --test`（无路径参数）
// 递归扫到那份副本，用例数从 199 静默翻成 398，而静态计数照样是 199。
const caseCount = readdirSync(`${ROOT}test`)
  .filter((f) => f.endsWith('.test.mjs'))
  .reduce((a, f) => a + [...read(`test/${f}`).matchAll(/^test\(/gm)].length, 0);
const runTest = spawnSync(process.execPath, ['--test'], { cwd: ROOT, encoding: 'utf8' });
const tapCounts = [...String(runTest.stdout ?? '').matchAll(/^# tests (\d+)$/gm)].map((m) => Number(m[1]));
const tapCount = tapCounts.length > 0 ? tapCounts[tapCounts.length - 1] : null;
const claimedCases = Number((readme.match(/(\d+)\s*个用例/) ?? [])[1]);
check('11. README 用例数 = 静态 test() 数 = 实跑 # tests',
  claimedCases === caseCount && caseCount === tapCount,
  `文档写 ${claimedCases ?? '(未写)'}，静态 ${caseCount}，实跑 ${tapCount ?? '(取不到)'}`);

const mutSrc = read('scripts/mutate.mjs');
const mutCount = [...mutSrc.matchAll(/id:\s*'M\d+-/g)].length;
const claimedMut = Number((readme.match(/(\d+)\s*条变异/) ?? [])[1]);
check('12. README 里的变异数 = mutate.mjs 里的变异条目数',
  claimedMut === mutCount, `文档写 ${claimedMut ?? '(未写)'}，实际 ${mutCount}`);

// ---------- 13：package.json 指向的文件都在磁盘上 ----------
const binOk = Object.values(pkg.bin ?? {}).every((p) => existsSync(`${ROOT}${p}`));
const scriptFiles = [...mutSrc.matchAll(/node (scripts\/[\w-]+\.mjs)/g)].map((m) => m[1]);
const scriptFilesInPkg = Object.values(pkg.scripts ?? {})
  .map((s) => (s.match(/node (scripts\/[\w-]+\.mjs)/) ?? [])[1])
  .filter(Boolean);
const scriptsOk = scriptFilesInPkg.every((p) => existsSync(`${ROOT}${p}`)) && scriptFilesInPkg.length >= 4;
check('13. package.json 的 bin 与 scripts 指向真实文件', binOk && scriptsOk,
  `bin ${Object.keys(pkg.bin ?? {}).length} 个 · scripts ${scriptFilesInPkg.length} 个`);

// ---------- 14：每个夹具都被用到（没人引用的夹具是死数据） ----------
const fixtures = readdirSync(`${ROOT}examples/fixtures`).filter((f) => f.endsWith('.json'));
const demo = read('examples/demo.mjs');
const unused = fixtures.filter((f) => !readme.includes(f) && !demo.includes(f));
check('14. examples/fixtures 下每个夹具都被 README 或 demo 引用', unused.length === 0,
  unused.join(',') || `${fixtures.length} 个夹具全部在用`);

// ---------- 15：每条规则在源码里有发射点 ----------
const srcAll = srcFiles.map((f) => read(`src/${f}`)).join('\n');
const noEmit = RULES.filter((r) => [...srcAll.matchAll(new RegExp(`'${r.code}'`, 'g'))].length < 2);
check('15. 每条规则在 src 里都有发射点（不只是登记）', noEmit.length === 0,
  noEmit.map((r) => r.code).join(',') || `${RULES.length} 条全部有发射点`);

// ---------- 16：package.json 的 files 字段不指向不存在的路径 ----------
const filesOk = (pkg.files ?? []).every((p) => existsSync(`${ROOT}${p}`));
check('16. package.json files 字段指向真实路径', filesOk, (pkg.files ?? []).join(' '));

// ---------- 打印 ----------
const width = (s) => [...String(s)].reduce((a, ch) => a + (/[\u4E00-\u9FFF\uFF00-\uFF60]/.test(ch) ? 2 : 1), 0);
const pad = (s, w) => String(s) + ' '.repeat(Math.max(0, w - width(s)));
const w0 = Math.max(...checks.map((c) => width(c.name))) + 2;
const w1 = 6;
console.log('对账 — 文档 ↔ 实现（每项独立判据）');
console.log('');
console.log(`${pad('检查项', w0)}${pad('结果', w1)}详情`);
console.log('─'.repeat(w0 + w1 + 52));
for (const c of checks) console.log(`${pad(c.name, w0)}${pad(c.ok ? 'ok' : 'FAIL', w1)}${c.detail}`);
console.log('');
const failed = checks.filter((c) => !c.ok).length;
console.log(`${checks.length} 项对账 · 通过 ${checks.length - failed} 项 · 失败 ${failed} 项`);

process.exitCode = failed === 0 ? 0 : 1;
