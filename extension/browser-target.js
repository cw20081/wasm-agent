(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  // describeNavigation: inspect reports click/submit destinations so the
  // agent-side stranger-origin gate can check them before approval.
  const page = globalThis.createWasmAgentBrowserPage({crossOrigin:true,describeNavigation:true});
  const {mark, clear, owns} = globalThis.createWasmAgentBrowserFrame();
  api.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== api.runtime.id || message?.type !== 'wasm-agent-browser-target-v1' ||
        window.top !== window.self) return;
    void (async () => { try {
      if (message.origin !== location.origin) throw Error('TARGET_ORIGIN_CHANGED');
      const {tabId, op, request} = message;
      if (op === 'end') {
        if (owns(message.owner)) {
          page(tabId, 'end');
          clear();
        }
        respond({value:null});
        return;
      }
      if (['inspect', 'action'].includes(op) && !owns(message.owner)) throw Error('STALE_SNAPSHOT');
      const scoped = String(message.owner).startsWith('background-ticket:');
      const {browserRiskPolicy} = await api.storage.local.get('browserRiskPolicy');
      const value = page(tabId, op, request, scoped ? (message.allowedOrigins || []) : undefined, browserRiskPolicy);
      if (op === 'snapshot' || op === 'action') mark(message.owner);
      respond({value});
    } catch (error) { respond({error: error.message}); } })();
    return true;
  });
})();
