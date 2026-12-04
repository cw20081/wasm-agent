export function allowedAppOrigin(origin, origins) {
  try {
    const url = new URL(origin);
    if (url.origin !== origin) return false;
    if (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return true;
    return url.protocol === 'https:' && Array.isArray(origins) && origins.includes(origin);
  } catch { return false; }
}
