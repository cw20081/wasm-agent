// Buffer ACP frames until the headless WASM installs its receiver.
const queued = [];
self.onmessage = event => queued.push(event.data);
try {
  const version = '__WORKER_VERSION__';
  const moduleUrl = new URL('./agent_runtime.js', self.location.href);
  const wasmUrl = new URL('./agent_runtime_bg.wasm', self.location.href);
  moduleUrl.searchParams.set('v', version);
  wasmUrl.searchParams.set('v', version);
  const {default: init} = await import(moduleUrl.href);
  await init({module_or_path: fetch(wasmUrl, {cache:'no-cache'})});
  self.onmessage = null;
  for (const data of queued) self.dispatchEvent(new MessageEvent('message', {data}));
  queued.length = 0;
} catch (error) {
  self.postMessage(JSON.stringify({jsonrpc:'2.0', method:'_wasm_agent/fatal',
    params:{message:'Agent WASM failed to initialize: ' + (error?.message || String(error))}}));
  self.close();
}
