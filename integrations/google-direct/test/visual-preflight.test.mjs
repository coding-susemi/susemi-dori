import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { launchVisualBatch } from '../visual-preflight.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const inline = frame => JSON.parse(frame).result.content;
function sample(t, bytes = png) {
  const dir = mkdtempSync(join(tmpdir(), 'visual-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'review.png');
  writeFileSync(path, bytes);
  return path;
}

async function refuse(path, inspectInput, input = ['image']) {
  let launches = 0;
  const result = await launchVisualBatch(path, { model: { input }, inspectInput }, () => ++launches);
  assert.equal(launches, 0);
  assert.equal(result.code, 'VISUAL_OFFLOAD_UNSUPPORTED');
}

test('D8b: one real PNG survives Direct JSON-RPC before batch launch', async t => {
  const order = [];
  const result = await launchVisualBatch(sample(t), {
    model: { input: ['text', 'image'] },
    inspectInput(frame) {
      order.push('probe');
      assert.equal(JSON.parse(frame).jsonrpc, '2.0');
      return inline(frame);
    }
  }, proof => { order.push('launch'); return proof; });
  assert.deepEqual(order, ['probe', 'launch']);
  assert.equal(result.sha256, createHash('sha256').update(png).digest('hex'));
  assert.ok(result.elapsedMs <= 4000);
});

test('D8b: text-only model, placeholders, extra images and broken PNGs prevent fan-out', async t => {
  const path = sample(t);
  await refuse(path, inline, ['text']);
  await refuse(path, frame => [...inline(frame), { type: 'text', text: '[Resource offloaded to file:///sample]' }]);
  await refuse(path, frame => inline(frame).concat(inline(frame)));
  await refuse(sample(t, png.subarray(0, -1)), inline);
});

test('edge: 4.5s hang is aborted before reviewer returns', async t => {
  let signal;
  await refuse(sample(t), async (frame, cancellation) => {
    signal = cancellation;
    return delay(4500, inline(frame), { signal });
  });
  assert.equal(signal.aborted, true);
});

test('edge: altered PNG bytes prevent fan-out', async t => {
  await refuse(sample(t), frame => {
    const [image] = inline(frame);
    const altered = Buffer.from(image.data, 'base64');
    altered[45] ^= 1;
    return [{ ...image, data: altered.toString('base64') }];
  });
});
