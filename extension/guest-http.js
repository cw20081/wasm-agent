const requestHeaders = new Set(['accept','authorization','content-type','range','if-range','if-modified-since','if-none-match','if-match','if-unmodified-since']);
const responseHeaders = new Set(['accept-ranges','content-encoding','content-length','content-range','content-type','etag','last-modified','www-authenticate','docker-content-digest','docker-distribution-api-version','retry-after']);
const maxBodyBytes = 1024 * 1024;

export function guestResponseHeaders(response) {
  return [...response.headers].filter(([name]) => responseHeaders.has(name));
}

export function guestRequest(payload) {
  let url;
  try { url = new URL(payload?.url); } catch { throw Error('auth.provider.invalid_url'); }
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw Error('auth.provider.invalid_url');
  const {bodyB64} = payload;
  // Normalize case first so 'get' cannot slip a body past the GET/HEAD rule
  // (fetch would normalize it later and throw an opaque TypeError).
  const method = typeof payload.method === 'string' ? payload.method.toUpperCase() : payload.method;
  if (typeof method !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(method) ||
      /^(CONNECT|TRACE|TRACK)$/.test(method) || !Array.isArray(payload.headers) ||
      payload.headers.length > 32)
    throw Error('auth.provider.invalid_request');
  const headers = new Headers();
  for (const pair of payload.headers) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' ||
        typeof pair[1] !== 'string' || /[\r\n]/.test(pair[1]) || pair[1].length > 8192 ||
        (!requestHeaders.has(pair[0].toLowerCase()) || (pair[0].toLowerCase() === 'authorization' && url.protocol !== 'https:')))
      throw Error('auth.provider.invalid_header');
    headers.append(...pair);
  }
  let body;
  if (bodyB64 !== undefined) {
    if (method === 'GET' || method === 'HEAD' || typeof bodyB64 !== 'string' || bodyB64.length > Math.ceil(maxBodyBytes / 3) * 4)
      throw Error('auth.provider.invalid_request');
    try { body = Uint8Array.from(atob(bodyB64), char => char.charCodeAt(0)); }
    catch { throw Error('auth.provider.invalid_request'); }
    if (body.byteLength > maxBodyBytes) throw Error('auth.provider.invalid_request');
  }
  return {url,method,headers,body};
}
