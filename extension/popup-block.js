// Popup seal for agent-controlled tabs.
//
// The agent never controls a page-opened popup, so a controlled page must
// not be able to open one: a popup URL can carry data to a stranger origin
// without the stranger-origin card ever seeing it. Same-tab navigation and
// redirects stay allowed (the landing origin is gated as before); only
// new-tab/window navigations initiated by a controlled tab are sealed.
//
// Two enforcement layers, both outside the page's control:
// 1. A declarativeNetRequest session rule per controlled hostname blocks
//    main_frame requests initiated by that hostname in every tab except
//    the controlled tab(s) themselves. This stops the popup request
//    before it is sent, including form target=_blank POSTs. IP-literal
//    hostnames cannot be expressed as initiatorDomains, so they rely on
//    layer 2 plus the in-page guard (browser-page.js / popup-guard.js).
// 2. tabs.onCreated closes any tab whose opener is a controlled tab.
//    This also catches about:blank/data: popups that make no initial
//    network request.
const api = globalThis.browser ?? globalThis.chrome;
const stateKey = 'browserPopupGuardV1';
const ruleIdBase = 910000;
let queue = Promise.resolve();

const hostnameOf = url => {
  try {
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.hostname.toLowerCase() : null;
  } catch { return null; }
};
const isDomain = host => !!host && !host.includes(':') &&
  !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);

async function loadState() {
  try {
    const {[stateKey]: state} = await api.storage.session.get(stateKey);
    if (state && typeof state === 'object')
      return {tabs: state.tabs ?? {}, rules: state.rules ?? {}};
  } catch { /* storage unavailable in unit-test doubles */ }
  return {tabs: {}, rules: {}};
}

async function syncRules(state) {
  const dnr = api.declarativeNetRequest;
  if (!dnr?.updateSessionRules) return;
  const byHost = new Map();
  for (const [tabId, host] of Object.entries(state.tabs)) {
    if (!isDomain(host)) continue;
    if (!byHost.has(host)) byHost.set(host, []);
    byHost.get(host).push(Number(tabId));
  }
  const used = new Set(Object.values(state.rules));
  const rules = {};
  const addRules = [];
  for (const [host, tabIds] of byHost) {
    let id = state.rules[host];
    if (!Number.isInteger(id)) {
      id = ruleIdBase;
      while (used.has(id)) id++;
      used.add(id);
    }
    rules[host] = id;
    addRules.push({
      id,
      priority: 1,
      action: {type: 'block'},
      condition: {
        resourceTypes: ['main_frame'],
        initiatorDomains: [host],
        excludedTabIds: tabIds.sort((a, b) => a - b),
      },
    });
  }
  const removeRuleIds = [...new Set(Object.values(state.rules))];
  await dnr.updateSessionRules({removeRuleIds, addRules});
  state.rules = rules;
}

function update(mutator) {
  const run = queue.then(async () => {
    const state = await loadState();
    const changed = mutator(state);
    if (!changed) return;
    await syncRules(state);
    try { await api.storage.session.set({[stateKey]: state}); } catch { /* see loadState */ }
  });
  queue = run.catch(() => {});
  return run;
}

// Protect before navigating the tab to `url`, so a popup fired during
// page load is already sealed. Throws if the network layer cannot be
// installed for a domain hostname; callers abort the open rather than
// run unsealed.
export function protectBrowserTab(tabId, url) {
  if (!Number.isInteger(tabId)) return Promise.resolve();
  const host = hostnameOf(url);
  return update(state => {
    if (state.tabs[tabId] === host) return false;
    if (host) state.tabs[tabId] = host;
    else delete state.tabs[tabId];
    return true;
  });
}

export function unprotectBrowserTab(tabId) {
  if (!Number.isInteger(tabId)) return Promise.resolve();
  return update(state => {
    if (!(tabId in state.tabs)) return false;
    delete state.tabs[tabId];
    return true;
  });
}

api.tabs?.onCreated?.addListener(tab => {
  if (!Number.isInteger(tab?.id) || !Number.isInteger(tab?.openerTabId)) return;
  void (async () => {
    await queue;
    const state = await loadState();
    if (tab.openerTabId in state.tabs && !(tab.id in state.tabs))
      await api.tabs.remove(tab.id).catch(() => {});
  })();
});
api.tabs?.onUpdated?.addListener((tabId, change) => {
  if (!change?.url) return;
  const host = hostnameOf(change.url);
  if (!host) return; // about:blank between protect and navigation
  void update(state => {
    if (!(tabId in state.tabs) || state.tabs[tabId] === host) return false;
    state.tabs[tabId] = host;
    return true;
  }).catch(() => {});
});
api.tabs?.onRemoved?.addListener(tabId => {
  void unprotectBrowserTab(tabId).catch(() => {});
});
