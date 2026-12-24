// Exercises examples/local-llm/app.js pure logic and manifest consistency:
// catalog entries must match the pinned workspaceAssets in each manifest
// variant, errors classify into plain language, and the handler shapes
// (models list, embeddings refusal, invalid requests) stay honest.
// Run with `node --test tools/tests/local-llm.test.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  MODELS, classifyError, downloadEstimate, formatBytes, handleRequest, systemOne,
} from '../../examples/local-llm/app.js';

const dir = new URL('../../examples/local-llm/', import.meta.url);
const read = name => fs.readFileSync(new URL(name, dir));

test('catalog is complete: default small, 1-3B instruct, decision', () => {
  assert.equal(MODELS[0].id, 'smollm2-135m');
  assert.ok(MODELS.some(m => m.kind === 'instruct' && m.bytes > 900e6 && m.bytes < 3.5e9));
  assert.ok(MODELS.some(m => m.kind === 'decision'));
  for (const model of MODELS) {
    assert.match(model.sha256, /^[a-f0-9]{64}$/);
    assert.ok(model.nCtx >= 4096, 'n_ctx explicit, never the 1024 default');
    assert.match(downloadEstimate(model.bytes), /Mbps/);
    assert.match(formatBytes(model.bytes), /MiB|GiB/);
  }
});

test('each manifest variant pins its model and the shipped files', () => {
  for (const model of MODELS) {
    const manifest = JSON.parse(read(model.manifest));
    assert.equal(manifest.id, 'local_llm');
    assert.equal(manifest.internalSchemes, undefined, 'manifest does not suggest schemes; user defines llm binding in plugin settings');
    const assets = new Map(manifest.workspaceAssets.map(a => [a.path, a]));
    const pinned = assets.get(model.file);
    assert.ok(pinned, `${model.manifest} bundles ${model.file}`);
    assert.equal(pinned.sha256, model.sha256);
    assert.equal(pinned.url, model.url);
    for (const name of ['index.html', 'app.js']) {
      const actual = crypto.createHash('sha256').update(read(name)).digest('hex');
      assert.equal(assets.get(name).sha256, actual, `${model.manifest} ${name} hash`);
    }
    assert.ok(assets.has('wllama/wllama.wasm'), 'wasm engine pinned');
  }
});

test('errors classify into plain language with a cause', () => {
  assert.equal(classifyError(new Error('QuotaExceededError')).code, 'storage-quota');
  assert.equal(classifyError(new Error('model size mismatch')).code, 'model-integrity');
  assert.equal(classifyError(new Error('This model is not a decision model')).code, 'not-decision');
  assert.equal(classifyError(new Error('prompt exceeds context')).code, 'context-overflow');
  assert.match(classifyError(new Error('boom')).message, /boom/);
});

test('handler refuses embeddings and bad requests plainly, lists models', async () => {
  const post = (path, body) => handleRequest({
    method: 'POST', url: `http://local${path}`,
    body: new TextEncoder().encode(JSON.stringify(body)),
  });
  // No bundled model in node: chat must fail closed with install guidance.
  const chat = await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(chat.status, 503);
  assert.match((await chat.json()).error.message, /manifest|模型/);
  const bad = await handleRequest({ method: 'POST', url: 'http://local/v1/chat/completions', body: new TextEncoder().encode('{') });
  assert.equal(bad.status, 400);
  const models = await handleRequest({ method: 'GET', url: 'http://local/v1/models' });
  assert.equal(models.status, 200);
  assert.equal((await models.json()).object, 'list');
  const method = await handleRequest({ method: 'DELETE', url: 'http://local/v1/models' });
  assert.equal(method.status, 405);
});

test('instruct systemOne fallback shapes answers and validates options', async () => {
  const fake = {
    async createChatCompletion(params) {
      const schema = params.response_format.json_schema.schema;
      const answer = schema.properties.answer.enum ? schema.properties.answer.enum[1] : 0.75;
      return { choices: [{ message: { content: JSON.stringify({ answer }) } }] };
    },
  };
  const response = await systemOne(fake, {
    state: 'The fruit is a banana.',
    questions: {
      fruit: { type: 'choice', instructions: 'Which fruit?', criteria: { apple: '', banana: '' } },
      ripe: { type: 'noul', instructions: 'Is it ripe?' },
    },
  });
  const body = await response.json();
  assert.equal(body.answers.fruit.choice, 'banana');
  assert.equal(body.answers.fruit.probabilities.banana, 1);
  assert.equal(body.simulated, true);
  assert.equal(body.answers.fruit.native, false);
  assert.equal(body.answers.fruit.confidence, 0);
  assert.equal(body.answers.ripe.noul, 0.75);
  const invalid = await systemOne(fake, {
    state: 'x',
    questions: { only: { type: 'choice', instructions: '?', criteria: { one: '' } } },
  });
  assert.equal(invalid.status, 400);
});
