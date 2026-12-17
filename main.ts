// Entrypoint for agent-fun/replay/v2 (Node 22, zero dependencies, erasable
// TypeScript only — the grader runs `node /bot/main.ts` with no build step).
//
// Wire protocol: read one JSON line at a time from stdin (hello, then a batch
// per slot, then done) and write exactly one reply line per batch to stdout,
// echoing the batch seq. Diagnostics, if any, go to stderr only. The strategy
// itself lives in strategy.ts and is fully deterministic.

import { createStrategy } from './strategy.ts';

const strategy = createStrategy();
let sawHello = false;
let buffer = '';

function handleLine(line: string): void {
  const text = line.trim();
  if (!text) return;
  const msg = JSON.parse(text);
  if (msg.type === 'hello') {
    if (msg.protocol !== 'agent-fun/replay/v2') {
      throw new Error(`unexpected protocol ${msg.protocol}`);
    }
    sawHello = true;
    return;
  }
  if (msg.type === 'batch') {
    if (!sawHello) throw new Error('batch before hello');
    let orders: any[] = [];
    try {
      orders = strategy.onBatch(msg) ?? [];
    } catch (err) {
      // A strategy bug must not kill the run: answer with no orders instead.
      console.error('strategy error', err);
      orders = [];
    }
    if (orders.length > 16) orders = orders.slice(0, 16);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    return;
  }
  if (msg.type === 'done') {
    // Positions are already flattened by the harness; nothing to reply.
    return;
  }
  throw new Error(`unknown message type ${msg.type}`);
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    handleLine(line);
    idx = buffer.indexOf('\n');
  }
});
process.stdin.on('end', () => {
  if (buffer.trim()) handleLine(buffer);
  buffer = '';
});
