// A single Drive file ID identifies a shared head. Never choose an arbitrary
// same-name file. All encrypted objects are scoped to this app's appDataFolder.
export function driveStore(token, headId) {
  if (!token || !/^[-_A-Za-z0-9]{8,200}$/.test(headId)) throw Error('Missing Drive token or file ID');
  const base = 'https://www.googleapis.com';
  const get = '/drive/v3/files',
    upload = '/upload/drive/v3/files';
  async function call(path, init = {}) {
    const res = await fetch(base + path, {
      ...init,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: { ...init.headers, Authorization: 'Bearer ' + token },
    });
    if (res.status === 401) throw Error('Drive authorization expired. Reconnect Drive.');
    if (res.status === 412) throw Error('Concurrent update. Sync again.');
    if (!res.ok) throw Error('Drive HTTP ' + res.status);
    return res;
  }
  return async (name, body, tag) => {
    const head = name === 'head';
    if (!head && !/^[a-f0-9]{64}$/.test(name)) throw Error('Invalid Drive object');
    if (head && body) {
      if (!tag) throw Error('Drive head needs a strong ETag');
      await call(upload + '/' + headId + '?uploadType=media', {
        method: 'PATCH',
        headers: { 'If-Match': tag, 'Content-Type': 'application/octet-stream' },
        body,
      });
      return;
    }
    if (body) {
      const boundary = crypto.randomUUID();
      const metadata = JSON.stringify({ name, parents: ['appDataFolder'] });
      const multipart = new Blob([
        '--' +
          boundary +
          '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
          metadata +
          '\r\n--' +
          boundary +
          '\r\nContent-Type: application/octet-stream\r\n\r\n',
        body,
        '\r\n--' + boundary + '--\r\n',
      ]);
      await call(upload + '?uploadType=multipart', {
        method: 'POST',
        headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
        body: multipart,
      });
      return;
    }
    let id = headId;
    if (!head) {
      const query = new URLSearchParams({
        spaces: 'appDataFolder',
        q: "name = '" + name + "' and trashed = false",
        fields: 'files(id)',
        pageSize: '2',
      });
      const { files } = await (await call(get + '?' + query)).json();
      if (files.length !== 1) throw Error('Missing or ambiguous Drive object');
      id = encodeURIComponent(files[0].id);
    } else {
      const meta = await (await call(get + '/' + id + '?fields=name,spaces')).json();
      if (meta.name !== 'wasm-agent-v1' || !meta.spaces?.includes('appDataFolder'))
        throw Error('Not a Drive sync index');
    }
    const response = await call(get + '/' + id + '?alt=media');
    const etag = response.headers.get('ETag');
    if (head && (!etag || etag.startsWith('W/'))) throw Error('Drive did not expose a strong ETag');
    const data = new Uint8Array(await response.arrayBuffer());
    return { tag: etag, data, empty: head && data.length === 0 };
  };
}
export async function createDriveIndex(token) {
  if (!token) throw Error('Missing Drive access token');
  const response = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    redirect: 'error',
    credentials: 'omit',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'wasm-agent-v1',
      parents: ['appDataFolder'],
      mimeType: 'application/octet-stream',
    }),
  });
  if (!response.ok) throw Error('Drive HTTP ' + response.status);
  return (await response.json()).id;
}
