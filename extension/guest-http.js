const requestHeaders = new Set(['accept','authorization','content-type','range','if-range','if-modified-since','if-none-match','if-match','if-unmodified-since']);
const responseHeaders = new Set(['accept-ranges','content-encoding','content-length','content-range','content-type','etag','last-modified']);
const maxBodyBytes = 1024 * 1024;

export function guestResponseHeaders(response) {
  return [...response.headers].filter(([name]) => responseHeaders.has(name));
}

export function guestRequest(payload) {
  const url = new URL(payload.url);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw Error('auth.provider.invalid_url');
  const {method,bodyB64} = payload;
  if (typeof method !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(method) ||
      /^(CONNECT|TRACE|TRACK)$/i.test(method) || !Array.isArray(payload.headers))
    throw Error('auth.provider.invalid_request');
  const headers = new Headers();
  for (const pair of payload.headers) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' ||
        typeof pair[1] !== 'string' || (!requestHeaders.has(pair[0].toLowerCase()) || (pair[0].toLowerCase() === 'authorization' && url.protocol !== 'https:')))
      throw Error('auth.provider.invalid_header');
    headers.append(...pair);
  }
  let body;
  if (bodyB64 !== undefined) {
    if (method === 'GET' || method === 'HEAD' || typeof bodyB64 !== 'string' || bodyB64.length > Math.ceil(maxBodyBytes / 3) * 4)
      throw Error('auth.provider.invalid_request');
    body = Uint8Array.from(atob(bodyB64), char => char.charCodeAt(0));
    if (body.byteLength > maxBodyBytes) throw Error('auth.provider.invalid_request');
  }
  return {url,method,headers,body};
}
