import {connectComponentView, loadComponent} from './wasm-tool-view.js';

// Fixed declarative adapter: it never evaluates code or creates plugin-specific code.
// Only explicitly declared methods are callable, within the plugin's sandbox.
// A plugin may also declare canvasSelector: the agent then gets the fixed
// canvas_snapshot/click/drag/scroll tools against that canvas, alongside the
// declared js_* methods, so it can operate the plugin's own interface by
// sight as well as by named tools.
const canvasOperations = ['canvas_snapshot', 'canvas_click', 'canvas_drag', 'canvas_scroll', 'canvas_type'];
export function connectJavascriptPlugin({name, version, componentUrl, methods, startupError, canvasSelector, offscreen}) {
  const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
  const forbidden = new Set(['__proto__', 'prototype', 'constructor', 'eval', 'Function', 'setTimeout', 'setInterval']);
  if (!methods || Object.getPrototypeOf(methods) !== Object.prototype)
    throw Error('ui.tools.invalid');
  const entries = Object.entries(methods);
  if (!entries.length || entries.length > 16) throw Error('ui.tools.invalid');
  if (startupError !== undefined) {
    if (typeof startupError !== 'string' || !startupError || startupError.length > 512) throw Error('ui.tools.invalid');
    try { document.querySelector(startupError); } catch { throw Error('ui.tools.invalid'); }
  }
  if (canvasSelector !== undefined) {
    if (typeof canvasSelector !== 'string' || !canvasSelector || canvasSelector.length > 256)
      throw Error('ui.tools.invalid');
    try { document.querySelector(canvasSelector); } catch { throw Error('ui.tools.invalid'); }
  }
  for (const [operation, spec] of entries) {
    if (!/^js_[a-z][a-z0-9_]{0,20}$/.test(operation) || operation.includes('__') || !spec)
      throw Error('ui.tools.invalid');
    if (spec.kind === 'text') {
      if (typeof spec.selector !== 'string' || !spec.selector || spec.selector.length > 512 ||
          !Array.isArray(spec.arguments) || spec.arguments.length) throw Error('ui.tools.invalid');
      try { document.querySelector(spec.selector); } catch { throw Error('ui.tools.invalid'); }
      continue;
    }
    if ((spec.kind !== undefined && spec.kind !== 'method') ||
        !Array.isArray(spec.path) || !spec.path.length || spec.path.length > 8 ||
        spec.path.some(part => typeof part !== 'string' || !identifier.test(part) || forbidden.has(part)) ||
        !Array.isArray(spec.arguments) || spec.arguments.length > 16 ||
        spec.arguments.some(part => typeof part !== 'string' || !identifier.test(part) || forbidden.has(part)))
      throw Error('ui.tools.invalid');
    if (spec.append !== undefined && (typeof spec.append !== 'string' || spec.append.length > 32 || spec.arguments.length !== 1))
      throw Error('ui.tools.invalid');
  }
  function resolve(spec) {
    if (spec.kind === 'text') {
      const element = document.querySelector(spec.selector);
      return element ? {owner:element, method(){return this.innerText ?? this.textContent ?? '';}} : null;
    }
    let owner = globalThis;
    for (const part of spec.path.slice(0, -1)) {
      if (owner == null || !(part in Object(owner))) return null;
      owner = owner[part];
    }
    const method = owner?.[spec.path.at(-1)];
    return typeof method === 'function' ? {owner, method} : null;
  }
  const component = (async () => {
    const tool = await loadComponent(componentUrl);
    // Some browser-hosted WASM applications must boot before exposing their
    // methods. A short handshake deadline wrongly rejects slow devices.
    const deadline = performance.now() + 90000;
    while (entries.some(([, spec]) => !resolve(spec))) {
      const failure=startupError && document.querySelector(startupError);
      if (failure) {
        const message=(failure.innerText || failure.textContent || '').replace(/\s+/g,' ').trim().slice(0,400);
        throw Error('Plugin startup failed: '+(message || 'application reported an error'));
      }
      if (performance.now() >= deadline) {
        const missing=entries.filter(([,spec])=>!resolve(spec)).map(([name])=>name).join(', ');
        throw Error('Plugin startup timed out; unavailable operations: '+missing);
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return tool;
  })();
  // Canvas actions load lazily so bridge-only plugins never fetch them; the
  // host bundles canvas-plugin.js next to this module when canvas is declared.
  let canvasActs;
  const canvasAction = tag => async (value, signal) => {
    canvasActs ??= (await import('./canvas-plugin.js'))
      .canvasActions(() => document.querySelector(canvasSelector), {offscreen});
    return canvasActs[tag](value, signal);
  };
  return connectComponentView({name, version, component,
    operations:[...entries.map(([key]) => key), ...(canvasSelector ? canvasOperations : [])],
    actions:{...(canvasSelector ? {
      'canvas-snapshot':canvasAction('canvas-snapshot'),
      'canvas-click':canvasAction('canvas-click'),
      'canvas-drag':canvasAction('canvas-drag'),
      'canvas-scroll':canvasAction('canvas-scroll'),
      'canvas-type':canvasAction('canvas-type'),
    } : {}),
    'javascript-call':async ({operation, argumentsJson}, signal) => {
      const spec = Object.hasOwn(methods, operation) ? methods[operation] : null;
      if (!spec) throw Error('ui.tools.unsupported_method');
      const args = JSON.parse(argumentsJson);
      if (!args || typeof args !== 'object' || Array.isArray(args) ||
          spec.arguments.some(key => !Object.hasOwn(args, key))) throw Error('ui.tools.invalid');
      const target = resolve(spec);
      if (!target) throw Error('ui.tools.unsupported_method');
      const parameters=spec.arguments.map(key => args[key]);
      if(spec.append !== undefined) {
        if(typeof parameters[0] !== 'string') throw Error('ui.tools.invalid');
        parameters[0]+=spec.append;
      }
      const result = await target.method.apply(target.owner, parameters);
      signal.throwIfAborted();
      if (result === undefined) return null;
      const json = JSON.stringify(result);
      if (json === undefined || new TextEncoder().encode(json).length > 30 * 1024 * 1024)
        throw Error('ui.tools.invalid_result');
      return JSON.parse(json);
    }}});
}
