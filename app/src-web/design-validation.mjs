import { appFrameMessage } from './preview.mjs';

// Serialized into the existing opaque preview before any project code.
// Do not send exception messages, stacks, URLs, source or input to the host.
function observeStartup(id) {
  let failure;
  const report = (kind, line = 0) =>
    parent.parent.postMessage({ type: 'design-startup', id, kind, line }, '*');
  const observe = event => {
    if (!event.isTrusted || !(event instanceof ErrorEvent)) return;
    if (failure && failure.kind === 'syntax') return;
    failure = { kind: event.error instanceof SyntaxError ? 'syntax' : 'runtime', line: event.lineno };
  };
  window.addEventListener('error', observe, true);
  document.addEventListener('DOMContentLoaded', () => {
    window.removeEventListener('error', observe, true);
    if (failure) report(failure.kind, failure.line);
    else report('ready');
  }, { once: true, capture: true });
}

export function startupProbe(bootstrap) {
  const id = crypto.randomUUID();
  const script = '<script>(' + observeStartup.toString() + ')(' + JSON.stringify(id) + ')</script>' + bootstrap;
  return { id, script, extraLines: script.split('\n').length - 1 };
}

// Untrusted diagnostic only. Match both the exact guest and this render.
// Only a fixed category and a bounded line number may reach the UI.
export function startupResult(event, frame, probe) {
  const data = event.data;
  if (data?.type !== 'design-startup' || data.id !== probe.id ||
      !appFrameMessage(event, frame, true) ||
      !['ready', 'syntax', 'runtime'].includes(data.kind) ||
      !Number.isSafeInteger(data.line) || data.line < 0 || data.line > 3000000) return null;
  return { kind: data.kind, line: Math.max(0, data.line - probe.extraLines) };
}
