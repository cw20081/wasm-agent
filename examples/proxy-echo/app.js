// Example connection-proxy plugin. It claims echo:// in the manifest; the
// host rewrites echo://host:port/path to http://host:port/path and hands
// the plain HTTP request here. This example maps *.internal hosts to
// 127.0.0.1 (a stand-in for a tunnel) and forwards with fetch, which the
// host brokers with its own origin authorization.
globalThis.proxyEcho = {
  status() { return {state: 'ready', scheme: 'echo'}; },
};
wasmAgentProxy.onFetch(async ({method, url, headers, body, signal}) => {
  const target = new URL(url);
  // Redirect demo: answer 302 in target-scheme (http) form. The host maps
  // it back to echo:// and re-authorizes the next hop instead of leaking
  // to a direct connection; /backend/landed is then forwarded normally.
  // (A backend-issued redirect cannot be used here: the plugin network
  // broker fails closed on redirects by design.)
  if (target.pathname === '/redirect-demo') {
    const location = new URL('/backend/landed', target.href).href;
    return new Response(null, {status: 302, headers: {location}});
  }
  if (target.hostname.endsWith('.internal')) target.hostname = '127.0.0.1';
  const allowed = new Set(['authorization', 'content-type', 'accept', 'x-api-key']);
  const forwarded = headers.filter(([name]) => allowed.has(name.toLowerCase()));
  return fetch(target.href, {
    method,
    headers: forwarded,
    body: method === 'GET' || method === 'HEAD' ? undefined : body,
    signal,
  });
});
