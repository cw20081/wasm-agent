import test from 'node:test';
import assert from 'node:assert/strict';

let register;
const scope = 'https://workspace.example/';
globalThis.self = {
  registration: {scope}, location: new URL(scope),
  addEventListener(type, handler) { if (type === 'message') register = handler; },
};
const {pluginWebFetch} = await import('../../app/pwa/plugin-web-gateway.js');

function connect(token) {
  const port = {
    sent: [], start() {}, close() { this.closed = true; },
    postMessage(data) { if (data.type === 'request') this.sent.push(data); },
  };
  register({data:{type:'plugin-web-register', token, origin:'https://plugin.example'},
    source:{id:'view'}, ports:[port]});
  return port;
}

function fetchPage(token, options = {}) {
  return pluginWebFetch({request:{
    url:scope+'__plugin_web/'+token+'/', method:'GET', headers:[], ...options,
  }});
}

test('a timed-out POST never reaches the port after its body becomes available', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const token = crypto.randomUUID();
  const port = connect(token);
  const body = Promise.withResolvers();
  const response = fetchPage(token, {method:'POST', arrayBuffer:()=>body.promise});
  t.mock.timers.tick(60000);
  assert.equal((await response).status, 502);
  body.resolve(new ArrayBuffer(4));
  await body.promise;
  assert.equal(port.sent.length, 0);
});

test('replacing a route releases pending requests and isolates reused message IDs', async () => {
  const token = crypto.randomUUID();
  const old = connect(token);
  const late = old.onmessage;
  const first = fetchPage(token);
  const current = connect(token);
  assert.ok(old.closed);
  assert.equal((await first).status, 502);
  const second = fetchPage(token);
  assert.equal(old.sent[0].id, current.sent[0].id);
  late({data:{id:old.sent[0].id, error:'stale'}});
  current.onmessage({data:{id:current.sent[0].id, result:{status:200,body:'fresh'}}});
  assert.equal(await (await second).text(), 'fresh');
});
