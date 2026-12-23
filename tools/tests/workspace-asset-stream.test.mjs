// Exercises streamResponseToWritable: large pinned workspace assets (GGUF
// models) stream to OPFS without whole-file buffering, with the byte bound
// enforced while streaming and quota failures propagated for plain-language
// wrapping by the installer.
// Run with `node --test tools/tests/workspace-asset-stream.test.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { streamResponseToWritable } from '../../app/src-web/workspace-plugin.js';

function fakeWritable() {
  const chunks = [];
  return {
    chunks, closed: false, aborted: false,
    async write(chunk) { chunks.push(chunk); },
    async close() { this.closed = true; },
    async abort() { this.aborted = true; },
  };
}
const responseOf = bytes => new Response(new Blob([bytes]));

test('streams chunks, reports progress, closes', async () => {
  const writable = fakeWritable();
  const progress = [];
  const size = await streamResponseToWritable(responseOf(new Uint8Array(1000)), writable, {
    maxBytes: 2000, onProgress: loaded => progress.push(loaded),
  });
  assert.equal(size, 1000);
  assert.equal(writable.closed, true);
  assert.ok(progress.at(-1) === 1000);
});

test('byte bound enforced while streaming, writable aborted', async () => {
  const writable = fakeWritable();
  await assert.rejects(
    streamResponseToWritable(responseOf(new Uint8Array(3000)), writable, { maxBytes: 2000 }),
    /2 GiB/);
  assert.equal(writable.aborted, true);
  assert.equal(writable.closed, false);
});

test('quota failure propagates with its name for plain-language wrapping', async () => {
  const writable = fakeWritable();
  writable.write = async () => { throw Object.assign(Error('full'), { name: 'QuotaExceededError' }); };
  await assert.rejects(
    streamResponseToWritable(responseOf(new Uint8Array(10)), writable, { maxBytes: 2000 }),
    error => error.name === 'QuotaExceededError');
  assert.equal(writable.aborted, true);
});
