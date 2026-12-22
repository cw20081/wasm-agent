// Main-world popup guard, injected at document_start into every page but
// inert until the agent controls the tab (the blue control frame marker
// is present). It overrides window.open before page code can save the
// original reference; the network/child-tab layers in popup-block.js are
// the enforcement backstop if page code removes the marker.
(() => {
  'use strict';
  if (window.__wasmAgentPopupGuard) return;
  Object.defineProperty(window, '__wasmAgentPopupGuard', {value: true});
  let latched = false;
  // Latch once controlled: the visual frame marker expires after 120s,
  // but the seal must not lapse while the tab remains agent-controlled.
  const controlled = () => latched ||
    (latched = !!document.querySelector?.('[data-wasm-agent-browser-ui]'));
  const sameTab = target =>
    !target || ['_self', '_parent', '_top'].includes(String(target).toLowerCase());
  const originalOpen = window.open;
  const guardedOpen = function (url, target, features) {
    if (controlled() && !sameTab(target ?? '_blank')) return null;
    return originalOpen.call(window, url, target, features);
  };
  try {
    Object.defineProperty(window, 'open',
      {value: guardedOpen, writable: false, configurable: false});
  } catch { window.open = guardedOpen; }
  const block = event => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  document.addEventListener('click', event => {
    if (!controlled()) return;
    const path = event.composedPath?.() ?? [event.target];
    for (const el of path) {
      if (!(el instanceof Element)) continue;
      const target = el.getAttribute?.('formtarget') ??
        (el instanceof HTMLAnchorElement ? el.getAttribute('target') : null);
      if (target !== null && target !== undefined && !sameTab(target)) { block(event); return; }
    }
  }, true);
  document.addEventListener('submit', event => {
    if (controlled() && !sameTab(event.target?.getAttribute?.('target'))) block(event);
  }, true);
  const formProto = window.HTMLFormElement?.prototype;
  if (formProto) {
    const originalSubmit = formProto.submit;
    formProto.submit = function () {
      if (controlled() && !sameTab(this.getAttribute?.('target'))) return;
      return originalSubmit.call(this);
    };
    const originalRequestSubmit = formProto.requestSubmit;
    if (originalRequestSubmit) {
      formProto.requestSubmit = function (submitter) {
        const target = submitter?.getAttribute?.('formtarget') ??
          this.getAttribute?.('target');
        if (controlled() && !sameTab(target)) return;
        return originalRequestSubmit.call(this, submitter);
      };
    }
  }
})();
