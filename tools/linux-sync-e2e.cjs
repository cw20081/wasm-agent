// Run with MINIO_BINARY=/path/to/minio APP_DIST=app/dist node tools/linux-sync-e2e.cjs
const { spawn } = require('node:child_process');
const { mkdtempSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const { AwsClient } = require('../app/node_modules/aws4fetch');
const assert = require('node:assert/strict');
const endpoint = 'http://127.0.0.1:19848',
  bucket = 'linux-handoff',
  region = 'us-east-1';
const accessKeyId = randomBytes(10).toString('hex'),
  secretAccessKey = randomBytes(24).toString('hex');
const config = {
  endpoint,
  bucket,
  region,
  accessKeyId,
  secretAccessKey,
  syncKey: randomBytes(32).toString('base64'),
};
async function browser(name, sha = '') {
  const proc = spawn(process.execPath, [require.resolve('./linux-workflows-e2e.cjs')], {
    env: { ...process.env, CASES: name, HANDOFF_CONFIG: JSON.stringify(config), HANDOFF_SHA: sha },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  proc.stdout.on('data', (chunk) => {
    output += chunk;
    process.stdout.write(chunk);
  });
  assert.equal(await new Promise((resolve) => proc.on('close', resolve)), 0);
  assert(output.includes('PASS ' + name));
  return output.match(/TRANSFER SHA256 ([0-9a-f]{64})/)[1];
}
(async () => {
  const server = spawn(
    process.env.MINIO_BINARY,
    ['server', '--address', '127.0.0.1:19848', mkdtempSync('/tmp/linux-handoff-')],
    {
      env: {
        ...process.env,
        MINIO_ROOT_USER: accessKeyId,
        MINIO_ROOT_PASSWORD: secretAccessKey,
        MINIO_BROWSER: 'off',
      },
      stdio: 'ignore',
    },
  );
  try {
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null) throw Error('MinIO exited');
      if (
        await fetch(endpoint + '/minio/health/ready')
          .then((r) => r.ok)
          .catch(() => false)
      )
        break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const signer = new AwsClient({ service: 's3', region, accessKeyId, secretAccessKey });
    assert.equal((await signer.fetch(endpoint + '/' + bucket, { method: 'PUT' })).status, 200);
    const sha = await browser('handoff-source');
    assert.equal(await browser('handoff-resume', sha), sha);
  } finally {
    server.kill();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
