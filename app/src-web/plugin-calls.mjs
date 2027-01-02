import {debugLog,inheritTraceSignal,traceSignal} from './debug-log.mjs';
import {instanceKey} from './plugin-instances.mjs';
// One serialized writer per mutable runtime, one visible panel
// per window. Always acquire the plugin before the panel, never in reverse.
export function createPluginCalls(locks = navigator.locks) {
  const panel = 'wasm-agent-panel:' + crypto.randomUUID();
  const pending = new Set();
  const cancel = (revision, scope) => {
    for (const call of pending) {
      if ((revision === undefined || revision === call.revision) && (scope === undefined || scope===call.scope)) call.abort();
    }
  };
  async function run(pkg, visible, caller, invoke, scope=null) {
    if (caller.aborted) throw Error('ui.tools.cancelled');
    if (pending.size >= 32) throw Error('ui.tools.busy');
    const controller = new AbortController();
    const { signal } = controller;
    inheritTraceSignal(signal,caller);
    const abort = () => controller.abort(Error('ui.tools.cancelled'));
    const entry = { revision: pkg.revision, scope, abort };
    pending.add(entry);
    caller.addEventListener('abort', abort, { once: true });
    // This timeout covers waiting only. The VM enforces its execution limit.
    const deadline = setTimeout(() => controller.abort(Error('ui.tools.timeout')), 120000);
    const start = async () => {
      clearTimeout(deadline);
      signal.throwIfAborted();
      const result = await invoke(signal, abort);
      signal.throwIfAborted();
      return result;
    };
    try {
      return await locks.request('wasm-agent-plugin:' + instanceKey(pkg.id,scope), { signal }, () =>
        visible ? locks.request(panel, { signal }, start) : start(),
      );
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw error;
    } finally {
      clearTimeout(deadline);
      caller.removeEventListener('abort', abort);
      pending.delete(entry);
    }
  }
  return { cancel, run };
}


// The registry owns the final verdict, including schema, revision, size
// and cancellation checks. A guest returning does not imply success.
// Child session and delegated job use separate anonymous namespaces.
export function runPluginRequest(scope, request,signal) {
  return debugLog.hostRun('plugin',traceSignal(signal),scope,signal,request);
}
