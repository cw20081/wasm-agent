// Internal schemes: the binding is defined by the user in an independent
// host-side setting, per plugin. The manifest does not suggest or declare
// schemes, and the binding is not part of the plugin's launch JSON. The
// settings store below is the only source the broker reads, so renaming a
// scheme in settings reroutes immediately and a plugin update never
// overwrites the user's binding. When the broker sees
// a non-http(s) request it matches the scheme against every plugin's
// settings, rewrites the scheme to the configured target (http by
// default, e.g. llm://local/v1 -> http://local/v1) and hands the plain
// HTTP request to that plugin's frame. The plugin only ever receives
// http(s) requests and handles their content; it does not know or parse
// the internal scheme. How it connects onward (login, tunnel, DNS, model
// inference) is entirely the plugin's business.
//
// Fail-closed rules:
// - Reserved schemes can never be claimed, so normal traffic cannot be
//   hijacked.
// - An unregistered scheme is an explicit error, never a downgrade to a
//   direct https connection (that would leak internal hostnames to public
//   DNS and misconnect).
// - Destination authorization is per scheme+host+plugin+method; swapping
//   the carrying plugin re-asks. Credential-bearing requests get their own
//   scope whose card says the key passes through the plugin.
// - Redirects are followed by the host, re-routing and re-authorizing
//   every hop; a Location in target-scheme form maps back to the proxy
//   scheme instead of becoming a public direct connection.

export const RESERVED_SCHEMES = new Set([
  'http', 'https', 'ws', 'wss', 'file', 'data', 'blob', 'javascript',
  'about', 'chrome', 'chrome-extension', 'moz-extension', 'view-source',
  'ftp', 'mailto', 'tel', 'ssh', 'git',
]);
const schemePattern = /^[a-z][a-z0-9+.-]{0,31}$/;

// Validate/normalize a scheme binding list from the settings. Returns undefined
// when absent; throws via the caller's invalid() on any malformed claim.
export function validateProxySchemes(value, invalid) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || value.length > 8) throw invalid();
  const seen = new Set();
  return value.map(entry => {
    const scheme = typeof entry?.scheme === 'string' ? entry.scheme.toLowerCase() : '';
    const targetScheme = typeof entry?.targetScheme === 'string'
      ? entry.targetScheme.toLowerCase() : 'https';
    if (!schemePattern.test(scheme) || RESERVED_SCHEMES.has(scheme) || seen.has(scheme) ||
        !['http', 'https'].includes(targetScheme) ||
        Object.keys(entry).some(key => !['scheme', 'targetScheme'].includes(key)))
      throw invalid();
    seen.add(scheme);
    return {scheme, targetScheme};
  });
}

export const urlScheme = value => {
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(String(value).trim());
  return match ? match[1].toLowerCase() : null;
};
// A URL is proxy-routed when its scheme is neither http(s) nor reserved:
// reserved schemes keep their existing handling (and existing rejection).
export const isProxySchemeUrl = value => {
  const scheme = urlScheme(value);
  return !!scheme && !RESERVED_SCHEMES.has(scheme);
};

// --- registry -------------------------------------------------------------
// Packages provider is injected by tool-registry to avoid an import cycle.
let packagesProvider = () => [];
export function setProxyPackagesProvider(provider) { packagesProvider = provider; }
// Mount callback injected by the shell: ensures the plugin frame exists
// (headless mount) before we wait for its proxy port.
let mounter = null;
export function bindProxyMounter(fn) { mounter = fn; return () => { if (mounter === fn) mounter = null; }; }

const selectionKey = 'wasm-agent-proxy-scheme-selection-v1';
const readSelection = () => {
  try {
    const value = JSON.parse(localStorage.getItem(selectionKey) || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
};
export function selectProxyScheme(scheme, pluginId) {
  const selection = readSelection();
  if (pluginId) selection[scheme] = pluginId; else delete selection[scheme];
  localStorage.setItem(selectionKey, JSON.stringify(selection));
  dispatchEvent(new Event('wasm-agent-network-grants'));
}
export function clearProxySelection(pluginId) {
  const selection = readSelection();
  let changed = false;
  for (const [scheme, id] of Object.entries(selection))
    if (id === pluginId) { delete selection[scheme]; changed = true; }
  if (changed) localStorage.setItem(selectionKey, JSON.stringify(selection));
}

// --- plugin scheme settings -------------------------------------------------
// The authoritative binding: pluginId -> [{scheme, targetScheme}], defined
// by the user in Settings and stored independently of the plugin package
// and its launch JSON. Nothing seeds this from the manifest.
const schemeSettingsKey = 'wasm-agent-plugin-scheme-settings-v1';
const readSchemeSettings = () => {
  try {
    const value = JSON.parse(localStorage.getItem(schemeSettingsKey) || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
};
const writeSchemeSettings = all => {
  localStorage.setItem(schemeSettingsKey, JSON.stringify(all));
  dispatchEvent(new Event('wasm-agent-network-grants'));
};
export function pluginSchemeSettings(pkg) {
  const rows = readSchemeSettings()[typeof pkg === 'string' ? pkg : pkg.id];
  if (!Array.isArray(rows) || !rows.length) return [];
  try { return validateProxySchemes(rows, () => Error('invalid')) || []; }
  catch { return []; }
}
export function setPluginSchemeSettings(pluginId, claims) {
  const normalized = claims?.length
    ? validateProxySchemes(claims, () => Error('Invalid internal scheme binding')) : [];
  const all = readSchemeSettings();
  all[pluginId] = normalized;
  writeSchemeSettings(all);
  return normalized;
}
export function clearPluginSchemeSettings(pluginId) {
  const all = readSchemeSettings();
  if (!(pluginId in all)) return;
  delete all[pluginId];
  writeSchemeSettings(all);
}

// scheme -> [{pkg, targetScheme}] for every enabled plugin claiming it.
export function proxyClaims() {
  const claims = new Map();
  for (const pkg of packagesProvider()) {
    for (const claim of pluginSchemeSettings(pkg)) {
      if (!claims.has(claim.scheme)) claims.set(claim.scheme, []);
      claims.get(claim.scheme).push({pkg, targetScheme: claim.targetScheme});
    }
  }
  return claims;
}
export function registeredProxySchemes() {
  return [...proxyClaims().entries()].map(([scheme, rows]) => ({
    scheme,
    targetScheme: rows[0].targetScheme,
    plugins: rows.map(row => ({id: row.pkg.id, name: row.pkg.name})),
    selected: resolveClaim(scheme, rows)?.pkg.id ?? null,
  }));
}
function resolveClaim(scheme, rows) {
  if (!rows?.length) return null;
  if (rows.length === 1) return rows[0];
  const selected = readSelection()[scheme];
  return rows.find(row => row.pkg.id === selected) || null;
}

// --- destination authorization -------------------------------------------
const grantsKey = 'wasm-agent-proxy-grants-v1';
const readGrants = () => {
  try {
    const value = JSON.parse(localStorage.getItem(grantsKey) || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
};
export const proxyGrants = pluginId =>
  Array.isArray(readGrants()[pluginId]) ? readGrants()[pluginId].filter(v => typeof v === 'string') : [];
export function revokeProxyGrant(pluginId, scope) {
  const grants = readGrants();
  grants[pluginId] = proxyGrants(pluginId).filter(value => value !== scope);
  localStorage.setItem(grantsKey, JSON.stringify(grants));
  dispatchEvent(new Event('wasm-agent-network-grants'));
}
export function clearProxyGrants(pluginId) {
  const grants = readGrants();
  if (!(pluginId in grants)) return;
  delete grants[pluginId];
  localStorage.setItem(grantsKey, JSON.stringify(grants));
  dispatchEvent(new Event('wasm-agent-network-grants'));
}

const credentialHeaders = new Set([
  'authorization', 'proxy-authorization', 'cookie',
  'api-key', 'x-api-key', 'x-goog-api-key', 'x-auth-token',
  'x-access-token', 'x-session-token', 'x-csrf-token', 'x-xsrf-token',
  'ocp-apim-subscription-key', 'x-subscription-key',
]);
export const hasCredentialHeader = headers =>
  (headers || []).some(([name]) => credentialHeaders.has(String(name).toLowerCase()));

// Query authentication is also visible to the carrying plugin. Use a bounded
// list of conventional authentication parameter names (including Google's
// key and signed-URL parameters), not substring or value-entropy guesses.
// URLSearchParams decodes percent-encoded names according to URL semantics;
// case-fold the names for providers accepting case-insensitive spellings.
const credentialQueryNames = new Set([
  'key', 'api_key', 'api-key', 'apikey', 'x-api-key', 'x-goog-api-key',
  'token', 'access_token', 'access-token', 'accesstoken',
  'refresh_token', 'refresh-token', 'refreshtoken', 'id_token', 'id-token', 'idtoken',
  'oauth_token', 'oauth-token', 'oauthtoken', 'oauth_access_token',
  'auth', 'auth_token', 'auth-token', 'authtoken', 'authorization',
  'bearer_token', 'bearer-token', 'bearertoken',
  'client_secret', 'client-secret', 'clientsecret', 'password', 'passwd',
  'secret', 'session_token', 'session-token', 'sessiontoken',
  'private_key', 'private-key', 'privatekey',
  'signature', 'sig', 'x-amz-signature', 'x-goog-signature',
  'x-amz-security-token', 'x-amz-credential', 'x-goog-credential',
]);
function hasCredentialQuery(parsed) {
  for (const [name, value] of parsed.searchParams)
    if (value !== '' && credentialQueryNames.has(name.toLowerCase())) return true;
  return false;
}

// Inspect only declared structured request bodies. The existing 16 MiB
// body cap bounds decoding/parsing. Limit JSON traversal as well; never
// downgrade malformed or incompletely inspected structured input to ordinary
// scope. Match field names, not values/prose, and never persist parsed data.
const maxCredentialFields = 100_000;
export function hasCredentialBody(headers, body) {
  if (!body?.length) return false;
  const contentTypes = (headers || [])
    .filter(([name]) => String(name).toLowerCase() === 'content-type')
    .map(([, value]) => String(value).split(';', 1)[0].trim().toLowerCase());
  const json = contentTypes.some(type => type === 'application/json' || type.endsWith('+json'));
  const form = contentTypes.includes('application/x-www-form-urlencoded');
  if (!json && !form) return false;
  if (body.length > maxBodyBytes) return true;
  try {
    const decoded = new TextDecoder('utf-8', {fatal: true}).decode(body);
    if (form && hasCredentialQuery({searchParams: new URLSearchParams(decoded)})) return true;
    if (json) {
      const pending = [JSON.parse(decoded)];
      let fields = 0;
      while (pending.length) {
        const item = pending.pop();
        if (item === null || typeof item !== 'object') continue;
        for (const name in item) {
          if (!Object.hasOwn(item, name)) continue;
          if (++fields > maxCredentialFields) return true;
          const value = item[name];
          if (credentialQueryNames.has(name.toLowerCase()) &&
              ((typeof value === 'string' && value !== '') || typeof value === 'number'))
            return true;
          if (value !== null && typeof value === 'object') pending.push(value);
        }
      }
    }
    return false;
  } catch {
    // Do not expose the parser error or request contents to callers.
    return true;
  }
}

// Scope note: the user's risk-filter words apply only to browser
// controller operations (navigation / click / form actions in a
// controlled tab). They are deliberately NOT applied here: internal
// scheme destinations, provider/plugin/guest fetches, and response
// bodies are never scanned against the filter words. Destination
// authorization below is the stranger-destination card only.
const pendingAuth = new Map();
export async function authorizeProxyDestination({scheme, host, pkg, method, credential, signal}) {
  signal?.throwIfAborted();
  method = String(method || 'GET').toUpperCase();
  const destination = `${scheme}://${host}`;
  const scope = destination +
    (method === 'GET' || method === 'HEAD' ? '' : ` ${method}`) +
    (credential ? ' credential' : '');
  if (proxyGrants(pkg.id).includes(scope)) return;
  const token = JSON.stringify([pkg.id, scope]);
  if (!pendingAuth.has(token)) pendingAuth.set(token, Promise.resolve().then(() => {
    const tr = globalThis.wasmAgentTranslate;
    let text = tr?.('ui.proxy.destination_request', {destination, method, plugin: pkg.name})
      || `Allow connection to ${destination} (${method}) carried by plugin ${pkg.name}? ` +
         `The request is handed to that plugin, which connects on your behalf. ` +
         `This permission remains until revoked.`;
    if (credential)
      text += '\n' + (tr?.('ui.proxy.credential_warning')
        || 'Warning: this request may carry credentials (a recognized header, URL authentication parameter, sensitive body field, or unverified structured body). The carrying plugin can see the full request.');
    if (!confirm(text)) {
      const denied = Error(`Proxy destination permission denied: ${destination}`);
      denied.code = 'NETWORK_PERMISSION_DENIED';
      throw denied;
    }
    const grants = readGrants();
    grants[pkg.id] = [...new Set([...proxyGrants(pkg.id), scope])];
    localStorage.setItem(grantsKey, JSON.stringify(grants));
    dispatchEvent(new Event('wasm-agent-network-grants'));
  }).finally(() => pendingAuth.delete(token)));
  await pendingAuth.get(token);
  signal?.throwIfAborted();
}

// --- frame port -----------------------------------------------------------
// Host side of the dedicated proxy port. The frame registers one handler
// via wasmAgentProxy.onFetch; the host sends requests and pulls response
// chunks one at a time (backpressure), mirroring the guest-net shape.
const frames = new Map(); // revision -> {pkg, port, seq, waiting}
const frameWaiters = new Map(); // revision -> Set<resolve>
export function registerProxyFrame(pkg, port) {
  const frame = {pkg, port, seq: 0, waiting: new Map(), ready: false};
  frames.set(pkg.revision, frame);
  port.onmessage = ({data}) => {
    if (data?.op === 'ready') {
      frame.ready = true;
      const waiters = frameWaiters.get(pkg.revision);
      if (waiters) { frameWaiters.delete(pkg.revision); for (const resolve of waiters) resolve(frame); }
      return;
    }
    const waiting = frame.waiting.get(data?.id);
    if (!waiting) return;
    if (data.head !== undefined) { waiting.onHead(data.head); return; }
    if (data.chunk !== undefined) { waiting.onChunk(new Uint8Array(data.chunk)); return; }
    frame.waiting.delete(data.id);
    if (data.error) waiting.reject(proxyError(data.error, data.code));
    else waiting.resolve(data);
  };
  return () => {
    if (frames.get(pkg.revision) === frame) frames.delete(pkg.revision);
    for (const waiting of frame.waiting.values())
      waiting.reject(proxyError(`Proxy plugin ${pkg.name} disconnected`, 'proxy-not-ready'));
    frame.waiting.clear();
    try { port.close(); } catch {}
  };
}
function proxyError(message, code) {
  const error = Error(message);
  error.code = code || 'proxy-error';
  return error;
}
async function awaitProxyFrame(pkg, signal) {
  const existing = frames.get(pkg.revision);
  if (existing?.ready) return existing;
  mounter?.(pkg);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(proxyError(
        `Proxy plugin ${pkg.name} did not become ready; open it once or check it is enabled`,
        'proxy-not-ready'));
    }, 120000);
    const aborted = () => { cleanup(); reject(signal.reason || proxyError('Proxy request cancelled', 'cancelled')); };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      frameWaiters.get(pkg.revision)?.delete(ready);
    };
    const ready = frame => { cleanup(); resolve(frame); };
    if (!frameWaiters.has(pkg.revision)) frameWaiters.set(pkg.revision, new Set());
    frameWaiters.get(pkg.revision).add(ready);
    signal?.addEventListener('abort', aborted, {once: true});
    if (signal?.aborted) aborted();
    else if (frames.get(pkg.revision)?.ready) ready(frames.get(pkg.revision));
  });
}

const maxConcurrent = 8;
const maxBodyBytes = 16 * 1024 * 1024;

// One request through the carrying plugin. Returns a web Response whose
// body streams with pull backpressure; aborting the signal cancels the
// plugin-side work.
async function proxyRequestOnce(claim, {method, targetUrl, headers, body}, signal) {
  const frame = await awaitProxyFrame(claim.pkg, signal);
  if (frame.waiting.size >= maxConcurrent)
    throw proxyError(`Too many concurrent proxy requests to ${claim.pkg.name}`, 'proxy-busy');
  const id = ++frame.seq;
  let headResolve, headReject;
  const headPromise = new Promise((resolve, reject) => { headResolve = resolve; headReject = reject; });
  let controller;
  let settled = false;
  let pullResolve = null;
  let timer = null;
  const abort = () => {
    frame.port.postMessage({id, op: 'cancel'});
    if (frame.waiting.delete(id)) waiting.reject(signal.reason || proxyError('Proxy request cancelled', 'cancelled'));
  };
  const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
  const stream = new ReadableStream({
    start(c) { controller = c; },
    // Return a promise that settles when the chunk lands: returning
    // immediately would make the stream call pull in a busy loop.
    pull() {
      frame.port.postMessage({id, op: 'pull'});
      return new Promise(resolve => { pullResolve = resolve; });
    },
    cancel() { frame.port.postMessage({id, op: 'cancel'}); frame.waiting.delete(id); pullResolve?.(); finish(); },
  }, {highWaterMark: 0});
  const armTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      frame.port.postMessage({id, op: 'cancel'});
      if (frame.waiting.delete(id))
        waiting.reject(proxyError(`Proxy request via ${claim.pkg.name} timed out`, 'timeout'));
    }, 1800000);
  };
  const waiting = {
    onHead: head => { armTimer(); headResolve(head); },
    onChunk: chunk => { armTimer(); try { controller.enqueue(chunk); } catch {} pullResolve?.(); pullResolve = null; },
    resolve: () => {
      settled = true; finish();
      try { controller.close(); } catch {}
      pullResolve?.(); pullResolve = null;
    },
    reject: error => {
      settled = true; finish();
      headReject(error);
      try { controller.error(error); } catch {}
      pullResolve?.(); pullResolve = null;
    },
  };
  frame.waiting.set(id, waiting);
  signal?.addEventListener('abort', abort, {once: true});
  // Idle timeout, not total: a local model prefill can take minutes
  // before the first token, but a live stream keeps resetting it.
  armTimer();
  try {
    frame.port.postMessage({id, op: 'fetch', request: {
      method, url: targetUrl, headers,
      bodyB64: body?.length ? bytesToB64(body) : undefined,
    }});
    const head = await headPromise;
    if (!Number.isInteger(head?.status) || head.status < 200 || head.status > 599)
      throw proxyError(`Proxy plugin ${claim.pkg.name} returned an invalid response head`, 'proxy-error');
    const responseHeaders = (Array.isArray(head.headers) ? head.headers : [])
      .filter(pair => Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string' &&
        !/[\r\n]/.test(pair[0]) && !/[\r\n]/.test(pair[1]));
    const nullBody = method === 'HEAD' || [204, 205, 304].includes(head.status);
    if (nullBody) {
      frame.port.postMessage({id, op: 'cancel'});
      frame.waiting.delete(id);
    }
    const response = new Response(nullBody ? null : stream, {
      status: head.status, statusText: typeof head.statusText === 'string' ? head.statusText : '',
      headers: responseHeaders,
    });
    if (nullBody) finish();
    return response;
  } catch (error) {
    finish();
    frame.waiting.delete(id);
    throw error;
  }
}
const bytesToB64 = bytes => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768)
    binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(binary);
};
export const b64ToBytes = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));

// --- routing --------------------------------------------------------------
// request: {url, method, headers:[[name,value]], body:Uint8Array|null}
// options: {signal, consumer, callerPluginId, followRedirects=true}
// Returns a Response; response.url is not settable, callers that need the
// final URL use proxyFetchWithMeta.
export async function proxyFetch(request, options = {}) {
  return (await proxyFetchWithMeta(request, options)).response;
}
export async function proxyFetchWithMeta(request, {signal, callerPluginId, followRedirects = true} = {}) {
  let url = String(request.url);
  let method = String(request.method || 'GET').toUpperCase();
  let headers = (request.headers || []).map(([name, value]) => [String(name), String(value)]);
  let body = request.body?.length ? request.body : null;
  if (body && body.length > maxBodyBytes)
    throw proxyError('Proxy request body exceeds 16 MiB', 'proxy-error');
  for (let hop = 0; ; hop++) {
    signal?.throwIfAborted();
    const scheme = urlScheme(url);
    if (!scheme || RESERVED_SCHEMES.has(scheme))
      throw proxyError('Not a proxy scheme URL', 'proxy-error');
    const rows = proxyClaims().get(scheme);
    if (!rows?.length) {
      const known = [...proxyClaims().keys()].map(name => name + '://').join(', ') || 'none';
      throw proxyError(
        `No plugin settings bind ${scheme}:// (bound internal schemes: ${known}). ` +
        `The request was not sent directly.`, 'scheme-unregistered');
    }
    const claim = resolveClaim(scheme, rows);
    if (!claim)
      throw proxyError(
        `Multiple plugin settings bind ${scheme}:// (${rows.map(row => row.pkg.name).join(', ')}); ` +
        `choose the carrier in Settings > Network permissions.`, 'scheme-ambiguous');
    if (callerPluginId && callerPluginId === claim.pkg.id)
      throw proxyError(`Proxy plugin ${claim.pkg.name} cannot route ${scheme}:// through itself`, 'proxy-recursion');
    let parsed;
    try { parsed = new URL(url); } catch { throw proxyError('Invalid proxy URL', 'proxy-error'); }
    if (!parsed.host || parsed.username || parsed.password || parsed.hash)
      throw proxyError('Invalid proxy URL', 'proxy-error');
    await authorizeProxyDestination({
      scheme, host: parsed.host, pkg: claim.pkg, method,
      credential: hasCredentialHeader(headers) || hasCredentialQuery(parsed) || hasCredentialBody(headers, body), signal,
    });
    const targetUrl = claim.targetScheme + url.slice(scheme.length);
    const response = await proxyRequestOnce(claim, {method, targetUrl, headers, body}, signal);
    const location = response.headers.get('location');
    if (!followRedirects || ![301, 302, 303, 307, 308].includes(response.status) || !location)
      return {response, finalUrl: url, plugin: claim.pkg};
    if (hop >= 5) {
      await response.body?.cancel().catch(() => {});
      throw proxyError('Too many proxy redirects', 'proxy-error');
    }
    // Resolve against the proxy-scheme URL so relative redirects stay on
    // the scheme; a Location in target-scheme form for the same host maps
    // back to the proxy scheme instead of leaking to a direct connection.
    let next;
    try { next = new URL(location, url).href; }
    catch {
      await response.body?.cancel().catch(() => {});
      throw proxyError('Invalid proxy redirect URL', 'proxy-redirect');
    }
    const nextScheme = urlScheme(next);
    if (nextScheme === claim.targetScheme) {
      const nextUrl = new URL(next);
      next = scheme + next.slice(nextScheme.length);
      void nextUrl;
    } else if (nextScheme === 'http' || nextScheme === 'https') {
      await response.body?.cancel().catch(() => {});
      throw proxyError(
        `Proxy redirect to ${nextScheme}://${new URL(next).host} would leave the proxy; refused`,
        'proxy-redirect');
    }
    await response.body?.cancel().catch(() => {});
    if ((response.status === 303 && !['GET', 'HEAD'].includes(method)) || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET'; body = null;
      headers = headers.filter(([name]) => !['content-type', 'content-length'].includes(name.toLowerCase()));
    }
    url = next;
  }
}

// Global hook for the Rust broker (provider/MCP/agent fetch) and any other
// host consumer: request is a plain object, result is a web Response.
globalThis.wasmAgentProxyFetch = async (request, signal) => {
  const body = request.bodyB64 ? b64ToBytes(request.bodyB64) : null;
  return proxyFetch({
    url: request.url, method: request.method, headers: request.headers || [], body,
  }, {signal, followRedirects: request.followRedirects !== false});
};
globalThis.wasmAgentProxySchemes = () => registeredProxySchemes();
