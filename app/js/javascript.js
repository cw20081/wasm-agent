globalThis.wasmAgentRunJavaScript = (source, signal) => new Promise((resolve, reject) => {
  if (signal.aborted) { reject(Error('JS_CANCELLED')); return; }
  const {code, input} = JSON.parse(source);
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.sandbox = 'allow-scripts';
  const channel = new MessageChannel();
  let blobUrl = null;
  const finish = (error, output) => {
    frame.remove();
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    channel.port1.close();
    channel.port2.close();
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    if (error) reject(Error(error));
    else resolve(output);
  };
  const abort = () => finish('JS_CANCELLED');
  const timer = setTimeout(() => finish('JS_SANDBOX_TIMEOUT'), 4500);
  signal.addEventListener('abort', abort, {once:true});
  channel.port1.onmessage = ({data}) => {
    const output = data?.output;
    if (typeof output !== 'string' || new TextEncoder().encode(output).length > 65536) {
      finish(typeof data?.error === 'string' ? data.error.slice(0,512) : 'JS_INVALID_RESULT');
      return;
    }
    try { JSON.parse(output); }
    catch { finish('JS_INVALID_RESULT'); return; }
    finish(null, output);
  };
  frame.onload = () => frame.contentWindow.postMessage({type:'wasm-agent-js', code, input}, '*', [channel.port2]);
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
      if (signal.aborted) return;
      blobUrl = URL.createObjectURL(new Blob([html], {type: 'text/html'}));
      frame.src = blobUrl;
      document.body.append(frame);
    })
    .catch(() => finish('JS_SANDBOX_LOAD'));
});
