// The bridge is authorized per exact origin (scheme + host + port), never per
// host alone: any other service on loopback must not inherit app privileges.
// Only the two default dev origins are pre-authorized (same defaults as the
// userscript); every other app origin — another loopback port or an HTTPS
// deployment — must be added explicitly by the user in the extension options
// (storage key `appOrigins`).
export const DEFAULT_APP_ORIGINS = ['http://127.0.0.1:8080', 'http://localhost:8080'];

const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]'];

export function allowedAppOrigin(origin, origins) {
  try {
    const url = new URL(origin);
    if (url.origin !== origin) return false;
    if (DEFAULT_APP_ORIGINS.includes(origin)) return true;
    if (!Array.isArray(origins) || !origins.includes(origin)) return false;
    // A listed origin is still constrained by scheme: HTTPS anywhere, HTTP
    // only on loopback (a listed http://example.com never authorizes).
    return url.protocol === 'https:' ||
      (url.protocol === 'http:' && LOOPBACK_HOSTNAMES.includes(url.hostname));
  } catch { return false; }
}

// Validate one options-page entry; returns the exact origin or null.
export function normalizeAppOrigin(text) {
  try {
    const url = new URL(text);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    if (url.protocol === 'https:') return url.origin;
    if (url.protocol === 'http:' && LOOPBACK_HOSTNAMES.includes(url.hostname)) return url.origin;
    return null;
  } catch { return null; }
}
