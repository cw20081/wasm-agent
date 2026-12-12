// View/workspace plugin host for background tickets (tier A).
//
// Binary plugins run in a worker (plugin-host.js). View plugins — remote
// view/canvas packages and workspace-manifest packages (bridge or plain
// view) — need a DOM frame speaking the same component protocol the
// foreground panel uses (app/src-web/tool-rpc.js): sandboxed opaque-origin
// iframe, ready/nonce handshake, ui/initialize, component/invoke.
// The extension hosts that frame in its own hidden page (Firefox event
// page DOM, or the Chrome offscreen document) so the call works with no
// wasm-agent tab open. The ticket scope check already happened in the
// custodian queue; this module only executes the provisioned bundle.
//
// Security posture mirrors the foreground panel:
// - sandbox="allow-scripts" (opaque origin), no same-origin access, no
//   clipboard/camera/microphone/geolocation/payment.
// - workspace packages run through the shipped plugin-frame shell
//   (runtime/plugin-frame.html, same bundle the app serves) loaded as a
//   blob URL; its CSP denies direct egress, mount narrows connect-src.
// - a second frame load means self-navigation: terminate the frame.
// - host methods other than ui/initialize are refused; editor/clipboard
//   requests from a background plugin get no host surface.
// - bundles are hash-verified by the queue at provision time and the
//   pkgJson hash is re-checked here before anything runs.
const api = globalThis.browser ?? globalThis.chrome;
const componentWorld = 'wasm-agent:ui-plugin/plugin@1.0.0';
const publicErrors = new Set([
  'ui.tools.invalid', 'ui.tools.invalid_result', 'ui.tools.unsupported_method',
  'ui.tools.canvas_unavailable', 'ui.tools.cancelled', 'ui.tools.file_limit',
]);
const unb64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const hex = bytes => [...new Uint8Array(bytes)]
  .map(b => b.toString(16).padStart(2, '0')).join('');

// Live hosted instances keyed by ticket+plugin so consecutive tool calls
// in one background run share plugin state (e.g. a guest session). The
// queue sends {op:'end'} when the run finishes; an idle timer is the
// backstop so a crashed run cannot leak frames forever.
const instances = new Map();
const IDLE_MS = 180000;

export async function verifiedViewPkg(bundle) {
  if (bundle?.kind !== 'view' || typeof bundle.pkgJson !== 'string' ||
      bundle.pkgJson.length > 40 * 1024 * 1024) throw Error('BG_NEEDS_ATTENTION');
  const digest = hex(await crypto.subtle.digest(
    'SHA-256', new TextEncoder().encode(bundle.pkgJson)));
  if (digest !== bundle.sha256) throw Error('BG_NEEDS_ATTENTION');
  const pkg = JSON.parse(bundle.pkgJson);
  if (!Array.isArray(pkg.tools) || !pkg.tools.length) throw Error('BG_NEEDS_ATTENTION');
  return pkg;
}

function hostInstance(bundle, pkg) {
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.sandbox = 'allow-scripts';
  frame.referrerPolicy = 'no-referrer';
  frame.allow = "cross-origin-isolated; camera 'none'; microphone 'none'; geolocation 'none'; payment 'none'";
  let port = null;
  let initialized = false;
  let negotiated = false;
  let sequence = 0;
  let loads = 0;
  let dead = null;
  let latestState = null;
  const waiting = new Map();
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  ready.catch(() => {});
  const readyTimer = setTimeout(() => fail('BG_PLUGIN_TIMEOUT'), 120000);
  function fail(code) {
    if (dead) return;
    dead = code;
    clearTimeout(readyTimer);
    for (const deliver of waiting.values()) deliver(undefined, Error(code));
    waiting.clear();
    readyReject(Error(code));
    close();
  }
  function close() {
    removeEventListener('message', connect);
    try { port?.close(); } catch { /* already closed */ }
    frame.remove();
    if (frame.dataset.blobUrl) URL.revokeObjectURL(frame.dataset.blobUrl);
  }
  const reply = (id, value, error) => port?.postMessage(error
    ? {jsonrpc: '2.0', id, error: {code: -32000, message: error}}
    : {jsonrpc: '2.0', id, result: value});
  function connect(event) {
    if (event.source !== frame.contentWindow || event.origin !== 'null' ||
        event.data?.type !== 'wasm-agent-component-ready-v1') return;
    if (port) return;
    const nonce = event.data.nonce;
    if (nonce !== undefined &&
        (typeof nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(nonce))) return;
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = ({data}) => {
      if (data?.jsonrpc !== '2.0') return;
      const id = data.id;
      if (!data.method && Number.isSafeInteger(id)) {
        const message = data.error?.message;
        const error = data.error
          ? Error(publicErrors.has(message) ? message : 'ui.tools.call_failed') : null;
        waiting.get(id)?.(data.result, error);
        return;
      }
      if (data.method === 'ui/initialize' && Number.isSafeInteger(id)) {
        if (data.params?.protocolVersion !== componentWorld ||
            data.params?.nonce !== nonce || negotiated) {
          reply(id, null, 'ui.tools.protocol');
          return;
        }
        if (pkg.bridge === 'javascript') {
          const names = data.params?.appCapabilities?.tools?.names;
          const expected = [...pkg.tools.map(tool => tool.name),
            ...(pkg.canvas ? ['canvas_snapshot', 'canvas_click', 'canvas_drag', 'canvas_scroll', 'canvas_type'] : [])];
          if (!Array.isArray(names) || names.length !== expected.length ||
              !expected.every(name => names.includes(name))) {
            reply(id, null, 'ui.tools.protocol');
            return;
          }
        }
        negotiated = true;
        reply(id, {protocolVersion: componentWorld,
          hostInfo: {name: 'WASM Agent', version: '1'}, hostCapabilities: {},
          hostContext: {locale: 'en'}});
      } else if (data.method === 'ui/initialization_failed' && !initialized) {
        fail('BG_PLUGIN_FAILED:init:'+String(data.params?.message||'').slice(0,160));
      } else if (data.method === 'ui/notifications/initialized' && negotiated) {
        initialized = true;
        clearTimeout(readyTimer);
        readyResolve();
      } else if (Number.isSafeInteger(id)) {
        reply(id, null, 'ui.tools.unsupported_method');
      }
    };
    port.start();
    event.source.postMessage(
      {type: 'wasm-agent-component-connect-v1', nonce}, '*', [channel.port2]);
  }
  addEventListener('message', connect);
  frame.addEventListener('load', async () => {
    if (++loads > 1) { fail('BG_PLUGIN_FAILED:nav'); return; }
    if (!pkg.workspace) return;
    // Workspace package: hand the shell the provisioned file snapshot.
    try {
      const ws = pkg.workspace;
      const mime = {wasm: 'application/wasm', js: 'text/javascript',
        mjs: 'text/javascript', html: 'text/html', css: 'text/css',
        json: 'application/json', svg: 'image/svg+xml', png: 'image/png'};
      const files = ws.files.map(({path, b64}) => ({
        path, file: new Blob([unb64(b64)],
          {type: mime[path.split('.').pop()] ?? 'application/octet-stream'}),
      }));
      const channel = new MessageChannel();
      const stateChannel = ws.hasStorage ? new MessageChannel() : null;
      if (stateChannel) {
        stateChannel.port1.onmessage = event => {
          const state = event.data?.state;
          if (state && typeof state === 'object' &&
              JSON.stringify(state).length <= 1024 * 1024) latestState = state;
        };
      }
      const mounted = new Promise((resolve, reject) => {
        channel.port1.onmessage = ({data}) =>
          data?.ok ? resolve() : reject(Error('BG_PLUGIN_FAILED:mount:'+String(data?.error||'').slice(0,120)));
        setTimeout(() => reject(Error('BG_PLUGIN_TIMEOUT')), 120000);
      });
      frame.contentWindow.postMessage({
        type: 'wasm-agent-workspace-mount',
        entry: ws.entry, files, resources: ws.resources ?? {},
        bridge: ws.bridge ?? undefined,
        launchConfig: ws.launchConfig ?? undefined,
        storageState: ws.storageState ?? undefined,
        hasStorage: !!stateChannel, hasNetwork: false, hasGuestNet: false,
        socketOrigins: [], allowRtc: false,
      }, '*', [channel.port2, ...(stateChannel ? [stateChannel.port2] : [])]);
      await mounted;
    } catch (error) {
      console.error('[wasm-agent] workspace plugin mount failed:', error);
      fail(String(error?.message ?? error).startsWith('BG_')
        ? error.message : 'BG_PLUGIN_FAILED:mount');
    }
  });
  (async () => {
    try {
      if (pkg.workspace) {
        // Blob shell + blob bootstrap, mirroring the foreground app.
        // A moz-extension document (even a manifest sandbox page) keeps
        // an extension principal, which Firefox forbids from loading
        // the opaque-origin blob scripts package code runs as; and
        // extension-page CSP rejects the inline bootstrap. Blob URLs
        // created here satisfy script-src blob: on both layers.
        const shellUrl = pkg.workspace.shell;
        const parsed = shellUrl ? new URL(shellUrl) : null;
        if (parsed && ['http:', 'https:'].includes(parsed.protocol) &&
            !parsed.username && !parsed.password) {
          frame.src = parsed.href;
        } else {
          const [shell, bootstrap] = await Promise.all([
            fetch(api.runtime.getURL('plugin-shell.html')).then(r => r.text()),
            fetch(api.runtime.getURL('runtime/plugin-frame.js')).then(r => r.text()),
          ]);
          const bootstrapUrl = URL.createObjectURL(
            new Blob([bootstrap], {type: 'text/javascript'}));
          const blobUrl = URL.createObjectURL(new Blob(
            [shell.replace('__PLUGIN_FRAME_BOOTSTRAP__', bootstrapUrl)],
            {type: 'text/html'}));
          frame.dataset.blobUrl = blobUrl;
          frame.src = blobUrl;
        }
      } else {
        const url = new URL(pkg.view);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
          throw Error('BG_NEEDS_ATTENTION');
        }
        url.searchParams.set('wasm-agent-revision', bundle.revision ?? '');
        frame.src = url.href;
      }
      document.documentElement.append(frame);
    } catch (error) {
      fail(String(error?.message ?? error).startsWith('BG_')
        ? error.message : 'BG_PLUGIN_FAILED');
    }
  })();
  return {
    ready,
    get state() { return latestState; },
    get dead() { return dead; },
    close() { fail('BG_PLUGIN_FAILED'); },
    async call(name, args) {
      await ready;
      if (dead || !port || !initialized) throw Error('BG_PLUGIN_FAILED');
      if (waiting.size) throw Error('BG_PLUGIN_FAILED');
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(id);
          fail('BG_PLUGIN_TIMEOUT');
          reject(Error('BG_PLUGIN_TIMEOUT'));
        }, 120000);
        waiting.set(id, (result, error) => {
          clearTimeout(timer);
          waiting.delete(id);
          error ? reject(error) : resolve(result);
        });
        port.postMessage({jsonrpc: '2.0', id, method: 'component/invoke',
          params: {name, arguments: args}});
      });
    },
  };
}

export async function runViewPlugin({bundle, tool, args, ticketId}) {
  if (typeof document === 'undefined') throw Error('BG_NEEDS_ATTENTION');
  const pkg = await verifiedViewPkg(bundle);
  if (!pkg.tools.some(item => item.name === tool)) throw Error('BG_NEEDS_ATTENTION');
  const key = `${ticketId ?? ''}:${bundle.id}:${bundle.sha256}`;
  let entry = instances.get(key);
  if (!entry || entry.instance.dead) {
    entry = {instance: hostInstance(bundle, pkg), timer: null};
    instances.set(key, entry);
  }
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    instances.delete(key);
    entry.instance.close();
  }, IDLE_MS);
  const result = await entry.instance.call(tool, args ?? {});
  // State the plugin flushed through its vault-storage channel rides back
  // so the queue can seal it in the custodian and the app can apply it to
  // the vault on next open; the tool result itself stays unwrapped there.
  return {result, pluginState: entry.instance.state};
}

export function endViewPlugins(ticketId) {
  for (const [key, entry] of instances) {
    if (!key.startsWith(`${ticketId ?? ''}:`)) continue;
    clearTimeout(entry.timer);
    instances.delete(key);
    entry.instance.close();
  }
}
