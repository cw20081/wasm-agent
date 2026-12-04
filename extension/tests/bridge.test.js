import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

test('bridge rejects legacy operations before contacting the extension', async () => {
  const source = await readFile(new URL('../../app/js/chatgpt-plan.js', import.meta.url), 'utf8');
  let connects = 0;
  const chrome = {runtime: {connect() { connects++; throw new Error('must not connect'); }}};
  const context = {window: {chrome}, chrome, navigator: {}, Promise, Error, JSON};
  vm.runInNewContext(source, context);
  for (const operation of ['stream', 'models', 'refresh']) {
    await assert.rejects(context.window.wasmAgentPlan('extension', operation,
      JSON.stringify({access_token: 'secret'})), /auth\.bridge\.invalid_operation/);
  }
  assert.equal(connects, 0);
});

test('MessageChannel bridge works without chrome.runtime and pulls a stream on demand', async () => {
  const source = await readFile(new URL('../../app/js/chatgpt-plan.js', import.meta.url), 'utf8');
  let peer, pulls = 0, cancelled = false;
  class FakeChannel {
    constructor() {
      this.port1 = {start() {}, close() {}, postMessage: value => this.port2.onmessage?.({data: value})};
      this.port2 = {start() {}, close() {}, postMessage: value => this.port1.onmessage?.({data: value})};
    }
  }
  const window = {postMessage(message, origin, ports) {
    assert.equal(message.extensionId, 'wasm-agent@local');
    assert.equal(origin, 'http://localhost:8080');
    peer = ports[0];
    peer.onmessage = ({data}) => {
      if (data.type === 'http') peer.postMessage({type: 'ready'});
      else if (data.type === 'pull') { pulls++; peer.postMessage({type: 'chunk', bytes: [65], done: false}); }
      else if (data.type === 'cancel') cancelled = true;
    };
    peer.postMessage({type: 'connected'});
  }};
  const context = {window, navigator: {}, MessageChannel: FakeChannel, location: {origin: 'http://localhost:8080'},
    Promise, Error, JSON, Uint8Array, setTimeout() {return 1;}, clearTimeout() {}, setInterval() {return 2;}, clearInterval() {}};
  vm.runInNewContext(source, context);
  const stream = await window.wasmAgentPlan('wasm-agent@local', 'http', '{"route":"responses"}');
  assert.equal(pulls, 0);
  assert.deepEqual(Array.from((await stream.reader.read()).value), [65]);
  assert.equal(pulls, 1);
  stream.cancel();
  assert.equal(cancelled, true);
});
