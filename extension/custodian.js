// Tier-A custodian host wiring for the background executor.
//
// The queue (runtime/job-queue.js) owns ticket verification, the KEK,
// sealed credentials and the audit chain in the extension origin. This
// module only provides the executor host surface: per-job network
// authorization, browser forwarding with custodian-side origin
// re-validation, sub-ticket creation and the JS sandbox (via the queue).
const api = globalThis.browser ?? globalThis.chrome;

// Browser targets owned by background tickets, keyed by ticketId. The
// content-script protocol is the same one the foreground companion uses
// (wasm-agent-browser-target-v1); origin allowlisting is re-checked here
// against the ticket scope by the queue before browserCall is invoked,
// and the observed tab origin is checked again below.
const targets = new Map();

async function sendToTab(tabId, owner, op, request) {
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
    if (['inspect', 'action'].includes(op)) {
      const {binding} = request?.request ?? {};
      if (binding?.tab_id !== tabId || binding.origin !== origin) throw Error('STALE_SNAPSHOT');
    }
    const response = await api.tabs.sendMessage(tabId, {
      type: 'wasm-agent-browser-target-v1', tabId, origin, owner, op, request,
    }, {frameId: 0});
    if (!response || response.error) throw Error(response?.error ?? 'BG_NEEDS_ATTENTION');
    return response.value;
  }
}

export async function custodianBrowserCall(request) {
  const {op, ticketId} = request ?? {};
  const owner = 'background-ticket:' + ticketId;
  if (op === 'capabilities') {
    return {version: 1, available: true,
      actions: ['click', 'fill', 'select', 'scroll', 'navigate', 'submit'], reason: null};
  }
  if (op === 'open' || op === 'inspect_open') {
    const url = new URL(request.request?.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        ['auth.openai.com', 'chatgpt.com'].includes(url.hostname)) {
      throw Error('BG_NEEDS_ATTENTION');
    }
    if (op === 'inspect_open') return {risk: null};
    let tabId = targets.get(ticketId);
    const existing = tabId ? await api.tabs.get(tabId).catch(() => null) : null;
    if (existing) {
      await api.tabs.update(tabId, {url: url.href});
    } else {
      const tab = await api.tabs.create({url: url.href, active: false});
      tabId = tab.id;
      targets.set(ticketId, tabId);
    }
    return sendToTab(tabId, owner, 'snapshot', null);
  }
  const tabId = targets.get(ticketId);
  if (!tabId) throw Error('BG_NEEDS_ATTENTION');
  if (op === 'snapshot') return sendToTab(tabId, owner, 'snapshot', null);
  if (op === 'action' || op === 'inspect') {
    return sendToTab(tabId, owner, op, request);
  }
  if (op === 'end') {
    targets.delete(ticketId);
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
      javascript: p => host.javascript(p),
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
