import { appFrameMessage } from './preview.mjs';

// Diagnostic only; guest code remains untrusted. Observe native errors for a
// bounded startup window, without ever forwarding exception text or stacks.
function observeStartup(id, preview) {
  let failure;
  const unavailable = new WeakSet();
  // The host-generated preview bridge consumes this callback BEFORE app code.
  if (preview) window.__wasmAgentPreviewUnavailable = error => unavailable.add(error);
  const report = (kind, line = 0) =>
    parent.parent.postMessage({ type: 'design-startup', id, kind, line }, '*');
  const priority = { unavailable: 1, runtime: 2, syntax: 3 };
  const remember = (error, line = 0, syntax = false) => {
    const kind = syntax ? 'syntax' : unavailable.has(error) ? 'unavailable' : 'runtime';
    if (!failure || priority[kind] > priority[failure.kind]) failure = { kind, line };
  };
  const observe = event => {
    if (!event.isTrusted || !(event instanceof ErrorEvent)) return;
    remember(event.error, event.lineno, event.error instanceof SyntaxError);
  };
  const rejection = event => {
    if (!event.isTrusted || !(event instanceof PromiseRejectionEvent)) return;
    remember(event.reason);
  };
  const later = window.setTimeout.bind(window);
  const remove = window.removeEventListener.bind(window);
  window.addEventListener('error', observe, true);
  window.addEventListener('unhandledrejection', rejection, true);
  document.addEventListener('DOMContentLoaded', () => {
    later(() => {
      remove('error', observe, true);
      remove('unhandledrejection', rejection, true);
      if (failure) report(failure.kind, failure.line);
      else report('ready');
    }, 500);
  }, { once: true, capture: true });
}

export function startupProbe(bootstrap, preview = false) {
  const id = crypto.randomUUID();
  const script = '<script>(' + observeStartup.toString() + ')(' + JSON.stringify(id) + ',' + preview + ')</script>' + bootstrap;
  return { id, script, extraLines: script.split('\n').length - 1 };
}

export function startupResult(event, frame, probe) {
  const data = event.data;
  if (!probe || data?.type !== 'design-startup' || data.id !== probe.id ||
      !appFrameMessage(event, frame, true) ||
      !['ready', 'syntax', 'runtime', 'unavailable'].includes(data.kind) ||
      !Number.isSafeInteger(data.line) || data.line < 0 || data.line > 3000000) return null;
  return { kind: data.kind, line: Math.max(0, data.line - probe.extraLines) };
}

// A prior failed sandbox Test is revision-bound and overrides preview readiness.
// Acknowledgement applies only to host limitation; never to genuine errors.
export function startupLaunchAllowed(preview, test, acknowledged = false) {
  if (!preview || ['syntax', 'timeout'].includes(preview.kind) || test?.failed) return false;
  if (preview.kind === 'ready') return true;
  if (preview.kind === 'runtime') return test?.kind === 'ready';
  if (preview.kind === 'unavailable') return test?.kind === 'ready' || acknowledged;
  return false;
}
