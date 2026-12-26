// Popup seal for agent-controlled tabs, scoped to those tabs only.
//
// The agent never controls a page-opened popup, so a controlled page must
// not be able to open one: a popup URL can carry data to a stranger origin
// without the stranger-origin card ever seeing it. Same-tab navigation and
// redirects stay allowed (the landing origin is gated as before).
//
// Scope rule: only a tab the agent currently controls is sealed. Tabs the
// user opened themselves — including other tabs of the same site — are
// never touched, and releasing control unseals the tab immediately. An
// earlier design blocked at the network layer by initiator hostname,
// which also blocked the user's own tabs of that site; declarativeNetRequest
// cannot tell which tab initiated a new-tab request, so that layer is gone.
//
// Enforcement, all keyed by the controlled tab id:
// 1. A main-world guard injected into the controlled tab only (never into
//    unrelated pages). It wraps window.open / form submit and capture-phase
//    link/form targets while the seal flag is on; unprotect flips the flag
//    off in the live document, so the user regains popups at once without
//    reloading. The wrapper stays configurable: page code that overwrites
//    it is caught by layer 2, and locking the property down would keep
//    punishing the user after release.
// 2. tabs.onCreated closes any tab whose opener is a controlled tab. This
//    is the backstop for popups fired before the guard could be injected
//    (page-load inline scripts) or after page code removed the wrapper.
//    Such a popup's initial request may already have been sent before the
//    tab closes; that residual is documented in docs/wiki/limitations.md.
const api = globalThis.browser ?? globalThis.chrome;
const stateKey = 'browserPopupGuardV1';
let queue = Promise.resolve();

async function loadState() {
  try {
    const {[stateKey]: state} = await api.storage.session.get(stateKey);
    if (state && typeof state === 'object') return {tabs: state.tabs ?? {}};
  } catch { /* storage unavailable in unit-test doubles */ }
  return {tabs: {}};
}

function update(mutator) {
  const run = queue.then(async () => {
    const state = await loadState();
    const changed = mutator(state);
    if (!changed) return state;
    try { await api.storage.session.set({[stateKey]: state}); } catch { /* see loadState */ }
    return state;
  });
  queue = run.catch(() => {});
  return run;
}

// Self-contained: serialized by scripting.executeScript into the page's
// main world. Installs once per document; `sealed` toggles enforcement so
// release takes effect in the live document without a reload.
function popupGuardMainWorld(sealed) {
  const key = '__wasmAgentPopupSeal';
  const sameTab = target =>
    !target || ['_self', '_parent', '_top'].includes(String(target).toLowerCase());
  let state = window[key];
  if (!state) {
    state = window[key] = {sealed: false};
    const originalOpen = window.open;
    window.open = function (url, target, features) {
      if (state.sealed && !sameTab(target ?? '_blank')) return null;
      return originalOpen.call(window, url, target, features);
    };
    const block = event => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    document.addEventListener('click', event => {
      if (!state.sealed) return;
      const path = event.composedPath?.() ?? [event.target];
      for (const el of path) {
        if (!(el instanceof Element)) continue;
        const target = el.getAttribute?.('formtarget') ??
          (el instanceof HTMLAnchorElement ? el.getAttribute('target') : null);
        if (target !== null && target !== undefined && !sameTab(target)) { block(event); return; }
      }
    }, true);
    document.addEventListener('submit', event => {
      if (state.sealed && !sameTab(event.target?.getAttribute?.('target'))) block(event);
    }, true);
    const formProto = window.HTMLFormElement?.prototype;
    if (formProto) {
      const originalSubmit = formProto.submit;
      formProto.submit = function () {
        if (state.sealed && !sameTab(this.getAttribute?.('target'))) return;
        return originalSubmit.call(this);
      };
      const originalRequestSubmit = formProto.requestSubmit;
      if (originalRequestSubmit) {
        formProto.requestSubmit = function (submitter) {
          const target = submitter?.getAttribute?.('formtarget') ??
            this.getAttribute?.('target');
          if (state.sealed && !sameTab(target)) return;
          return originalRequestSubmit.call(this, submitter);
        };
      }
    }
  }
  state.sealed = !!sealed;
}

async function setGuard(tabId, sealed) {
  if (!api.scripting?.executeScript) return;
  await api.scripting.executeScript({
    target: {tabId},
    world: 'MAIN',
    func: popupGuardMainWorld,
    args: [sealed],
  }).catch(() => {}); // about:blank / privileged pages: layer 2 still applies
}

// Register the tab as controlled and seal its current document. Callers
// protect before navigating; the onUpdated listener below re-seals each
// new document the controlled tab loads.
export async function protectBrowserTab(tabId, _url) {
  if (!Number.isInteger(tabId)) return;
  let added = false;
  await update(state => {
    if (state.tabs[tabId]) return false;
    state.tabs[tabId] = true;
    added = true;
    return true;
  });
  // Already-registered tabs keep their sealed guard (onUpdated re-seals
  // new documents); re-injecting on every operation would add latency.
  if (added) await setGuard(tabId, true);
}

export async function unprotectBrowserTab(tabId) {
  if (!Number.isInteger(tabId)) return;
  await update(state => {
    if (!(tabId in state.tabs)) return false;
    delete state.tabs[tabId];
    return true;
  });
  // Release must be immediate in the live document, not on next reload.
  await setGuard(tabId, false);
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
// A controlled tab loading a new document gets a fresh guard; unrelated
// tabs are never injected into.
api.tabs?.onUpdated?.addListener((tabId, change) => {
  if (!['loading', 'complete'].includes(change?.status) && !change?.url) return;
  void (async () => {
    await queue;
    const state = await loadState();
    if (tabId in state.tabs) await setGuard(tabId, true);
  })();
});
api.tabs?.onRemoved?.addListener(tabId => {
  void update(state => {
    if (!(tabId in state.tabs)) return false;
    delete state.tabs[tabId];
    return true;
  }).catch(() => {});
});
