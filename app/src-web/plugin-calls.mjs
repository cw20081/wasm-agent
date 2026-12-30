// One mutable VM / persistent state namespace per plugin, one visible panel
// per window. Always acquire the plugin before the panel, never in reverse.
export function createPluginCalls(locks = navigator.locks) {
  const panel = 'wasm-agent-panel:' + crypto.randomUUID();
  const pending = new Set();
  const cancel = (revision) => {
    for (const call of pending) {
      if (revision === undefined || revision === call.revision) call.abort();
    }
  };
  async function run(pkg, visible, caller, invoke) {
    if (caller.aborted) throw Error('ui.tools.cancelled');
    if (pending.size >= 32) throw Error('ui.tools.busy');
    const controller = new AbortController();
    const { signal } = controller;
    const abort = () => controller.abort(Error('ui.tools.cancelled'));
    const entry = { revision: pkg.revision, abort };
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
      return await locks.request('wasm-agent-plugin:' + pkg.id, { signal }, () =>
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
