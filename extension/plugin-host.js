// Headless binary-plugin host for background tickets (tier A).
//
// The custodian queue has already checked the ticket scope
// ("pluginId:tool") and unsealed the provisioned bundle before calling
// here. This module only executes the WASM binary plugin with the same
// sandboxed worker the foreground uses (runtime/plugin-binary-worker.js:
// core / WASI command / Extism / component profiles, no imports beyond
// the profile allowlist, memory + section checks inside the worker).
// UI/view plugins (remote view/canvas, workspace-manifest packages) are
// hosted by plugin-view-host.js in a hidden extension page speaking the
// same component protocol as the foreground panel.
//
// Execution context: Firefox background is an event page, so a dedicated
// Worker works directly. Chrome MV3 service workers cannot spawn
// Workers, so there we delegate to an offscreen document
// (plugin-offscreen.html) which spawns the same worker. If neither is
// available the call fails BG_NEEDS_ATTENTION — never silently in-page.
import {runViewPlugin, endViewPlugins} from './plugin-view-host.js';

const api = globalThis.browser ?? globalThis.chrome;

const unb64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const hex = bytes => [...new Uint8Array(bytes)]
  .map(b => b.toString(16).padStart(2, '0')).join('');

async function verifiedBytes(bundle) {
  const bytes = unb64(bundle.bytesB64);
  if (bytes.length > 8 * 1024 * 1024) throw Error('BG_NEEDS_ATTENTION');
  const digest = hex(await crypto.subtle.digest('SHA-256', bytes));
  if (digest !== bundle.sha256 || bundle.pkg?.integrity?.sha256 !== bundle.sha256) {
    throw Error('BG_NEEDS_ATTENTION');
  }
  return bytes;
}

function runInWorker(bundle, bytes, args) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(api.runtime.getURL('runtime/plugin-binary-worker.js'));
    const id = crypto.randomUUID();
    const timeoutMs = Math.min(Math.max(bundle.pkg?.limits?.timeoutMs ?? 30000, 1), 30000);
    const finish = (error, result) => {
      clearTimeout(timer);
      worker.terminate();
      if (error) reject(Error(error));
      else resolve(result);
    };
    const timer = setTimeout(() => finish('BG_PLUGIN_TIMEOUT'), timeoutMs);
    worker.onerror = () => finish('BG_NEEDS_ATTENTION');
    worker.onmessage = ({data}) => {
      if (data?.id !== id) return;
      if (data.error) finish('BG_PLUGIN_FAILED: ' + String(data.error).slice(0, 300));
      else finish(null, data.result);
    };
    try {
      const copy = bytes.slice();
      worker.postMessage({
        id, bytes: copy.buffer, mapping: bundle.pkg.interface, args,
        memoryMiB: bundle.pkg.limits?.memoryMiB ?? 0,
      }, [copy.buffer]);
    } catch { finish('BG_NEEDS_ATTENTION'); }
  });
}

let offscreenReady = null;
async function runInOffscreen(request) {
  if (!api.offscreen?.createDocument) throw Error('BG_NEEDS_ATTENTION');
  offscreenReady ??= api.offscreen.createDocument({
    url: 'plugin-offscreen.html',
    reasons: ['WORKERS'],
    justification: 'Run a ticket-scoped headless WASM plugin for a background job',
  }).catch(error => {
    // Already-created is fine; anything else is a hard failure.
    if (!String(error?.message ?? error).includes('single offscreen')) {
      offscreenReady = null;
      throw error;
    }
  });
  await offscreenReady;
  const response = await api.runtime.sendMessage({
    type: 'wasm-agent-plugin-run-v1', request,
  });
  if (!response || response.error) {
    throw Error(response?.error ?? 'BG_NEEDS_ATTENTION');
  }
  return response.result;
}

export async function custodianPluginCall({bundle, tool, args, ticketId, op}) {
  if (op === 'end') {
    endViewPlugins(ticketId);
    if (offscreenReady && typeof document === 'undefined') await runInOffscreen({op,ticketId});
    return null;
  }
  if (JSON.stringify(args ?? {}).length > 256 * 1024) throw Error('BG_NEEDS_ATTENTION');
  if (bundle?.kind === 'view') {
    // DOM host: Firefox event page directly, Chrome via offscreen.
    if (typeof document !== 'undefined') {
      return runViewPlugin({bundle, tool, args, ticketId});
    }
    return runInOffscreen({bundle,tool,args,ticketId});
  }
  const toolDef = bundle?.pkg?.tools?.find(item => item.name === tool);
  if (!toolDef || !bundle.pkg?.interface) throw Error('BG_NEEDS_ATTENTION');
  const bytes = await verifiedBytes(bundle);
  if (typeof Worker !== 'undefined') return runInWorker(bundle, bytes, args);
  return runInOffscreen({bundle,tool,args,ticketId});
}
