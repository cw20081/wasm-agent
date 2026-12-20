// Regression: static hosts such as Cloudflare Pages answer *.html with a
// 308 to the extensionless path. Precaching index.html then stores a
// response with `redirected` set, and Safari refuses navigations answered
// with it ("Response served by service worker has redirections"). The
// worker must store and serve redirect-free copies.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {serviceWorkerFixture} = require('../service-worker-fixture.cjs');

const SCOPE = 'https://wasm-agent.pages.dev/';

const redirectedResponse = (body, headers = {}) => {
  const response = new Response(body, {status: 200, headers});
  Object.defineProperty(response, 'redirected', {value: true});
  return response;
};

async function loadWorker() {
  const listeners = {};
  const store = new Map();
  const cache = {
    put: async (request, response) => store.set(new URL(request.url ?? request, SCOPE).href, response),
    match: async request => store.get(new URL(request.url ?? request, SCOPE).href),
    addAll: async () => { throw new Error('addAll must not be used: it stores redirected responses'); },
  };
  const self = {
    registration: {scope: SCOPE},
    location: new URL(SCOPE),
    addEventListener: (type, handler) => { listeners[type] = handler; },
    skipWaiting: async () => {},
    clients: {claim: async () => {}},
  };
  const fetchMock = async request => {
    const url = new URL(request.url ?? request, SCOPE);
    if (url.pathname.endsWith('.html')) {
      // Host 308s /index.html -> /; fetch follows and marks redirected.
      return redirectedResponse('<html>shell</html>', {
        'content-type': 'text/html',
        'cross-origin-embedder-policy': 'require-corp',
      });
    }
    return new Response('asset', {status: 200});
  };
  const source = await serviceWorkerFixture({
    version: 'redirect-test',
    assets: ['./index.html', './app.js'],
    stub: true,
  });
  const context = vm.createContext({
    self, caches: {open: async () => cache, keys: async () => [], delete: async () => true},
    fetch: fetchMock, Request, Response, URL, console,
    setTimeout, clearTimeout,
  });
  context.globalThis = context;
  vm.runInContext(source, context);
  return {listeners, store};
}

const runEvent = handler => {
  let waited;
  handler({waitUntil: promise => { waited = promise; }});
  return waited;
};

test('install stores redirect-free copies with headers intact', async () => {
  const {listeners, store} = await loadWorker();
  await runEvent(listeners.install);
  const shell = store.get(SCOPE + 'index.html');
  assert.ok(shell, 'index.html precached');
  assert.equal(shell.redirected, false);
  assert.equal(shell.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.equal(await shell.text(), '<html>shell</html>');
});

test('navigation never answers with a redirected response, even from a poisoned cache', async () => {
  const {listeners, store} = await loadWorker();
  // Cache poisoned by an older worker that stored the host 308 verbatim.
  store.set(SCOPE + 'index.html', redirectedResponse('<html>shell</html>'));
  let responded;
  listeners.fetch({
    request: {method: 'GET', mode: 'navigate', url: SCOPE},
    respondWith: promise => { responded = promise; },
  });
  const response = await responded;
  assert.equal(response.redirected, false);
  assert.equal(await response.text(), '<html>shell</html>');
});
