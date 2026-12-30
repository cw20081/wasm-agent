// Tier-A custodian host wiring for the background executor.
//
// The queue (runtime/job-queue.js) owns ticket verification, the KEK,
// sealed credentials and the audit chain in the extension origin. This
// module only provides the executor host surface: per-job network
// authorization, browser forwarding with custodian-side origin
// re-validation and sub-ticket creation.
import './browser-page.js';
import {protectBrowserTab, unprotectBrowserTab} from './popup-block.js';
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
    await protectBrowserTab(tabId, tab.url);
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
  const {browserControl} = await api.storage.local.get('browserControl');
  if (browserControl?.paused && op !== 'end') throw Error('BROWSER_CONTROL_PAUSED');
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
    if (risk) throw Error('BG_NEEDS_ATTENTION browser risk filter matched (' + risk + '); user review required in the foreground, action not executed');
    if (op === 'inspect_open') return {risk};
    const incognito=windowOptions?.private===true;
    const focused=windowOptions?.foreground===true;
    if (incognito && !await api.extension.isAllowedIncognitoAccess()) {
      throw Error('PRIVATE_WINDOW_PERMISSION_REQUIRED');
    }
    let tabId = targets.get(ticketId);
    const existing = tabId ? await api.tabs.get(tabId).catch(() => null) : null;
    if (existing) {
      await protectBrowserTab(tabId, url.href);
      try {
        await api.tabs.update(tabId, {url: url.href});
      } catch (error) {
        targets.delete(ticketId);
        await unprotectBrowserTab(tabId).catch(() => {});
        await api.tabs.remove(tabId).catch(() => {});
        throw error;
      }
      if (focused) await api.windows.update(existing.windowId,{focused:true});
    } else {
      // Popup window (like the foreground companion) so the page has a
      // real layout viewport while the app tab stays in front; an
      // inactive tab reports obscured nodes and cannot be clicked.
      // Created blank, popup-sealed, then navigated.
      let tab = null;
      try {
        const win = await api.windows.create(
          {url: 'about:blank', type: 'popup', width: 900, height: 720, focused, incognito});
        tab = win?.tabs?.[0] ?? null;
      } catch { /* fall through to a plain tab */ }
      if (!tab && incognito) throw Error('PRIVATE_WINDOW_UNAVAILABLE');
      if (!tab) tab = await api.tabs.create({url: 'about:blank', active: focused});
      tabId = tab.id;
      try {
        await protectBrowserTab(tabId, url.href);
        await api.tabs.update(tabId, {url: url.href});
      } catch (error) {
        await unprotectBrowserTab(tabId).catch(() => {});
        await api.tabs.remove(tabId).catch(() => {});
        throw error;
      }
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
    if (inspection.risk) throw Error('BG_NEEDS_ATTENTION browser risk filter matched (' + inspection.risk + '); user review required in the foreground, action not executed');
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
    await unprotectBrowserTab(tabId).catch(() => {});
    // Close the popup/tab the background job opened; it must not linger
    // over the user's windows after the run finishes.
    if (!browserControl?.paused) await api.tabs.remove(tabId).catch(() => {});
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
      waitRevoked: () => host.waitRevoked(),
      subticket: p => host.createSubticket(p),
      browser: p => host.browser(p),
      plugin: p => host.plugin(p),
      audit: p => host.audit(p.type, p.detail),
    };
    const handler = handlers[action];
    if (!handler) throw Error('BG_NEEDS_ATTENTION');
    return JSON.stringify(await handler(params) ?? null);
  };
}

export function clearHostGlobals() {
  globalThis.wasmAgentAuthorizeNetwork = async () => {
    throw Error('BG_NETWORK_AUTHORIZATION_REQUIRED');
  };
  delete globalThis.wasmAgentBackgroundHost;
}
clearHostGlobals();
