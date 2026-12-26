(() => {
  const href = location.href;
  history.replaceState(null, '', location.pathname);
  const state = new URL(href).searchParams.get('state');
  if (!/^[a-zA-Z0-9_-]{43}$/.test(state)) return;
  const channel = new BroadcastChannel('wasm-agent/oauth/' + state);
  channel.postMessage(href);
  channel.close();
  window.close();
})();
