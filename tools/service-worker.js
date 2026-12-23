import { pluginWebFetch } from "./pwa/plugin-web-gateway.js";
import { installBackground } from "./pwa/background.js";
const SHELL_PREFIX = 'wasm-agent-shell-';
const SCOPE_PREFIX = SHELL_PREFIX + self.registration.scope + '|';
const CACHE = SCOPE_PREFIX + '__VERSION__';
installBackground(CACHE);
const ASSETS = __ASSETS__;
const assetUrls = new Set(ASSETS.map(path => new URL(path, self.registration.scope).href));

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(ASSETS.map(path => new Request(path, {cache:'reload'})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    const index = new URL('index.html', self.registration.scope).href;
    await Promise.all(names.filter(name => name.startsWith(SHELL_PREFIX) && name !== CACHE)
      .map(async name => {
        if (name.startsWith(SCOPE_PREFIX) ||
            (!name.includes('|') && await (await caches.open(name)).match(index))) {
          await caches.delete(name);
        }
      }));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const gateway = pluginWebFetch(event);
  if (gateway) { event.respondWith(gateway); return; }
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) {
    return;
  }
  if (url.pathname === new URL('version.json',self.registration.scope).pathname || (request.mode === 'navigate' && url.searchParams.has('refresh'))) {
    event.respondWith(fetch(new Request(request,{cache:'reload'})));return;
  }
  if (request.mode === 'navigate' && url.href.startsWith(self.registration.scope)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const path = url.pathname.endsWith('/') ? new URL('index.html', url).href : url.href;
      return (await cache.match(path, {ignoreSearch:true})) || fetch(request);
    })());
    return;
  }
  url.search = '';
  if (assetUrls.has(url.href)) {
    event.respondWith(caches.open(CACHE).then(async cache =>
      (await cache.match(url.href)) || fetch(request)));
  }
  // Non-asset same-origin GETs (e.g. a large pinned plugin asset served
  // from this origin, such as a GGUF model) are left to the browser:
  // respondWith(fetch(request)) adds nothing and Firefox fails large
  // streamed responses routed through the worker.
});
