// Tier-A custodian host wiring for the background executor.
//
// The queue (runtime/job-queue.js) owns ticket verification, the KEK,
// sealed credentials and the audit chain in the extension origin. This
// module only provides the executor host surface: per-job network
// authorization, browser forwarding with custodian-side origin
// re-validation, sub-ticket creation and the JS sandbox (via the queue).
import './browser-page.js';
const api = globalThis.browser ?? globalThis.chrome;

// Browser targets owned by background tickets, keyed by ticketId. The
// content-script protocol is the same one the foreground companion uses
// (wasm-agent-browser-target-v1); origin allowlisting is re-checked here
// against the ticket scope by the queue before browserCall is invoked,
// and the observed tab origin is checked again below.
const targets = new Map();

// Explicit revocation error: the queue hands over scope ∩ current
// grants as allowedOrigins and the revoked remainder separately, so a
// tab that landed on a revoked origin (redirect, page-JS navigation)
// is named as revoked/unsynced, not a generic scope denial.
function originGateError(origin, revokedOrigins, grantsSynced) {
  if (!revokedOrigins?.includes(origin)) return null;
  return Error(grantsSynced === false
    ? `BG_ORIGIN_GRANTS_UNSYNCED: 尚未同步目前網域授權清單到背景 custodian，拒絕存取 ${origin}；開啟 app 後將自動同步`
    : `BG_ORIGIN_REVOKED: ${origin} 的網域授權已撤銷，背景 ticket 不得存取；重新授權後同一排程可恢復執行`);
}

async function sendToTab(tabId, owner, op, request, allowedOrigins, revokedOrigins, grantsSynced) {
  const deadline = Date.now() + 8000;
  while (true) {
    const tab = await api.tabs.get(tabId).catch(() => null);
    if (!tab) throw Error('BG_NEEDS_ATTENTION');
    if (tab.status === 'loading' || (tab.pendingUrl && tab.pendingUrl !== tab.url)) {
      if (op !== 'snapshot' && op !== 'capabilities') throw Error('STALE_SNAPSHOT');
      if (Date.now() >= deadline) throw Error('TARGET_LOADING');
      await new Promise(resolve => setTimeout(resolve, 200));
      continue;
    }
    const origin = new URL(tab.url).origin;
    const gateError = originGateError(origin, revokedOrigins, grantsSynced);
    if (gateError) throw gateError;
    if (!allowedOrigins?.includes(origin)) throw Error(`BG_NETWORK_AUTHORIZATION_REQUIRED: ${origin} (background browser redirect)`);
    if (['inspect', 'action'].includes(op)) {
      const {binding} = request?.request ?? {};
      if (binding?.tab_id !== tabId || binding.origin !== origin) throw Error('STALE_SNAPSHOT');
    }
    let response;
    try {
      response = await api.tabs.sendMessage(tabId, {
        type: 'wasm-agent-browser-target-v1', tabId, origin, owner, op, request, allowedOrigins,
      }, {frameId: 0});
    } catch (error) {
      // Fresh tab: content script may not be injected yet. Retry until
      // the deadline instead of failing browser_open outright.
      if (Date.now() < deadline &&
          /establish connection|Receiving end does not exist|No matching message handler/i
            .test(String(error?.message ?? error))) {
        await new Promise(resolve => setTimeout(resolve, 250));
        continue;
      }
      throw Error('BG_NEEDS_ATTENTION');
    }
    if (!response || response.error) throw Error(response?.error ?? 'BG_NEEDS_ATTENTION');
    return response.value;
  }
}

export async function custodianBrowserCall(request) {
  const {op, ticketId, allowedOrigins, revokedOrigins, grantsSynced, windowOptions} = request ?? {};
  const owner = 'background-ticket:' + ticketId;
  if (op === 'capabilities') {
    return {version: 1, available: true,
      actions: ['click', 'fill', 'select', 'scroll', 'navigate', 'submit', 'back'], reason: null};
  }
  if (op === 'open' || op === 'inspect_open') {
    const url = new URL(request.request?.url);
    const gateError = originGateError(url.origin, revokedOrigins, grantsSynced);
    if (gateError) throw gateError;
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        !allowedOrigins?.includes(url.origin) ||
        ['auth.openai.com', 'chatgpt.com'].includes(url.hostname)) {
      throw Error('BG_NEEDS_ATTENTION');
    }
    const {browserRiskPolicy} = await api.storage.local.get('browserRiskPolicy');
    const risk=globalThis.wasmAgentBrowserNavigationRisk(url, browserRiskPolicy);
    if (risk) throw Error('BROWSER_CONFIRMATION_REQUIRED');
    if (op === 'inspect_open') return {risk};
    const incognito=windowOptions?.private===true;
    const focused=windowOptions?.foreground===true;
    if (incognito && !await api.extension.isAllowedIncognitoAccess()) {
      throw Error('PRIVATE_WINDOW_PERMISSION_REQUIRED');
    }
    let tabId = targets.get(ticketId);
    const existing = tabId ? await api.tabs.get(tabId).catch(() => null) : null;
    if (existing) {
      await api.tabs.update(tabId, {url: url.href});
      if (focused) await api.windows.update(existing.windowId,{focused:true});
    } else {
      // Popup window (like the foreground companion) so the page has a
      // real layout viewport while the app tab stays in front; an
      // inactive tab reports obscured nodes and cannot be clicked.
      let tab = null;
      try {
        const win = await api.windows.create(
          {url: url.href, type: 'popup', width: 900, height: 720, focused, incognito});
        tab = win?.tabs?.[0] ?? null;
      } catch { /* fall through to a plain tab */ }
      if (!tab && incognito) throw Error('PRIVATE_WINDOW_UNAVAILABLE');
      if (!tab) tab = await api.tabs.create({url: url.href, active: focused});
      tabId = tab.id;
      targets.set(ticketId, tabId);
    }
    return sendToTab(tabId, owner, 'snapshot', null, allowedOrigins, revokedOrigins, grantsSynced);
  }
  const tabId = targets.get(ticketId);
  if (!tabId) throw Error('BG_NEEDS_ATTENTION');
  if (op === 'snapshot') return sendToTab(tabId, owner, 'snapshot', null, allowedOrigins, revokedOrigins, grantsSynced);
  if (op === 'action' || op === 'inspect') {
    // Tools layer wraps as {request:{version,binding,action}}; the
    // content script expects that inner object as message.request.
    const inspection = await sendToTab(tabId, owner, 'inspect', request.request, allowedOrigins, revokedOrigins, grantsSynced);
    if (inspection.risk) throw Error('BROWSER_CONFIRMATION_REQUIRED');
    // Click/submit destination on a revoked origin: refuse before the
    // action executes (the content script's scopedOrigins check is the
    // second layer; this names the revocation).
    // Unknown-destination click in a ticket-scoped session: page JS
    // could navigate anywhere. Refuse like back (the content script
    // also refuses; this guards an older content script).
    const actionType = request.request?.request?.action?.type ?? request.request?.action?.type;
    if (actionType === 'click' && typeof inspection.destination !== 'string')
      throw Error('BG_NETWORK_AUTHORIZATION_REQUIRED');
    if (typeof inspection.destination === 'string') {
      let destinationOrigin = null;
      try { destinationOrigin = new URL(inspection.destination).origin; } catch { /* content script validates */ }
      const gateError = destinationOrigin &&
        originGateError(destinationOrigin, revokedOrigins, grantsSynced);
      if (gateError) throw gateError;
    }
    return op === 'inspect' ? inspection : sendToTab(tabId, owner, op, request.request, allowedOrigins, revokedOrigins, grantsSynced);
  }
  if (op === 'end') {
    targets.delete(ticketId);
    // Close the popup/tab the background job opened; it must not linger
    // over the user's windows after the run finishes.
    await api.tabs.remove(tabId).catch(() => {});
    return null;
  }
  throw Error('BG_NEEDS_ATTENTION');
}

// Install the executor host globals for one run. Network authorization is
// per-job (ticket origins) — the old global grant list no longer
// authorizes background traffic.
export function installHostGlobals(host) {
  globalThis.wasmAgentAuthorizeNetwork = async value => host.authorizeNetwork(value);
  globalThis.wasmAgentBackgroundHost = async (action, source) => {
    const params = JSON.parse(source);
    const handlers = {
      subticket: p => host.createSubticket(p),
      browser: p => host.browser(p),
      plugin: p => host.plugin(p),
      javascript: p => host.javascript(p),
      audit: p => host.audit(p.type, p.detail),
    };
    const handler = handlers[action];
    if (!handler) throw Error('BG_NEEDS_ATTENTION');
    return JSON.stringify(await handler(params) ?? null);
  };
}

// run_javascript sandbox for background tickets. Extension-page CSP
// forbids eval/Function and blob-module imports in workers, so the code
// runs in a manifest sandbox page (unique origin, sandbox CSP,
// like the app's js-sandbox.html) which spawns a disposable blob Worker
// with network surfaces removed. Firefox event page has a DOM; Chrome
// MV3 delegates to the offscreen document (plugin-offscreen.js), which
// runs this same function there.


export async function custodianJavascriptCall(request) {
  if (typeof document === 'undefined') {
    // Chrome MV3 service worker: delegate to the offscreen document.
    if (!api.offscreen?.createDocument) throw Error('BG_NEEDS_ATTENTION');
    try {
      await api.offscreen.createDocument({
        url: 'plugin-offscreen.html', reasons: ['WORKERS'],
        justification: 'Run ticket-scoped run_javascript sandbox for a background job',
      });
    } catch (error) {
      if (!String(error?.message ?? error).includes('single offscreen')) throw error;
    }
    const response = await api.runtime.sendMessage(
      {type: 'wasm-agent-js-run-v1', request});
    if (!response || response.error) throw Error(response?.error ?? 'BG_NEEDS_ATTENTION');
    return response.result;
  }
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.sandbox = 'allow-scripts';
    frame.referrerPolicy = 'no-referrer';
    const channel = new MessageChannel();
    const finish = (error, output) => {
      clearTimeout(timer);
      channel.port1.close();
      frame.remove();
      if (error) reject(Error(error));
      else resolve(output);
    };
    const timer = setTimeout(() => finish('JS_SANDBOX_TIMEOUT'), 6000);
    channel.port1.onmessage = ({data}) => {
      if (data?.error) finish(data.error);
      else if (typeof data?.output !== 'string' || data.output.length > 65536) {
        finish('JS_INVALID_RESULT');
      } else finish(null, data.output);
    };
    frame.onload = () => {
      frame.contentWindow.postMessage(
        {type: 'wasm-agent-js', code: request.code, input: request.input},
        '*', [channel.port2]);
    };
    // Manifest sandbox page: unique origin, eval/blob allowed by the
    // sandbox CSP, no extension API access.
    frame.src = api.runtime.getURL('js-sandbox.html');
    document.documentElement.append(frame);
  });
}

export function clearHostGlobals() {
  globalThis.wasmAgentAuthorizeNetwork = async () => {
    throw Error('BG_NETWORK_AUTHORIZATION_REQUIRED');
  };
  delete globalThis.wasmAgentBackgroundHost;
}
clearHostGlobals();
