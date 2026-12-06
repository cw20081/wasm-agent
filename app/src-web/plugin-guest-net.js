// PROBE: guest-net — host-side broker for a dedicated guest network channel.
// A plugin frame's unkernel guest gets plain-HTTP egress through the host app's
// companion (extension artifact route, which follows redirects and streams),
// plus DNS-over-HTTPS. This is intentionally separate from pluginNetworkFetch
// (GET-only, 16 MiB cap, per-origin confirm grants): the guest channel has no
// size cap, no per-origin confirm, and is allow-listed to a fixed set of hosts.
//
// Allow-list (PROTOCOL-INVENTORY.md §6): Debian apt + DoH + the package hosts
// npm/pip/GitHub actually request, INCLUDING their redirect targets
// (release-assets / codeload / objects). The broker validates the redirect
// target's finalUrl too, not just the initial URL — see checkFinalUrl().
// POST is supported: GET uses the extension artifact route; non-GET first tries
// the extension provider route (string body, restricted headers) and falls back
// to page fetch (real status/headers). The artifact route is GET-only by
// construction (extension transport.js hard-codes method:'GET').
//
// Status/headers honesty (TLS-TERMINATION-RESEARCH.md §5.3, investigated
// 2026-12-06): the extension 'ready' message carries ONLY {url} — no status,
// no headers — and openRequest() throws on !ok, so the artifact route can only
// ever report an inferred 200 (statusSource:'inferred-2xx'). Real status +
// headers require changing the extension (background.js ready payload +
// transport.js !ok handling) AND the host bridge (app/js/chatgpt-plan.js)
// AND rebuilding app/dist — a product change, NOT done here. The broker
// therefore labels extension heads honestly and uses page fetch as the
// transition whenever real status/headers are needed (non-GET, non-2xx).
// NOTE: page fetch is subject to CORS in a real browser; the probe harness
// runs Chrome with --disable-web-security, so treat page-fetch results as
// probe-only evidence for cross-origin hosts.
//
// CA op: returns the MITM CA PEM for guest auto-provisioning
// (CA-PROVISIONING-DESIGN.md §4.1). The CA is owned by the rustls
// terminator in the plugin frame (API-CONTRACT.md §5 Plan A): the frame
// creates it in-WASM (createCa), persists the KEY in OPFS (never leaves the
// browser profile), and publishes only the certificate PEM to this broker
// via the 'ca-set' op, which stores it in globalThis.__mitmCaPem. The
// broker prefers __mitmCaPem (source:'rustls'); when it is not set the op
// fails loudly — there is NO test-CA fallback any more (removed 2026-12-06
// when the rustls CA landed; the old TEST_MITM_CA_PEM public cert is gone).
const GUEST_NET_ALLOW = new Set(['deb.debian.org', 'security.debian.org', 'dns.google', 'cloudflare-dns.com', 'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org', 'github.com', 'raw.githubusercontent.com', 'release-assets.githubusercontent.com', 'codeload.github.com', 'objects.githubusercontent.com', 'example.com']);

function isAllowed(url) {
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && GUEST_NET_ALLOW.has(u.hostname);
  } catch { return false; }
}

function checkFinalUrl(finalUrl, initialUrl) {
  // Redirect targets must be allow-listed too; otherwise any allow-listed host
  // could 302 the guest to an arbitrary host. Returns null when OK, else an
  // error string.
  if (!finalUrl) return null;
  if (!isAllowed(finalUrl)) return 'PROBE guest-net: redirect target not allow-listed: ' + String(finalUrl).slice(0, 120) + ' (from ' + String(initialUrl).slice(0, 80) + ')';
  return null;
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function dohJson(base, name) {
  const response = await fetch(base + '?name=' + encodeURIComponent(name) + '&type=A', {headers: {accept: 'application/dns-json'}, signal: AbortSignal.timeout(10000)});
  if (!response.ok) throw Error('DoH HTTP ' + response.status);
  const json = await response.json();
  return (json.Answer || []).filter(a => a.type === 1 && typeof a.data === 'string')
    .map(a => a.data).filter(ip => /^\d+\.\d+\.\d+\.\d+$/.test(ip));
}

async function dohLookup(name) {
  try {
    const answers = await dohJson('https://dns.google/resolve', name);
    if (answers.length) return {via: 'dns.google', answers};
  } catch (error) { console.warn('[PROBE guest-net] dns.google DoH failed:', error?.message || error); }
  const answers = await dohJson('https://cloudflare-dns.com/dns-query', name);
  return {via: 'cloudflare-dns.com', answers};
}

// post(message, transfer) posts back through the guest-net MessageChannel port.
export function guestNetHandler(post) {
  const pending = new Map(); // id -> cancel()
  const fail = (id, error) => post({id, error: String(error?.message || error)});

  async function doh(id, name) {
    if (typeof name !== 'string' || !name || name.length > 253) return fail(id, 'PROBE guest-net: invalid name');
    try {
      const {via, answers} = await dohLookup(name);
      post({id, answers, via});
    } catch (error) { fail(id, 'PROBE guest-net doh failed: ' + (error?.message || error)); }
  }

  function ca(id) {
    // P1 (CA-PROVISIONING-DESIGN.md §4.1): hand the current MITM CA PEM to the
    // frame. A set-but-malformed __mitmCaPem fails loudly instead of silently
    // falling back to the test CA (that would mask a real-CA misconfiguration).
    // Unset __mitmCaPem also fails loudly: the rustls terminator must publish
    // its CA via 'ca-set' first; there is no fallback CA any more.
    if (globalThis.__mitmCaPem !== undefined) {
      const pem = globalThis.__mitmCaPem;
      if (typeof pem !== 'string' || !pem.includes('BEGIN CERTIFICATE')) return fail(id, 'PROBE guest-net: __mitmCaPem is set but is not a PEM certificate');
      return post({id, pem, source: 'rustls'});
    }
    return fail(id, 'PROBE guest-net: no MITM CA published yet (rustls terminator has not run ca-set)');
  }

  function caSet(id, pem) {
    // Frame-owned rustls CA (API-CONTRACT.md §5 Plan A): the frame publishes
    // only the certificate PEM here. The private key stays in the frame's
    // WASM/OPFS and must NEVER arrive through this op — reject anything
    // that is not a bare certificate PEM.
    if (typeof pem !== 'string' || !pem.includes('BEGIN CERTIFICATE') || /BEGIN (.*PRIVATE KEY|ENCRYPTED PRIVATE KEY)/.test(pem)) {
      return fail(id, 'PROBE guest-net: ca-set requires a certificate PEM (never a private key)');
    }
    globalThis.__mitmCaPem = pem;
    post({id, ok: true, source: 'rustls'});
  }

  // POST (and other non-GET) via the extension provider route. The provider
  // route only accepts string bodies + a restricted header set, throws on
  // !ok, and uses redirect:'error' — so it fits git upload-pack / npm audit
  // (ASCII/JSON text bodies, normally 200) and fails closed otherwise; the
  // caller (fetchUrl) falls back to page fetch on provider failure.
  async function fetchViaProvider(id, url, method, bodyBytes, contentType) {
    let bodyText;
    try { bodyText = new TextDecoder('utf-8', {fatal: true}).decode(bodyBytes); }
    catch { throw Error('PROBE guest-net provider route: body is not UTF-8 text'); }
    const headers = contentType ? [['content-type', contentType]] : [];
    const plan = globalThis.wasmAgentPlan('auto', 'http', JSON.stringify({route: 'provider', url, method, headers, body: bodyText, stream: true}));
    pending.set(id, () => plan.cancel?.());
    const planTimer = setTimeout(() => { try { plan.cancel?.(); } catch {} }, 30000);
    let stream;
    try { stream = await plan; }
    catch (error) { pending.delete(id); throw error; }
    finally { clearTimeout(planTimer); }
    // Provider route uses redirect:'error', so finalUrl === url by construction.
    post({id, head: {status: 200, statusSource: 'inferred-2xx', via: 'extension-provider', finalUrl: url, headers: []}});
    try {
      for (;;) {
        const {done, value} = await stream.reader.read();
        if (done) break;
        if (value?.byteLength) {
          const buf = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
          post({id, chunk: buf}, [buf]);
        }
      }
      post({id, done: true, status: 200, statusSource: 'inferred-2xx', via: 'extension-provider', finalUrl: url});
    } catch (error) { fail(id, 'PROBE guest-net provider stream: ' + (error?.message || error)); }
    finally { pending.delete(id); plan.cancel?.(); }
  }

  async function fetchViaPage(id, url, method, bodyBytes, contentType) {
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(30000);
    const signal = AbortSignal.any ? AbortSignal.any([controller.signal, timeout]) : controller.signal;
    pending.set(id, () => controller.abort());
    try {
      const headers = {};
      if (contentType) headers['content-type'] = contentType;
      const response = await fetch(url, {method, headers, body: bodyBytes?.byteLength ? bodyBytes : undefined, credentials: 'omit', cache: 'no-store', redirect: 'follow', signal});
      const finalErr = checkFinalUrl(response.url, url);
      if (finalErr) { pending.delete(id); return fail(id, finalErr); }
      const headersOut = [...response.headers].filter(([k]) => ['content-type', 'content-length'].includes(k.toLowerCase()));
      post({id, head: {status: response.status, statusSource: 'real', via: 'page-fetch', finalUrl: response.url, headers: headersOut}});
      const reader = response.body.getReader();
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        if (value?.byteLength) {
          const buf = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
          post({id, chunk: buf}, [buf]);
        }
      }
      post({id, done: true, status: response.status, statusSource: 'real', via: 'page-fetch', finalUrl: response.url});
    } catch (error) { fail(id, 'PROBE guest-net page fetch: ' + (error?.message || error)); }
    finally { pending.delete(id); }
  }

  async function fetchUrl(id, url, opts = {}) {
    if (typeof url !== 'string' || !isAllowed(url)) return fail(id, 'PROBE guest-net: URL not allow-listed: ' + String(url).slice(0, 120));
    const method = (opts.method || 'GET').toUpperCase();
    if (!/^(GET|POST|PUT|DELETE|HEAD|PATCH|OPTIONS)$/.test(method)) return fail(id, 'PROBE guest-net: unsupported method ' + method);
    let bodyBytes = null;
    if (typeof opts.bodyB64 === 'string' && opts.bodyB64) {
      try { bodyBytes = b64ToBytes(opts.bodyB64); }
      catch { return fail(id, 'PROBE guest-net: bad base64 body'); }
      if (bodyBytes.byteLength > 1024 * 1024) return fail(id, 'PROBE guest-net: request body over 1 MiB');
    }
    if (method === 'GET' || method === 'HEAD') bodyBytes = null;
    const contentType = typeof opts.contentType === 'string' ? opts.contentType.slice(0, 128) : undefined;
    let available = globalThis.wasmAgentCompanions;
    if (!available?.extension && globalThis.wasmAgentProbeCompanions) {
      try { available = await globalThis.wasmAgentProbeCompanions(); } catch { available = null; }
    }
    // Non-GET: extension provider route first (stays extension-only), page
    // fetch as fallback. GET stays on the artifact route as before.
    if (method !== 'GET' && available?.extension && globalThis.wasmAgentPlan) {
      try { await fetchViaProvider(id, url, method, bodyBytes || new Uint8Array(0), contentType); return; }
      catch (error) { console.warn('[PROBE guest-net] provider POST failed, falling back to page fetch:', error?.message || error); }
    }
    if (method === 'GET' && available?.extension && globalThis.wasmAgentPlan) {
      const plan = globalThis.wasmAgentPlan('auto', 'http', JSON.stringify({route: 'artifact', url, stream: true}));
      pending.set(id, () => plan.cancel?.());
      const planTimer = setTimeout(() => { try { plan.cancel?.(); } catch {} }, 30000);
      let stream;
      try {
        stream = await plan;
      } catch (error) { pending.delete(id); return fail(id, 'PROBE guest-net extension artifact: ' + (error?.message || error)); }
      finally { clearTimeout(planTimer); }
      // Redirects are followed INSIDE the extension; validate the final URL
      // the guest is actually being served from.
      const finalErr = checkFinalUrl(stream.url || url, url);
      if (finalErr) { pending.delete(id); plan.cancel?.(); return fail(id, finalErr); }
      // The extension 'ready' carries no status/headers; openRequest throws on
      // !ok, so reaching here means a 2xx response. Status is reported as 200
      // and LABELED inferred — never presented as a measured status code.
      post({id, head: {status: 200, statusSource: 'inferred-2xx', via: 'extension', finalUrl: stream.url || url, headers: []}});
      try {
        for (;;) {
          const {done, value} = await stream.reader.read();
          if (done) break;
          if (value?.byteLength) {
            const buf = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
            post({id, chunk: buf}, [buf]);
          }
        }
        post({id, done: true, status: 200, statusSource: 'inferred-2xx', via: 'extension', finalUrl: stream.url || url});
      } catch (error) { fail(id, 'PROBE guest-net extension stream: ' + (error?.message || error)); }
      finally { pending.delete(id); plan.cancel?.(); }
      return;
    }
    // Fallback: plain page fetch (follows redirects). Real status/headers.
    // NOTE: probe-only for cross-origin hosts (needs --disable-web-security).
    await fetchViaPage(id, url, method, bodyBytes, contentType);
  }

  return {
    message(data) {
      // PROBE: guest-net — temporary diagnostics: log every received message.
      try { console.log('[PROBE guest-net] host got msg', JSON.stringify({id: data?.id, op: data?.op, name: data?.name, url: data?.url, method: data?.method})); } catch {}
      if (!Number.isSafeInteger(data?.id)) return;
      if (data.op === 'doh') void doh(data.id, data.name);
      else if (data.op === 'fetch') void fetchUrl(data.id, data.url, data);
      else if (data.op === 'ca') ca(data.id);
      else if (data.op === 'ca-set') caSet(data.id, data.pem);
      else if (data.op === 'cancel') { pending.get(data.id)?.(); pending.delete(data.id); }
      else fail(data.id, 'PROBE guest-net: unknown op ' + String(data.op));
    },
    close() { for (const cancel of pending.values()) { try { cancel(); } catch {} } pending.clear(); },
  };
}
