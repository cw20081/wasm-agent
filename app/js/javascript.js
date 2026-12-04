globalThis.wasmAgentRunJavaScript = (source, signal) => new Promise((resolve, reject) => {
  if (signal.aborted) { reject(Error('JS_CANCELLED')); return; }
  const {code, input} = JSON.parse(source);
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.sandbox = 'allow-scripts';
  frame.src = new URL('pwa/js-sandbox.html', document.baseURI).href;
  const channel = new MessageChannel();
  const finish = (error, output) => {
    frame.remove();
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
  document.body.append(frame);
});
