// Error details are displayed to the calling app, never logged or persisted by the extension.
// Only structured provider errors are read; do not surface HTML challenge pages or raw bodies.
export async function httpError(response, stage, secrets = []) {
  let detail = '';
  try {
    if (response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let text = '';
      try {
        while (true) {
          const chunk = await reader.read();
          text += decoder.decode(chunk.value, {stream: !chunk.done});
          if (text.length > 16384) break;
          if (chunk.done) {
            const data = JSON.parse(text);
            const error = data.error;
            const diagnostic = data.detail ?? data.message ?? (typeof error === 'string' ? error : undefined);
            if (typeof diagnostic === 'string') detail = diagnostic;
            else if (Array.isArray(diagnostic)) {
              // Some direct-route validators return FastAPI-style detail arrays.
              detail = diagnostic.map(item => {
                if (!item || typeof item !== 'object') return '';
                const loc = Array.isArray(item.loc) ? item.loc.filter(p => typeof p === 'string' || typeof p === 'number').join('.') : '';
                return [loc, typeof item.msg === 'string' ? item.msg : ''].filter(Boolean).join(': ');
              }).filter(Boolean).join('; ');
            }
            if (error && typeof error === 'object') {
              const tag = value => typeof value === 'string' && /^[a-zA-Z0-9_.\[\]-]{1,100}$/.test(value) ? value : '';
              detail = [tag(error.code), tag(error.param), typeof error.message === 'string' ? error.message : '']
                .filter(Boolean).join(' / ');
            }
            break;
          }
        }
      } finally { await reader.cancel().catch(() => {}); }
    }
  } catch { /* A malformed error must not hide its stage and status. */ }
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 3) detail = detail.split(secret).join('[redacted]');
  }
  detail = detail.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/https?:\/\/[^\s<>]+/g, '[url]')
    .replace(/[\r\n\u0000-\u001f]+/g, ' ').slice(0, 600);
  const requestId = response.headers.get('x-request-id');
  const trace = requestId && /^[a-zA-Z0-9_-]{1,150}$/.test(requestId) ? ` [request_id=${requestId}]` : '';
  const error = new Error(`${stage === 'provider' ? 'Provider' : 'ChatGPT'} ${stage} HTTP ${response.status}${detail ? `：${detail}` : ''}${trace}`);
  error.status = response.status;
  const retry = response.headers.get('retry-after');
  if (retry) {
    const ms = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
    if (Number.isFinite(ms)) error.retry_after_ms = Math.max(0, ms);
  }
  return error;
}
