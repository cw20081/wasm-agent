(() => {
const key = 'wasm-agent.run-javascript';
const pending = new Set();
globalThis.wasmAgentJavaScriptEnabled = () => {
  try { return localStorage.getItem(key) === 'on'; }
  catch { return false; }
};
const refresh = () => {
  if (!globalThis.wasmAgentJavaScriptEnabled()) {
    for (const cancel of pending) cancel();
  }
  window.dispatchEvent(new Event('wasm-agent-javascript-change'));
};
globalThis.wasmAgentSetJavaScriptEnabled = enabled => {
  if (enabled === true) localStorage.setItem(key,'on');
  else localStorage.removeItem(key);
  refresh();
};
window.addEventListener('storage', event => {
  if (event.key === key || event.key === null) refresh();
});
globalThis.wasmAgentRunJavaScript = (source, signal, onTool) => new Promise((resolve, reject) => {
  if (!globalThis.wasmAgentJavaScriptEnabled()) { reject(Error('JS_DISABLED')); return; }
  if (signal.aborted) { reject(Error('JS_CANCELLED')); return; }
  const {code, input} = JSON.parse(source);
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.sandbox = 'allow-scripts';
  const channel = new MessageChannel();
  let blobUrl = null;
  const finish = (error, output) => {
    if (!pending.delete(disable)) return;
    frame.remove();
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    channel.port1.close();
    channel.port2.close();
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    if (error) reject(Error(error));
    else if (!globalThis.wasmAgentJavaScriptEnabled()) reject(Error('JS_DISABLED'));
    else resolve(output);
  };
  const disable = () => finish('JS_DISABLED');
  pending.add(disable);
  const abort = () => finish('JS_CANCELLED');
  // Overall cap, approval cards included; computation idle time is
  // bounded separately inside the sandbox document.
  const timer = setTimeout(() => finish('JS_SANDBOX_TIMEOUT'), 180000);
  signal.addEventListener('abort', abort, {once:true});
  channel.port1.onmessage = ({data}) => {
    if (data?.tool) {
      const {id, name, args} = data.tool;
      const reply = result => {
        if (pending.has(disable)) channel.port1.postMessage({toolResult: {id, ...result}});
      };
      if (typeof onTool !== 'function' || typeof name !== 'string' || name.length > 128) {
        reply({ok: false, error: 'JS_TOOLS_UNAVAILABLE'});
        return;
      }
      let argsJson;
      try { argsJson = JSON.stringify(args ?? {}); } catch { argsJson = null; }
      if (argsJson === null || argsJson.length > 65536) {
        reply({ok: false, error: 'JS_TOOL_ARGS_LIMIT'});
        return;
      }
      Promise.resolve()
        .then(() => onTool(name, argsJson))
        .then(value => reply({ok: true, value: String(value)}))
        .catch(error => reply({ok: false, error: String(error?.message ?? error).slice(0, 1024)}));
      return;
    }
    const output = data?.output;
    if (typeof output !== 'string' || new TextEncoder().encode(output).length > 65536) {
      finish(typeof data?.error === 'string' ? data.error.slice(0,1024) : 'JS_INVALID_RESULT');
      return;
    }
    try { JSON.parse(output); }
    catch { finish('JS_INVALID_RESULT'); return; }
    finish(null, output);
  };
  frame.onload = () => {
    if (!pending.has(disable)) return;
    if (!globalThis.wasmAgentJavaScriptEnabled()) return disable();
    frame.contentWindow.postMessage({type:'wasm-agent-js', code, input}, '*', [channel.port2]);
  };
  // Load the sandbox document through a blob URL: navigating an
  // opaque-origin (sandboxed) iframe straight to the same-origin document
  // is blocked by Firefox's CORP check under COEP require-corp, whatever
  // Cross-Origin-Resource-Policy value the document carries. A blob URL
  // keeps the opaque origin and the document's own CSP, without the
  // network navigation.
  fetch(new URL('pwa/js-sandbox.html', document.baseURI).href)
    .then(response => {
      if (!response.ok) throw Error('JS_SANDBOX_LOAD');
      return response.text();
    })
    .then(html => {
      if (!pending.has(disable)) return;
      blobUrl = URL.createObjectURL(new Blob([html], {type: 'text/html'}));
      frame.src = blobUrl;
      document.body.append(frame);
    })
    .catch(() => finish('JS_SANDBOX_LOAD'));
});
})();
