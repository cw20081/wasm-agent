// Same wire protocol for Chrome and Firefox; no externally_connectable dependency.
(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin ||
        event.data?.type !== 'wasm-agent-plan-connect-v1' || event.ports.length !== 1) return;
    if (event.data.extensionId !== 'auto' && event.data.extensionId !== api.runtime.id) return;
    const page = event.ports[0];
    const port = api.runtime.connect({name: 'wasm-agent-plan-v1'});
    let closed = false;
    page.onmessage = message => {
      if (closed) return;
      if (message.data?.type === 'cancel') { closed = true; port.disconnect(); page.close(); }
      else port.postMessage(message.data);
    };
    port.onMessage.addListener(message => { if (!closed) page.postMessage(message); });
    port.onDisconnect.addListener(() => {
      void api.runtime.lastError;
      if (!closed) page.postMessage({error: 'auth.bridge.disconnected'});
      closed = true; page.close();
    });
    page.start();
    page.postMessage({type: 'connected'});
  });
})();
