// Deliberately narrow, host-mediated speech for a launched App or its Test window.
// Neither microphone permission, raw audio, provider settings, nor a fetch proxy
// is delegated to the guest. This bootstrap is serialized into its document.
function installVoice(wrapped, token) {
  const host = wrapped ? parent.parent : parent;
  let active;
  function request(op, text, {lang = '', signal} = {}) {
    return new Promise((resolve, reject) => {
      if (active) throw new DOMException('Another speech operation is pending.', 'InvalidStateError');
      if (signal?.aborted) throw new DOMException('Cancelled.', 'AbortError');
      const {port1, port2} = new MessageChannel();
      const state = {op, port:port1};
      const end = (name, value) => {
        if (active !== state) return;
        active = null;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        port1.close();
        if (name) reject(new DOMException('App speech: ' + name, name));
        else resolve(op === 'stt' ? value : undefined);
      };
      const abort = () => { port1.postMessage('cancel'); end('AbortError'); };
      const timer = setTimeout(() => {port1.postMessage('cancel'); end('TimeoutError');}, 360000);
      active = Object.assign(state,{abort});
      port1.onmessage = ({data}) => end(data?.error || '',data?.text);
      port1.onmessageerror = () => end('DataError');
      signal?.addEventListener('abort',abort,{once:true});
      try { host.postMessage({type:'app-voice-v1',token,op,lang,...(op === 'tts' ? {text} : {})}, '*', [port2]); }
      catch { port2.close(); end('DataError'); }
    });
  }
  Object.defineProperty(window,'wasmAgentVoice',{value:Object.freeze({
    listen: opts => request('stt',undefined,opts),
    stopListening: () => {if (active?.op === 'stt') active.port.postMessage('finish');},
    speak: (text,opts) => request('tts',text,opts),
  })});
  window.addEventListener('pagehide',() => active?.abort(),{once:true});
}
export function appVoiceScript(sandboxEnabled, token) {
  return '<script>(' + installVoice.toString() + ')(' + (sandboxEnabled !== false) + ',' +
    JSON.stringify(token).replaceAll('<','\\u003c') + ')</script>';
}
export function voiceRequest(data, token) {
  if (!data || data.type !== 'app-voice-v1' || data.token !== token) return null;
  const {op,lang = '',text} = data;
  if (!['stt','tts'].includes(op) ||
      Object.keys(data).some(k => !['type','token','op','lang',...(op === 'tts' ? ['text'] : [])].includes(k)) ||
      typeof lang !== 'string' || lang.length > 63 ||
      (lang && !/^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/.test(lang)) ||
      (op === 'tts' && (typeof text !== 'string' || !text.trim() || text.length > 4096))) return null;
  return {op,lang,text:op === 'tts' ? text : undefined};
}

// Ephemeral: separate unlocked BrowserClient (Vault), pinned run + revision,
// sandbox trust mode, and exact provider settings revision. Never given to
// the guest or inherited by a Test, an edited copy, or a new tab/reload.
const playbackGrants = new WeakMap();
export function playbackGrant(client, scope, routeKey, mode, action = 'check') {
  if (!client || !scope || !routeKey) return false;
  let runs = playbackGrants.get(client);
  if (action === 'allow') {
    if (!runs) playbackGrants.set(client, runs = new Map());
    if (runs.size >= 128 && !runs.has(scope)) runs.delete(runs.keys().next().value);
    runs.set(scope,{routeKey,mode}); return true;
  }
  const grant=runs?.get(scope);
  if (action === 'revoke' || !grant || grant.routeKey!==routeKey || grant.mode!==mode) {
    runs?.delete(scope); return false;
  }
  return true;
}
