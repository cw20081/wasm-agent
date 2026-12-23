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
