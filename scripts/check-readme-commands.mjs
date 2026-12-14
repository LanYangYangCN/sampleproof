// README / ARCHITECTURE 里的每条命令都真跑一遍。
//
// 判据不是「退出码 0」——有些示例故意返回 1 或 3。判据是：
//   1. 退出码与文档声明的一致；
//   2. 文档里写的那一行输出真的出现在 stdout 里（逐字节，不是「大致像」）。
//
// 文档不能自己证明自己：所以「写对了」不算，得跑出来才算。
// 第二份文档也要验（ARCHITECTURE.md 里的命令同样会被扫到）。

import { readFileSync, existsSync, mkdtempSync, cpSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DOCS = ['README.md', 'ARCHITECTURE.md'];

// 每条命令都在一次性临时副本里跑，不在项目根跑。
// 本项目真踩过这个坑：README 的安装块被原样执行，`git clone` 把仓库 clone 进了
// 项目根，而 `node --test`（无路径参数）会递归扫到那份副本 —— 用例数从 199 静默
// 翻成 398，所有测试仍然全绿，只是数字不再是这个项目的。
// 副本排除 .git / node_modules：前者会让 clone 类命令误判，后者体积大且与判定无关。
const SANDBOX = mkdtempSync(join(tmpdir(), 'sampleproof-readme-'));
cpSync(ROOT, join(SANDBOX, 'repo'), {
  recursive: true,
  filter: (src) => !['.git', 'node_modules'].includes(basename(src)),
});
const CWD = join(SANDBOX, 'repo');
process.on('exit', () => {
  try { rmSync(SANDBOX, { recursive: true, force: true }); } catch { /* 清理失败不影响判定 */ }
});

/** 从一段 markdown 里抽出所有 ```bash 块，连同紧跟其后的元数据注释。 */
function blocksOf(text, doc) {
  const lines = text.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (!/^```bash\s*$/.test(lines[i])) { i += 1; continue; }
    const startLine = i + 1;
    const body = [];
    i += 1;
    while (i < lines.length && !/^```\s*$/.test(lines[i])) { body.push(lines[i]); i += 1; }
    i += 1; // 跳过收尾的 ```
    const meta = { exit: null, out: null, exact: false, skip: null };
    let j = i;
    while (j < lines.length && lines[j].trim() === '') j += 1;
    while (j < lines.length && /^<!--.*-->$/.test(lines[j].trim())) {
      const m = lines[j].trim();
      const e = m.match(/^<!--\s*exit:\s*(\d+)\s*-->$/);
      const o = m.match(/^<!--\s*out:\s*([\s\S]*?)\s*-->$/);
      if (e) meta.exit = Number(e[1]);
      else if (o) meta.out = o[1];
      else if (/^<!--\s*exact\s*-->$/.test(m)) meta.exact = true;
      else {
        const k = m.match(/^<!--\s*skip(?::\s*([\s\S]*?))?\s*-->$/);
        if (k) meta.skip = (k[1] ?? '').trim() || '（未说明原因）';
      }
      j += 1;
    }
    out.push({ doc, line: startLine, body, meta });
  }
  return out;
}

/** 把 shell transcript 拆成「命令」与「期望输出」。 */
function splitTranscript(body) {
  const cmdLines = [];
  const outLines = [];
  let inCmd = false;
  for (const line of body) {
    if (line.startsWith('$ ')) { inCmd = true; cmdLines.push(line.slice(2)); continue; }
    if (inCmd) {
      const last = cmdLines[cmdLines.length - 1];
      if (last.endsWith('\\')) { cmdLines[cmdLines.length - 1] = `${last.slice(0, -1)} ${line.trim()}`; continue; }
      inCmd = false;
    }
    outLines.push(line);
  }
  // transcript 里命令与输出之间通常空一行，那行不是期望输出的一部分
  while (outLines.length > 0 && outLines[0].trim() === '') outLines.shift();
  return { command: cmdLines.join(' && '), expected: outLines.join('\n').replace(/\s+$/, '') };
}

function runCommand(command) {
  const r = spawnSync('/bin/sh', ['-c', command], { cwd: CWD, encoding: 'utf8' });
  return { status: r.status, stdout: (r.stdout ?? '').replace(/\s+$/, ''), stderr: r.stderr ?? '' };
}

const rows = [];
let failures = 0;
let skipped = 0;

for (const doc of DOCS) {
  const path = `${ROOT}${doc}`;
  if (!existsSync(path)) { rows.push([doc, '-', 'MISSING', '文档不存在']); failures += 1; continue; }
  const text = readFileSync(path, 'utf8');
  for (const b of blocksOf(text, doc)) {
    if (b.meta.skip !== null) {
      rows.push([`${doc}:${b.line}`, '-', 'skip', b.meta.skip]);
      skipped += 1;
      continue;
    }
    const looksRunnable = b.body.some((l) => /^(\$\s|node\s|npm\s)/.test(l.trim()));
    if (b.meta.exit === null && !b.meta.exact) {
      if (looksRunnable) {
        rows.push([`${doc}:${b.line}`, '-', 'NO-MARKER', '可运行的块缺少 <!-- exit: N --> 或 <!-- exact -->']);
        failures += 1;
      } else {
        skipped += 1;
      }
      continue;
    }
    const { command, expected } = b.meta.exact
      ? splitTranscript(b.body)
      : { command: b.body.join('\n'), expected: null };
    if (!command.trim()) {
      rows.push([`${doc}:${b.line}`, '-', 'EMPTY', '块里没有命令']);
      failures += 1;
      continue;
    }
    const r = runCommand(command);
    const wantExit = b.meta.exit ?? 0;
    if (r.status !== wantExit) {
      rows.push([`${doc}:${b.line}`, `exit ${r.status}≠${wantExit}`, 'EXIT', (r.stderr || r.stdout).split('\n')[0].slice(0, 60)]);
      failures += 1;
      continue;
    }
    if (b.meta.exact) {
      if (r.stdout !== expected) {
        const a = expected.split('\n');
        const c = r.stdout.split('\n');
        const k = a.findIndex((l, idx) => l !== c[idx]);
        rows.push([`${doc}:${b.line}`, 'exact', 'MISMATCH', `第 ${k + 1} 行不同：文档 ${JSON.stringify(a[k])} / 实际 ${JSON.stringify(c[k])}`]);
        failures += 1;
        continue;
      }
      rows.push([`${doc}:${b.line}`, `exit ${r.status}`, 'exact-ok', `${command.split('\n')[0].slice(0, 52)}…`]);
      continue;
    }
    if (b.meta.out !== null && !r.stdout.includes(b.meta.out)) {
      rows.push([`${doc}:${b.line}`, `exit ${r.status}`, 'OUT-MISSING', `输出里找不到：${b.meta.out.slice(0, 50)}`]);
      failures += 1;
      continue;
    }
    rows.push([`${doc}:${b.line}`, `exit ${r.status}`, 'ok', `${command.split('\n')[0].slice(0, 52)}…`]);
  }
}

const width = (s) => [...String(s)].reduce((a, ch) => a + (/[\u4E00-\u9FFF\uFF00-\uFF60]/.test(ch) ? 2 : 1), 0);
const pad = (s, w) => String(s) + ' '.repeat(Math.max(0, w - width(s)));
const w0 = Math.max(...rows.map((r) => width(r[0]))) + 2;
const w1 = Math.max(...rows.map((r) => width(r[1]))) + 2;

console.log('文档命令对账 — 每条命令真跑，输出逐字节比对');
console.log('');
console.log(`${pad('位置', w0)}${pad('退出码', w1)}${pad('结果', 12)}说明`);
console.log('─'.repeat(w0 + w1 + 60));
for (const r of rows) console.log(`${pad(r[0], w0)}${pad(r[1], w1)}${pad(r[2], 12)}${r[3]}`);
console.log('');
console.log(`${rows.length} 条命令 · 通过 ${rows.filter((r) => r[2] === 'ok' || r[2] === 'exact-ok').length} 条 · 失败 ${failures} 条 · 跳过的纯展示块 ${skipped} 个`);

process.exitCode = failures === 0 ? 0 : 1;
