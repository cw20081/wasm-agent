// Structured message IDs are translated at the application boundary.
const bridgeText = (id, args = {}) => globalThis.wasmAgentTranslate?.(id, args) ?? id;
const bridgeError = message => {
  const browserErrors={USERSCRIPT_TARGET_PAIRING_TIMEOUT:'browser.userscript.pairing_timeout',USERSCRIPT_TARGET_NOT_PAIRED_REUSE_BLOCKED:'browser.userscript.pairing_retry_blocked',USERSCRIPT_PRIVATE_UNSUPPORTED_ADGUARD:'browser.userscript.adguard_private_unsupported'};
  if (Object.hasOwn(browserErrors,message)) return bridgeText(browserErrors[message]);
  const match = /^(auth\.[a-z0-9_.]+):(\d+)$/.exec(message);
  return match ? bridgeText(match[1], {status:match[2]}) : message.startsWith('auth.') ? bridgeText(message) : message;
};
// Shared page -> content script -> extension Port protocol for Chrome and Firefox.
window.wasmAgentPlanLock = () => new Promise((resolve, reject) => {
  if (!navigator.locks) { reject(new Error(bridgeText('auth.bridge.web_locks_unavailable'))); return; }
  navigator.locks.request('wasm-agent/chatgpt-plan', () => new Promise(release => resolve(release))).catch(reject);
});
// MV3 service workers are killed after ~30s idle and a cold wake can lose
// the first connect; a hidden app tab also gets its heartbeat timers
// throttled to once a minute, so the worker can die mid-operation and the
// port disconnects. Retry only where replay is safe: failures before the
// operation was dispatched (nothing executed yet) always retry, failures
// after dispatch retry only for read-only operations. Actions, logins,
// background jobs and HTTP requests are never replayed -- they may already
// have taken effect, and the caller must see the real error.
const bridgeRetryable = (operation, json, error) => {
  if (!['auth.bridge.not_found', 'auth.bridge.disconnected', 'auth.bridge.timeout'].includes(error?.code))
    return false;
  if (!error.dispatched) return true;
  if (operation === 'probe') return true;
  if (operation !== 'browser') return false;
  try { return ['capabilities', 'snapshot', 'inspect', 'inspect_open'].includes(JSON.parse(json).op); }
  catch { return false; }
};
window.wasmAgentPlan = (extensionId, operation, json, onDownloadProgress, beforeDispatch, traceHandle) => {
let cancelAttempt, cancelled = false;
// Capture the originating workspace just once; retries must not inherit a
// different tab/workspace selection or a debug switch enabled mid-request.
let diagnostic;
try { diagnostic = globalThis.wasmAgentDebugBridge?.(extensionId==='userscript'?'userscript':'extension',operation,traceHandle); } catch {}
const log = (status, reason) => { try { diagnostic?.(status, reason); } catch {} };
const attempt = () => new Promise((resolve, reject) => {
  if (!['login', 'http', 'browser', 'probe', 'background-job'].includes(operation)) { reject(new Error(bridgeText('auth.bridge.invalid_operation'))); return; }
  let traced = false;
  const channel = new MessageChannel();
  const port = channel.port1;
  let closed = false, settled = false, waiting, failure, connected = false, panel, dispatched = false;
  const show = text => { if (!panel) { panel = document.createElement('div'); panel.style.cssText = 'position:fixed;z-index:2147483647;top:1em;right:1em;background:white;color:black;padding:1em;max-width:90vw;font:16px sans-serif'; document.body.append(panel); } panel.textContent = text; };
  const heartbeat = setInterval(() => { if (!closed) port.postMessage({type: 'ping'}); }, 15000);
  let timer = setTimeout(() => fail('auth.bridge.not_found'), 5000);
  const cancel = () => {
    if (closed) return;
    closed = true; clearTimeout(timer); clearInterval(heartbeat); panel?.remove();
    port.postMessage({type: 'cancel'}); port.close();
  };
  function fail(message, status, retry_after_ms) {
    if (closed) return;
    // Raw exception/provider text never enters the logger.
    const reason = message==='auth.bridge.canceled'?'cancelled':message==='auth.bridge.timeout'?'timeout':
      ['auth.bridge.not_found','auth.bridge.disconnected'].includes(message)?'unavailable':'error';
    log(reason==='cancelled'?'cancelled':reason==='timeout'?'timeout':'failed',reason);
    failure = new Error(bridgeError(message));
    failure.code = message;
    failure.dispatched = dispatched;
    if (Number.isInteger(status) && status >= 400 && status <= 599) { failure.status = status; failure.retry_after_ms = retry_after_ms; }
    if (waiting) { waiting.reject(failure); waiting = undefined; }
    if (!settled) { settled = true; reject(failure); }
    cancel();
  }
  cancelAttempt = () => fail('auth.bridge.canceled');
  let activityMs = 180000;
  const armTimer = () => { clearTimeout(timer); timer = setTimeout(() => fail('auth.bridge.timeout'), activityMs); };
  port.onmessage = ({data: message}) => {
    if (closed || !message || typeof message !== 'object') return;
    if (message.type === 'diagnostic-v1') {
      // Never use claims about the source, workspace or operation in a frame,
      // and do not let diagnostics keep a stalled operation alive.
      if (traced && connected && dispatched) try { diagnostic.step(message.stage); } catch {}
      return;
    }
    // The timeout measures silence, not total duration: a long model
    // stream or download that keeps producing data must not be killed
    // at a fixed wall-clock deadline.
    if (connected && ['download-progress', 'progress'].includes(message.type)) armTimer();
    if (message.type === 'download-progress') { onDownloadProgress?.(message.loaded, message.total); return; }
    if (message.type === 'progress') { show(message.messageId ? bridgeText(message.messageId, message.args || {}) : message.text); return; }
    if (message.error) { fail(message.error, message.status, message.retry_after_ms); return; }
    if (message.type === 'connected') {
      if (connected || closed || cancelled) return;
      // Optional foreground capability recheck after even a delayed handshake.
      // The callback is local only, never serialized or sent to the companion.
      try { beforeDispatch?.(); } catch { fail('auth.bridge.canceled'); return; }
      connected = true; clearTimeout(timer);
      const payload = JSON.parse(json);
      const artifact = operation === 'http' && ['artifact','artifact-v2'].includes(payload.route);
      try {
        traced = diagnostic?.traceEnabled?.() === true;
        // The local logger aliases these short-lived ids. No workspace,
        // session or job identifier is added to the diagnostics protocol.
        diagnostic?.bindIds?.(operation === 'browser' ? payload?.session : undefined,
          operation === 'background-job' ? (payload?.request?.ticketId ?? payload?.request?.ticket?.ticketId ?? payload?.request?.id) : undefined);
      } catch {}
      log('connected');
      activityMs = operation === 'login' ? 960000 : artifact ? 900000 : 180000;
      armTimer();
      dispatched = true;
      port.postMessage({type: operation, payload, ...(traced ? {diagnostics:1} : {})}); return;
    }
    if (message.type === 'result') { if (connected) log('completed'); settled = true; resolve(JSON.stringify(message.value)); cancel(); }
    else if (message.type === 'ready') {
      if (connected) log('ready');
      settled = true; clearTimeout(timer);
      resolve({url:message.url,status:message.status,headers:message.headers,reader: {read() {
        if (failure) return Promise.reject(failure);
        if (closed) return Promise.resolve({done: true});
        return new Promise((resolve, reject) => { waiting = {resolve, reject}; armTimer(); port.postMessage({type: 'pull'}); });
      }}, cancel});
    } else if (message.type === 'chunk' && waiting) {
      clearTimeout(timer); // Backpressure between reads is not a stalled download.
      const current = waiting; waiting = undefined;
      current.resolve({done: message.done, value: new Uint8Array(message.bytes || [])});
      if (message.done) { if (connected) log('completed'); cancel(); }
    }
  };
  port.start();
  window.postMessage({type: extensionId === 'userscript' ? 'wasm-agent-userscript-connect-v1' : 'wasm-agent-plan-connect-v1', extensionId, locale: globalThis.document?.documentElement?.lang === 'zh-Hant' ? 'zh-Hant' : 'en'}, location.origin, [channel.port2]);
});
const promise = (async () => {
  for (let tries = 1; ; tries++) {
    try { return await attempt(); }
    catch (error) {
      if (cancelled || tries >= 3 || !bridgeRetryable(operation, json, error)) throw error;
      await new Promise(resolve => setTimeout(resolve, tries * 400));
      if (cancelled) throw error;
    }
  }
})();
promise.cancel = () => { cancelled = true; cancelAttempt?.(); };
return promise;
};

window.wasmAgentRpcFetch = async (companion, request, signal) => {
  const payload = {
    route:'agent-rpc', url:request.url, method:request.method,
    headers:[...request.headers], body:request.body ? await request.text() : '',
  };
  signal.throwIfAborted();
  const pending = window.wasmAgentPlan(companion, 'http', JSON.stringify(payload));
  const abort = () => pending.cancel();
  const cleanup = () => signal.removeEventListener('abort', abort);
  signal.addEventListener('abort', abort, {once:true});
  try {
    const opened = await pending;
    signal.throwIfAborted();
    if (!opened.reader || opened.url !== request.url || !Number.isInteger(opened.status))
      throw new Error(bridgeText('ui.proxy.unavailable'));
    if ([204,205].includes(opened.status)) {
      cleanup();
      opened.cancel();
      return new Response(null, {status:opened.status,headers:opened.headers});
    }
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const {done,value} = await opened.reader.read();
          if (done) { cleanup(); controller.close(); }
          else controller.enqueue(value);
        } catch (error) { cleanup(); controller.error(error); }
      },
      cancel() { cleanup(); opened.cancel(); },
    });
    return new Response(body, {status:opened.status,headers:opened.headers});
  } catch (error) {
    cleanup();
    pending.cancel();
    throw error;
  }
};

// Voice STT uses a real multipart boundary + binary WAV. Reuse the verified
// guest-http POST route without changing companion permissions, retry policy,
// redirect handling or endpoint grants. Never switch transport on failure.
window.wasmAgentVoiceCompanionFetch = async (kind, request, signal, stillCurrent) => {
  if (!['extension','userscript'].includes(kind) || request.method!=='POST')
    throw Error('Invalid speech transport');
  const check = () => { signal.throwIfAborted(); if (!stillCurrent()) throw Error('Speech route changed'); };
  check();
  // Force a fresh identity/capability check before sending any audio or key.
  const state=await window.wasmAgentProbeCompanion?.(kind,true);
  check();
  if (!state?.[kind+'GuestHttp'] || state[kind+'Status']!=='native' ||
      !window.wasmAgentCompanionAllows?.(kind,'guest-http')) throw Error('Speech companion unavailable');
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength>1024*1024) throw Error('Speech companion request exceeds 1 MiB');
  let binary='';
  for(let i=0;i<bytes.length;i+=16384) binary+=String.fromCharCode(...bytes.subarray(i,i+16384));
  check();
  const call=window.wasmAgentPlan(kind==='extension'?'auto':kind,'http',JSON.stringify({
    route:'guest-http',url:request.url,method:'POST',headers:[...request.headers],bodyB64:btoa(binary)
  }),undefined,check,globalThis.wasmAgentTraceSignal?.(signal));
  const abort=()=>call.cancel?.();
  const close=()=>{signal.removeEventListener('abort',abort);abort();};
  signal.addEventListener('abort',abort,{once:true});
  try {
    const opened=await call; check();
    if (opened.url!==request.url || !opened.reader || !Number.isInteger(opened.status) ||
        opened.status<200 || opened.status>=600 || (opened.status>=300 && opened.status<400))
      throw Error('Invalid speech companion response');
    if (opened.status===204 || opened.status===205) {close();return new Response(null,{status:opened.status});}
    const out=new ReadableStream({
      async pull(c) {
        try {
          signal.throwIfAborted();
          const {done,value}=await opened.reader.read();
          signal.throwIfAborted();
          if(value?.byteLength)c.enqueue(value);
          if(done){close();c.close();}
        }catch(e){close();c.error(e);}
      },
      cancel:close
    });
    return new Response(out,{status:opened.status,headers:opened.headers});
  }catch(e){close();throw e;}
};
