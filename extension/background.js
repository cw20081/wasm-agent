import {openRequest} from './transport.js';
import {guestResponseHeaders} from './guest-http.js';
import {issuer, resource, redirect, scope, encode, random} from './auth.js';
import {allowedAppOrigin, DEFAULT_APP_ORIGINS} from './origins.js';
import './browser-page.js';
import {backgroundJob,backgroundJobsAvailable} from './background-jobs.js';

const api = globalThis.browser ?? globalThis.chrome;
const pending = new Map();
api.webRequest.onBeforeRequest.addListener(details => {
  const attempt = pending.get(details.tabId);
  if (!attempt || details.type !== 'main_frame') return;
  const url = new URL(details.url);
  if (url.origin + url.pathname !== redirect || url.searchParams.get('state') !== attempt.state) return;
  pending.delete(details.tabId);
  clearTimeout(attempt.timer);
  void (async () => {
    await api.tabs.update(details.tabId, {url: 'about:blank'});
    if (url.searchParams.has('error')) throw new Error('auth.oauth.canceled');
    const clientId = url.searchParams.get('client_id');
    const code = url.searchParams.get('code');
    if (!clientId?.startsWith('oaiapp_') || !code) throw new Error('auth.oauth.incomplete_callback');
    // Login returns only callback context. HTTP proxy operations transiently handle tokens.
    return {code, client_id: clientId, code_verifier: attempt.verifier,
      nonce: attempt.nonce, host_id: attempt.hostId};
  })().then(attempt.resolve, attempt.reject);
}, {urls: ['http://127.0.0.1/*'], types: ['main_frame']});

async function login(port, hostId) {
  if (typeof hostId !== 'string' || !hostId || hostId.length > 200) throw new Error('auth.oauth.missing_host_id');
  const verifier = random(), state = random(), nonce = random();
  const challenge = encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const url = new URL(`${issuer}/api/accounts/authorize`);
  url.search = new URLSearchParams({client_id: 'dynamic_agent_client', agent_name_hint: 'wasm-agent',
    ext_agent_host_id: hostId, response_type: 'code', redirect_uri: redirect, scope, resource,
    state, nonce, code_challenge_method: 'S256', code_challenge: challenge});
  const tab = await api.tabs.create({url: 'about:blank'});
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(tab.id); reject(new Error('auth.oauth.timeout')); }, 600000);
    pending.set(tab.id, {verifier, state, nonce, hostId, resolve, reject, timer});
    port.onDisconnect.addListener(() => { clearTimeout(timer); pending.delete(tab.id); });
    api.tabs.update(tab.id, {url: url.href}).catch(() => {
      clearTimeout(timer); pending.delete(tab.id); reject(new Error('auth.oauth.open_failed'));
    });
  });
}

async function deviceLogin(hostId, signal, send) {
  const clientId = 'app_EMoamEEZ73f0CkXaXp7hrann';
  const post = async (path, body) => {
    const response = await fetch(`${issuer}${path}`, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body), signal, credentials:'omit', cache:'no-store', redirect:'error'});
    return response;
  };
  const initial = await post('/api/accounts/deviceauth/usercode', {client_id:clientId});
  if (!initial.ok) throw new Error(`auth.device.request_failed:${initial.status}`);
  const data = await initial.json();
  const code = data.user_code || data.usercode;
  if (!code || !data.device_auth_id) throw new Error('auth.device.incomplete_response');
  send({type:'progress', messageId:'auth.device.prompt', args:{code}});
  await api.tabs.create({url: `${issuer}/codex/device`});
  const deadline = Date.now() + 900000;
  while (Date.now() < deadline) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, Math.max(1, Number(data.interval) || 5) * 1000);
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('auth.login.canceled')); }, {once:true});
    });
    const response = await post('/api/accounts/deviceauth/token', {device_auth_id:data.device_auth_id, user_code:code});
    if (response.status === 403 || response.status === 404) continue;
    if (!response.ok) throw new Error(`auth.device.verification_failed:${response.status}`);
    const result = await response.json();
    if (!result.authorization_code || !result.code_verifier) throw new Error('auth.device.incomplete_response');
    return {device:true, client_id:clientId, code:result.authorization_code, code_verifier:result.code_verifier, host_id:hostId};
  }
  throw new Error('auth.device.timeout');
}

// A turn owns the active driver. Agent-opened tabs also survive across turns of the same conversation.
const targetPrefix = 'browserTurn:';
const sessionPrefix = 'browserSession:';
const keyFor = (tabId, turn) => `${targetPrefix}${tabId}:${turn}`;
const sessionKeyFor = (tabId, origin, session) => `${sessionPrefix}${tabId}:${origin}:${session}`;
function browserUrl(raw, origin, appOrigins) {
  const url = new URL(raw);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      url.origin === origin || appOrigins.includes(url.origin) ||
      ['auth.openai.com', 'chatgpt.com'].includes(url.hostname)) throw Error('UNSUPPORTED_BROWSER_URL');
  return url;
}
function eligible(tab, source, origin, appOrigins) {
  if (!Number.isInteger(tab.id) || tab.id === source.id || tab.discarded || tab.frozen || !tab.url) return false;
  try { browserUrl(tab.url, origin, appOrigins); return true; } catch { return false; }
}
api.tabs.onRemoved.addListener(tabId => {
  void api.storage.session.get(null).then(async entries => {
    for (const [key, target] of Object.entries(entries)) {
      if (key.startsWith(`${targetPrefix}${tabId}:`)) {
        await clearTarget(key, target);
      } else if (key.startsWith(sessionPrefix) &&
                 (key.startsWith(`${sessionPrefix}${tabId}:`) || target.tabId === tabId)) {
        await api.storage.session.remove(key);
      }
    }
  }).catch(() => {});
});
async function clearTarget(key, target) {
  await api.storage.session.remove(key);
  if (!target) return;
  try {
    const tab = await api.tabs.get(target.tabId);
    await api.tabs.sendMessage(target.tabId, {type:'wasm-agent-browser-target-v1',
      origin:new URL(tab.url).origin, owner:key, op:'end'}, {frameId:0});
  } catch { /* The document or tab may already be closed. */ }
}
async function sendBrowser(target, owner, op, request, signal, origin, appOrigins) {
  const deadline = Date.now() + 8000;
  while (!signal.aborted) {
    const tab = await api.tabs.get(target.tabId).catch(() => null);
    if (!tab) throw Error('TARGET_CLOSED');
    if (tab.status === 'loading' || (tab.pendingUrl && tab.pendingUrl !== tab.url)) {
      if (op !== 'snapshot' && op !== 'capabilities') throw Error('STALE_SNAPSHOT');
      if (Date.now() >= deadline) throw Error('TARGET_LOADING');
      await new Promise(resolve => setTimeout(resolve, 200));
      continue;
    }
    if (!tab.url) throw Error('TARGET_UNAVAILABLE');
    const observed = browserUrl(tab.url, origin, appOrigins);
    if (['inspect', 'action'].includes(op)) {
      const {binding, action} = request?.request ?? {};
      if (binding?.tab_id !== target.tabId || binding.origin !== observed.origin) throw Error('STALE_SNAPSHOT');
      if (action?.type === 'navigate') browserUrl(action.url, origin, appOrigins);
    }
    if (signal.aborted) break;
    const response = await api.tabs.sendMessage(target.tabId, {type:'wasm-agent-browser-target-v1',
      tabId:target.tabId, origin:observed.origin, owner, op, request}, {frameId:0});
    if (!response || response.error) throw Error(response?.error ?? 'TARGET_UNAVAILABLE');
    return response.value;
  }
  throw Error('BROWSER_CANCELLED');
}
async function browser(origin, source, appOrigins, payload, signal) {
  if (!['capabilities', 'snapshot', 'inspect', 'action', 'inspect_open', 'open', 'end'].includes(payload?.op) ||
      !/^[0-9a-f]{32}$/.test(payload.turn ?? '') || !Number.isInteger(source?.id))
    throw Error('INVALID_BROWSER_REQUEST');
  const key = keyFor(source.id, payload.turn);
  const op = payload.op;
  const {[key]: pinned} = await api.storage.session.get(key);
  if (op === 'end') {
    await clearTarget(key, pinned);
    if (pinned?.owned) {
      const entries = await api.storage.session.get(null);
      const stillInUse = Object.entries(entries).some(([name, value]) =>
        name.startsWith(targetPrefix) && value?.tabId === pinned.tabId);
      if (!stillInUse) {
        for (const [name, value] of Object.entries(entries)) {
          if (name.startsWith(sessionPrefix) && value?.tabId === pinned.tabId)
            await api.storage.session.remove(name);
        }
        await api.tabs.remove(pinned.tabId).catch(() => {});
      }
    }
    return null;
  }
  if (typeof payload.session !== 'string' || !payload.session || payload.session.length > 128)
    throw Error('INVALID_BROWSER_SESSION');
  const sessionKey = sessionKeyFor(source.id, origin, encodeURIComponent(payload.session));
  const {[sessionKey]: remembered} = await api.storage.session.get(sessionKey);
  if (op === 'open' || op === 'inspect_open') {
    const raw = payload.request?.url;
    if (typeof raw !== 'string' || raw.length > 4096) throw Error('INVALID_BROWSER_URL');
    const url = browserUrl(raw, origin, appOrigins);
    const risk = globalThis.wasmAgentBrowserNavigationRisk(url);
    if (op === 'inspect_open') return {risk};
    if (risk !== null && risk !== payload.request.approved_risk) throw Error('BROWSER_CONFIRMATION_REQUIRED');
    if (signal.aborted) throw Error('BROWSER_CANCELLED');
    const options = payload.window_options ?? {};
    const incognito = options.private === true, focused = options.foreground === true;
    if (incognito && !(await api.extension.isAllowedIncognitoAccess())) throw Error('PRIVATE_WINDOW_PERMISSION_REQUIRED');
    let tab;
    if (remembered) {
      const previous = await api.tabs.get(remembered.tabId).catch(() => null);
      if (previous && remembered.incognito === incognito) {
        // Reusing a target must not activate a background tab. Omitting active
        // also preserves the selected tab in an already open popup window.
        tab = await api.tabs.update(previous.id, {url:url.href, ...(focused ? {active:true} : {})});
        if (focused) await api.windows.update(previous.windowId, {focused:true});
      }
    }
    if (!tab) {
      try {
        const win = await api.windows.create({url:url.href, type:'popup', width:900, height:720, incognito, focused});
        tab = win?.tabs?.[0];
      } catch (error) {
        // A normal tab cannot preserve a requested private browsing context.
        if (incognito && !source.incognito) throw error;
      }
      if (!tab && (!incognito || source.incognito)) {
        tab = await api.tabs.create({url:url.href, active:focused, ...(incognito ? {windowId:source.windowId} : {})});
      }
      if (!tab) throw Error('PRIVATE_WINDOW_UNAVAILABLE');
    }
    if (!Number.isInteger(tab.id)) throw Error('TARGET_UNAVAILABLE');
    const target = {tabId:tab.id, incognito, owned:true};
    if (pinned) await clearTarget(key, pinned);
    await api.storage.session.set({[key]:target, [sessionKey]:target});
    return {version:1, tab_id:tab.id, url:url.origin + url.pathname};
  }
  let target = pinned ?? remembered;
  if (!target && op === 'snapshot') {
    // Compatibility for explicit requests to read an already open page.
    const tabs = (await api.tabs.query({windowId:source.windowId}))
      .filter(tab => eligible(tab, source, origin, appOrigins))
      .sort((a,b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
    const selected = tabs[0];
    if (selected && (tabs.length === 1 || selected.lastAccessed > (tabs[1].lastAccessed ?? 0))) {
      target = {tabId:selected.id};
    }
  }
  if (op === 'capabilities' && !target) return {version:1, available:true, actions:['open'], reason:null};
  if (!target) throw Error('NO_RECENT_WEB_TAB');
  if (signal.aborted) throw Error('BROWSER_CANCELLED');
  if (!pinned) await api.storage.session.set({[key]:target});
  return sendBrowser(target, key, op, payload.request, signal, origin, appOrigins);
}

// Only exact authorized application origins can use the bridge: the two
// default loopback dev origins (origins.js) or origins the user explicitly
// listed in the extension options. Authorization happens at connect time,
// before anything is sent back: an unauthorized origin gets a silent
// disconnect with no message at all, so it cannot even fingerprint the
// extension's presence. High-privilege operations (browser, login,
// background-job, http proxy) all sit behind this same sender check
// (extension id, top frame, real tab, exact origin allowlist).
api.runtime.onConnect.addListener(port => {
  let origin;
  try { origin = new URL(port.sender.url).origin; } catch { port.disconnect(); return; }
  if ((port.sender.id != null && port.sender.id !== api.runtime.id) ||
      (port.sender.frameId != null && port.sender.frameId !== 0) || !Number.isInteger(port.sender.tab?.id) || port.name !== 'wasm-agent-plan-v1') { port.disconnect(); return; }
  let started = false, reader, pulling = false, appOrigins = [];
  const abort = new AbortController();
  const send = message => { try { port.postMessage(message); } catch { abort.abort(); } };
  port.onDisconnect.addListener(() => { abort.abort(); void reader?.cancel().catch(() => {}); });
  const authorized = (async () => {
    ({appOrigins = []} = await api.storage.local.get('appOrigins'));
    if (!allowedAppOrigin(origin, appOrigins)) { port.disconnect(); return false; }
    send({type: 'connected'});
    return true;
  })().catch(() => { try { port.disconnect(); } catch { /* already gone */ } return false; });
  port.onMessage.addListener(message => {
    void (async () => {
      if (!await authorized) return;
      if (message.type === 'ping') return;
      if (message.type === 'pull') {
        if (!reader || pulling) throw new Error('auth.bridge.invalid_stream');
        pulling = true;
        try { const chunk = await reader.read(); send({type: 'chunk', done: chunk.done, bytes: Array.from(chunk.value || [])}); }
        finally { pulling = false; }
        return;
      }
      if (started) throw new Error('auth.bridge.duplicate_provider_request');
      started = true;
      if (message.type === 'probe') { send({type:'result',value:{http:true,artifact:true,guestHttp:true,browser:true,background:backgroundJobsAvailable() ? 3 : 0}}); return; }
      if (message.type === 'background-job') {
        await backgroundJob(port.sender,message.payload,value=>send({type:'result',value}));
        return;
      }
      if (message.type === 'login') { send({type: 'result', value: await (message.payload?.device ? deviceLogin(message.payload?.host_id, abort.signal, send) : login(port, message.payload?.host_id))}); return; }
      if (message.type === 'browser') { send({type: 'result', value: await browser(origin, port.sender.tab, [...DEFAULT_APP_ORIGINS, ...appOrigins], message.payload, abort.signal)}); return; }
      if (message.type !== 'http') throw new Error('auth.bridge.unknown_provider_operation');
      const response = await openRequest(message.payload, abort.signal);
      if (message.payload.route === 'guest-http') {
        reader = (response.body ?? new ReadableStream({start: controller => controller.close()})).getReader();
        send({type:'ready',url:response.url,status:response.status,headers:guestResponseHeaders(response)});
      } else if (['responses','chat','codex_responses','artifact'].includes(message.payload.route) || (message.payload.route === 'provider' && message.payload.stream === true)) { reader = response.body.getReader(); send({type: 'ready', ...(message.payload.route === 'artifact' ? {url:response.url} : {})}); }
      else send({type: 'result', value: await response.json()});
    })().catch(error => {
      abort.abort(); void reader?.cancel().catch(() => {});
      send({error: error instanceof TypeError || error instanceof SyntaxError ? 'auth.bridge.network_or_format' : error.message, status: error.status, retry_after_ms: error.retry_after_ms});
    });
  });
});
