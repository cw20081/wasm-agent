import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

// Fake MessageChannel + manually fired timers so connect timeouts and
// disconnects (MV3 service worker killed while idle / cold-start wake
// losing the first connect) can be simulated deterministically.
async function loadBridge(onConnect) {
  const source = await readFile(new URL('../../app/js/chatgpt-plan.js', import.meta.url), 'utf8');
  const timers = [];
  class FakeChannel {
    constructor() {
      this.port1 = {start() {}, close() { this.closed = true; },
        postMessage: value => { if (!this.port2.closed) this.port2.onmessage?.({data: value}); }};
      this.port2 = {start() {}, close() { this.closed = true; },
        postMessage: value => { if (!this.port1.closed) this.port1.onmessage?.({data: value}); }};
    }
  }
  const window = {postMessage(message, origin, ports) { onConnect(ports[0]); }};
  const context = {window, navigator: {}, MessageChannel: FakeChannel,
    location: {origin: 'http://localhost:8080'}, document: {documentElement: {lang: 'zh-Hant'}},
    Promise, Error, JSON, Uint8Array, console,
    setTimeout(fn, ms) { const t = {fn, ms, cleared: false}; timers.push(t); return t; },
    clearTimeout(t) { if (t) t.cleared = true; },
    setInterval() { return {}; }, clearInterval() {}};
  vm.runInNewContext(source, context);
  const fireTimers = async () => {
    for (let round = 0; round < 20; round++) {
      await new Promise(r => setImmediate(r));
      const due = timers.splice(0).filter(t => !t.cleared);
      if (!due.length) break;
      for (const t of due) t.fn();
    }
  };
  return {window, fireTimers};
}

test('connect lost before dispatch (SW cold wake) retries and succeeds', async () => {
  let attempts = 0;
  const {window, fireTimers} = await loadBridge(peer => {
    attempts++;
    if (attempts === 1) return; // first connect never answered: SW asleep
    peer.onmessage = ({data}) => {
      if (data.type === 'browser') peer.postMessage({type: 'result', value: {ok: true}});
    };
    peer.postMessage({type: 'connected'});
  });
  const pending = window.wasmAgentPlan('auto', 'browser', '{"op":"snapshot","turn":"x"}');
  await fireTimers();
  assert.equal(JSON.parse(await pending).ok, true);
  assert.equal(attempts, 2);
});

test('disconnect after dispatch of a read-only browser op retries once', async () => {
  let attempts = 0;
  const {window, fireTimers} = await loadBridge(peer => {
    attempts++;
    peer.onmessage = ({data}) => {
      if (data.type !== 'browser') return;
      if (attempts === 1) peer.postMessage({error: 'auth.bridge.disconnected'});
      else peer.postMessage({type: 'result', value: {ok: true}});
    };
    peer.postMessage({type: 'connected'});
  });
  const pending = window.wasmAgentPlan('auto', 'browser', '{"op":"snapshot","turn":"x"}');
  await fireTimers();
  assert.equal(JSON.parse(await pending).ok, true);
  assert.equal(attempts, 2);
});

test('disconnect after dispatch of a browser action is NOT replayed', async () => {
  let attempts = 0;
  const {window, fireTimers} = await loadBridge(peer => {
    attempts++;
    peer.onmessage = ({data}) => {
      if (data.type === 'browser') peer.postMessage({error: 'auth.bridge.disconnected'});
    };
    peer.postMessage({type: 'connected'});
  });
  const pending = window.wasmAgentPlan('auto', 'browser',
    '{"op":"action","turn":"x","request":{"request":{"action":{"type":"click"}}}}');
  const rejection = assert.rejects(pending, /auth\.bridge\.disconnected/);
  await fireTimers();
  await rejection;
  assert.equal(attempts, 1);
});

test('persistent connect failure still reports not_found after retries', async () => {
  let attempts = 0;
  const {window, fireTimers} = await loadBridge(() => { attempts++; });
  const pending = window.wasmAgentPlan('auto', 'probe', '{}');
  const rejection = assert.rejects(pending, /auth\.bridge\.not_found/);
  await fireTimers();
  await rejection;
  assert.equal(attempts, 3);
});

test('every pull has a deadline but slow consumers do not trigger a timeout or replay', async () => {
  let attempts = 0, pulls = 0;
  const {window,fireTimers} = await loadBridge(peer => {
    attempts++;
    peer.onmessage = ({data}) => {
      if (data.type === 'http') peer.postMessage({type:'ready',status:200});
      if (data.type === 'pull' && ++pulls === 1) peer.postMessage({type:'chunk',bytes:[42]});
    };
    peer.postMessage({type:'connected'});
  });
  const stream = await window.wasmAgentPlan('auto','http','{}');
  await fireTimers();
  assert.equal((await stream.reader.read()).value[0],42);
  await fireTimers();
  const stalled = assert.rejects(stream.reader.read(),/auth\.bridge\.timeout/);
  await fireTimers();
  await stalled;
  assert.equal(pulls,2);
  assert.equal(attempts,1);
});
