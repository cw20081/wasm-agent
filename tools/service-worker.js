import { pluginWebFetch } from "./pwa/plugin-web-gateway.js";
import { installBackground } from "./pwa/background.js";
const SHELL_PREFIX = 'wasm-agent-shell-';
const SCOPE_PREFIX = SHELL_PREFIX + self.registration.scope + '|';
const CACHE = SCOPE_PREFIX + '__VERSION__';
installBackground(CACHE);
const ASSETS = __ASSETS__;
const assetUrls = new Set(ASSETS.map(path => new URL(path, self.registration.scope).href));

// Some static hosts (Cloudflare Pages among them) answer *.html with a
// 308 to the extensionless path. cache.addAll follows that redirect and
// stores a response whose `redirected` flag is set, and the Fetch spec
// forbids answering a navigation with a redirected response: Safari
// refuses the page outright ("Response served by service worker has
// redirections"). Rebuild such responses by hand, which drops the flag
// while keeping status, headers (COOP/COEP/CORP included) and body.
const unredirect = async (response, consume = false) => {
  if (!consume && !response?.redirected) return response;
  return new Response(await response.blob(), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // Fetch everything first so a failure cannot leave a half-filled
    // shell cache behind, then store redirect-free copies.
    const fetched = await Promise.all(ASSETS.map(async path => {
      const request = new Request(new URL(path, self.registration.scope), {cache:'reload'});
      const response = await fetch(request);
      if (!response.ok) throw new Error(`precache ${path}: ${response.status}`);
      // Drain each body immediately. Waiting for all headers before reading
      // large WASM responses can exhaust the HTTP/1.1 connection pool.
      return [request, await unredirect(response, true)];
    }));
    await Promise.all(fetched.map(([request, response]) => cache.put(request, response)));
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
    event.respondWith(fetch(new Request(request,{cache:'reload'})).then(unredirect));return;
  }
  if (request.mode === 'navigate' && url.href.startsWith(self.registration.scope)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const path = url.pathname.endsWith('/') ? new URL('index.html', url).href : url.href;
      // unredirect also heals caches poisoned by an older worker that
      // stored the host's 308 for index.html verbatim.
      return unredirect((await cache.match(path, {ignoreSearch:true})) || await fetch(request));
    })());
    return;
  }
  url.search = '';
  if (assetUrls.has(url.href)) {
    event.respondWith(caches.open(CACHE).then(async cache =>
      unredirect((await cache.match(url.href)) || await fetch(request))));
  }
  // Non-asset same-origin GETs (e.g. a large pinned plugin asset served
  // from this origin, such as a GGUF model) are left to the browser:
  // respondWith(fetch(request)) adds nothing and Firefox fails large
  // streamed responses routed through the worker.
});
