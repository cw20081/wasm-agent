// MINIO_BINARY=/path/to/minio node tools/minio-integrity-e2e.mjs
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { s3Store, synchronize, newKey } from '../app/src-web/sync-store.mjs';
const { AwsClient } = createRequire(import.meta.url)('../app/node_modules/aws4fetch');
const endpoint = 'http://127.0.0.1:19849',
  bucket = 'agent-integrity',
  region = 'us-east-1';
const data = mkdtempSync('/tmp/agent-integrity-');
const credentials = () => ({
  accessKeyId: randomBytes(10).toString('hex'),
  secretAccessKey: randomBytes(24).toString('hex'),
  endpoint,
  region,
  bucket,
  prefix: 'test',
});
let server;
async function start(c) {
  server = spawn(process.env.MINIO_BINARY, ['server', '--address', '127.0.0.1:19849', data], {
    env: {
      ...process.env,
      MINIO_ROOT_USER: c.accessKeyId,
      MINIO_ROOT_PASSWORD: c.secretAccessKey,
      MINIO_BROWSER: 'off',
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    assert.equal(server.exitCode, null);
    if (
      await fetch(endpoint + '/minio/health/ready')
        .then((r) => r.ok)
        .catch(() => false)
    )
      return;
    await delay(200);
  }
  throw Error('MinIO startup timeout');
}
const original = credentials(),
  replacement = credentials();
try {
  await start(original);
  const api = new AwsClient({ ...original, service: 's3' });
  assert.equal((await api.fetch(endpoint + '/' + bucket, { method: 'PUT' })).status, 200);
  const old = s3Store(original);
  const put = async (body, tag) => old('head', new TextEncoder().encode(body), tag);
  await put('first');
  await put('first'); // ambiguous retry of the same bytes
  const { tag } = await old('head');
  const results = await Promise.allSettled([put('second', tag), put('third', tag)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.match(results.find((r) => r.status === 'rejected').reason.message, /Concurrent/);
  console.log('PASS real MinIO stale ETag and idempotent retry');
  const first = s3Store({ ...original, prefix: 'private' }),
    key = newKey(),
    next = newKey();
  const local = new Map([['workspace/sensitive.txt', btoa('secret data')]]);
  const a = await synchronize(first, key, local, null, () => true);
  const readHead = await first('head');
  const objectId = a.checkpoint.files[0][1];
  const originalFile = await first(objectId);
  const damaged = originalFile.data.slice();
  damaged[0] ^= 1;
  const overwrite = async (name, body) => {
    const url = endpoint + '/' + bucket + '/private/' + name;
    const response = await api.fetch(url, { method: 'PUT', body });
    assert(response.ok);
  };
  await overwrite(objectId, damaged);
  await assert.rejects(synchronize(first, key, local, a.checkpoint, () => true), /corrupt/);
  assert.deepEqual((await first('head')).data, readHead.data);
  await overwrite(objectId, originalFile.data);
  const second = await synchronize(first, key, local, a.checkpoint, () => true);
  const current = await first('head');
  await overwrite('head', readHead.data);
  await assert.rejects(synchronize(first, key, local, second.checkpoint, () => true), /rollback/);
  await overwrite('head', current.data);
  for (const body of [originalFile.data, current.data]) {
    for (const text of ['sensitive.txt', 'secret data', key]) assert(!Buffer.from(body).includes(text));
  }
  console.log('PASS MinIO corruption and rollback rejection followed by recovery');
  const rotated = await synchronize(first, key, local, second.checkpoint, () => true, next);
  await assert.rejects(synchronize(first, key, local, a.checkpoint, () => true));
  const exit = once(server, 'exit');
  server.kill();
  await exit;
  await start(replacement);
  await assert.rejects(first('head'), /403/);
  await assert.rejects(first('head', new Uint8Array([1]), 'bad'), /403/);
  const fresh = s3Store({ ...replacement, prefix: 'private' });
  const b = await synchronize(fresh, next, new Map(), null, () => true);
  assert.deepEqual(b.result, local);
  assert(b.checkpoint.revision > rotated.checkpoint.revision);
  const offline = new Map([...local, ['workspace/offline.txt', btoa('unsent')]]);
  const joined = await synchronize(fresh, next, offline, a.checkpoint, () => true, undefined, key);
  assert.deepEqual(joined.result, offline);
  assert.deepEqual((await synchronize(fresh, next, new Map(), null, () => true)).result, offline);
  console.log('PASS previously offline device rejoined after rotation and kept unsent edits');
  console.log(
    'PASS fresh recovery, key rotation and revoked server credential rejects reads and writes',
  );
} finally {
  server?.kill();
}
