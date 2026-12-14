#!/usr/bin/env node
// 入口只做两件事：转交 argv、把返回值变成退出码。
// 不用 process.exit()：管道场景下 Node 可能丢掉尚未 flush 的 stdout。

import { main } from '../src/cli.mjs';

// `sampleproof check … | head -20` 会让下游提前关管道，之后每次写都抛 EPIPE。
// 不处理的话用户看到的是一整段 Node 堆栈，而真实情况是「他只想看前 20 行」。
// 这是唯一允许直接 exit 的地方：管道已断，再 flush 也没有接收方。
process.stdout.on('error', (err) => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

process.exitCode = main(process.argv.slice(2));
