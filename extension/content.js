// Same wire protocol for Chrome and Firefox; no externally_connectable dependency.
//
// The content script is injected into every http/https page because browser
// control needs a target-side script everywhere, but the bridge half must be
// invisible outside authorized app origins: on any other origin a connect
// attempt is silently ignored (no reply, no error, no runtime.Port), so a
// page cannot fingerprint the extension or reach the bridge. Keep the origin
// rules in sync with origins.js (content scripts cannot import modules).
(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  const defaultOrigins = ['http://127.0.0.1:8080', 'http://localhost:8080'];
  const loopbackHostnames = ['localhost', '127.0.0.1', '[::1]'];
  async function isAppOrigin() {
    const origin = location.origin;
    if (defaultOrigins.includes(origin)) return true;
    try {
      const url = new URL(origin);
      if (url.origin !== origin) return false;
      if (url.protocol !== 'https:' &&
          !(url.protocol === 'http:' && loopbackHostnames.includes(url.hostname))) return false;
      const {appOrigins = []} = await api.storage.local.get('appOrigins');
      return Array.isArray(appOrigins) && appOrigins.includes(origin);
    } catch { return false; }
  }
  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin ||
        event.data?.type !== 'wasm-agent-plan-connect-v1' || event.ports.length !== 1) return;
    if (event.data.extensionId !== 'auto' && event.data.extensionId !== api.runtime.id) return;
    const page = event.ports[0];
    // Buffer page messages until the runtime port exists: assigning the
    // handler only after the async origin check lost an early cancel
    // (and any ping), leaving a zombie connection behind.
    const queued = [];
    let forward = message => queued.push(message.data);
    page.onmessage = message => forward(message);
    page.start();
    void (async () => {
      // Unauthorized origin: stay silent. The page sees the same timeout as
      // when the extension is not installed at all.
      if (!await isAppOrigin()) return;
      const port = api.runtime.connect({name: 'wasm-agent-plan-v1'});
      let closed = false, connected = false;
      forward = message => {
        if (closed) return;
        if (message.data?.type === 'cancel') { closed = true; port.disconnect(); page.close(); }
        else port.postMessage(message.data);
      };
      for (const data of queued.splice(0)) forward({data});
      // {type:'connected'} comes from the background only after it re-checks
      // the sender origin against the allowlist; never answer it here.
      port.onMessage.addListener(message => {
        if (message?.type === 'connected') connected = true;
        if (!closed) page.postMessage(message);
      });
      port.onDisconnect.addListener(() => {
        void api.runtime.lastError;
        // A disconnect before 'connected' means authorization failed; report
        // nothing so the failure is indistinguishable from no extension.
        if (!closed && connected) page.postMessage({error: 'auth.bridge.disconnected'});
        closed = true; page.close();
      });
    })();
  });
})();
