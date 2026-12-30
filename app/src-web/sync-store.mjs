import { AwsClient } from 'aws4fetch';
import { diff3Merge as diff3 } from 'node-diff3';

const enc = new TextEncoder(),
  decode = (b) => new TextDecoder('utf-8', { fatal: true }).decode(b);
export const bytes = (s) =>
  Uint8Array.fromBase64
    ? Uint8Array.fromBase64(s)
    : Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const b64 = (b) => {
  if (b.toBase64) return b.toBase64();
  let s = '';
  for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768));
  return btoa(s);
};
export const newKey = () => b64(crypto.getRandomValues(new Uint8Array(32)));
const digest = async (b) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', b)), (v) =>
    v.toString(16).padStart(2, '0'),
  ).join('');
const objectName = /^(?:head|[0-9a-f]{64})$/;

export function s3Store({
  endpoint,
  bucket,
  prefix = '',
  region,
  accessKeyId,
  secretAccessKey,
  sessionToken,
}) {
  const url = new URL(endpoint);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
  )
    throw Error('Invalid S3 endpoint');
  const parts = [bucket, ...(prefix ? prefix.split('/') : [])];
  if (
    !region ||
    !bucket ||
    !accessKeyId ||
    !secretAccessKey ||
    parts.some((p) => !/^[-a-zA-Z0-9_.]+$/.test(p) || p === '.' || p === '..')
  )
    throw Error('Invalid bucket, prefix or region');
  const signer = new AwsClient({
    service: 's3',
    region,
    accessKeyId,
    secretAccessKey,
    sessionToken,
  });
  return async function store(name, body, etag) {
    if (!objectName.test(name)) throw Error('Invalid object');
    const headers = body
      ? {
          'Content-Type': 'application/octet-stream',
          ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }),
        }
      : {};
    const target = [url.origin, ...parts, name].join('/');
    for (let retry = 0; ; retry++) {
      const req = await signer.sign(target, {
        method: body ? 'PUT' : 'GET',
        body,
        headers,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
      });
      let response;
      try {
        response = await fetch(req, { signal: AbortSignal.timeout(30000) });
      } catch (e) {
        if (retry >= 2) throw e;
      }
      if (!response || response.status >= 500 || response.status === 429) {
        if (retry >= 2) throw Error('Storage unavailable');
        await new Promise((r) => setTimeout(r, 300 * 2 ** retry));
        continue;
      }
      if (!body && response.status === 404) return null;
      if (body && [409, 412].includes(response.status)) {
        // A lost success response is indistinguishable from a race until read
        // back. Accept only an exact match of the authenticated ciphertext.
        // A reset during reconciliation is just as retryable as an initial GET.
        const current = await store(name);
        if (current && (await digest(current.data)) === (await digest(body))) return;
        throw Error('Concurrent update. Sync again.');
      }
      if (!response.ok) throw Error('S3 HTTP ' + response.status);
      const tag = response.headers.get('etag');
      if (!body && name === 'head' && (!tag || tag.startsWith('W/')))
        throw Error('Expose a strong ETag in CORS');
      return { tag, data: new Uint8Array(await response.arrayBuffer()) };
    }
  };
}

function mergeText(local, base, remote) {
  try {
    const lines = [local, base, remote].map((s) => {
      if (!s || s.length > 262144) throw Error();
      const value = decode(bytes(s));
      if (value.includes('\0')) throw Error();
      return value.split('\n');
    });
    const result = diff3(...lines);
    if (result.every((part) => part.ok))
      return b64(enc.encode(result.flatMap((part) => part.ok).join('\n')));
  } catch {}
  return null;
}

export function reconcile(local, base, remote) {
  const result = new Map(),
    conflicts = [];
  for (const path of new Set([...local.keys(), ...base.keys(), ...remote.keys()])) {
    const a = local.get(path),
      b = base.get(path),
      c = remote.get(path);
    let value = a;
    // A joining Vault has local defaults but no common ancestor for preferences.
    if (a === b || (path.startsWith('prefs/') && b === undefined && c !== undefined)) value = c;
    else if (a !== c && b !== c) {
      const merged = path.startsWith('workspace/') && mergeText(a, b, c);
      if (merged) value = merged;
      else {
        conflicts.push(path);
        if (a === undefined) value = c;
        else if (c !== undefined && !path.startsWith('prefs/')) {
          const copy = path.startsWith('workspace/')
            ? path + '.conflict-' + crypto.randomUUID()
            : path.split('/')[0] + '/' + crypto.randomUUID();
          result.set(copy, c);
        }
      }
    }
    if (value !== undefined) result.set(path, value);
  }
  // Independent devices can create a file and a directory at the same path.
  // Keep both payloads, but never publish a tree that OPFS cannot materialize.
  const directories = new Set();
  for (const path of result.keys()) {
    if (!path.startsWith('workspace/')) continue;
    for (let i = path.indexOf('/', 10); i !== -1; i = path.indexOf('/', i + 1))
      directories.add(path.slice(0, i));
  }
  for (const path of directories) {
    if (!result.has(path)) continue;
    let copy;
    do { copy = path + '.conflict-' + crypto.randomUUID(); }
    while (result.has(copy) || directories.has(copy));
    result.set(copy, result.get(path));
    result.delete(path);
    if (!conflicts.includes(path)) conflicts.push(path);
  }
  return { result, conflicts };
}

export async function validateCheckpoint(index, data, previous) {
  if (!Number.isSafeInteger(index.revision) || index.revision < 0 || !Array.isArray(index.files))
    throw Error('Invalid index');
  if (
    previous &&
    (index.revision < previous.revision ||
      (index.revision === previous.revision && previous.hash !== (await digest(data))))
  )
    throw Error('Storage rollback detected');
}

// Only the encrypted head is mutable. Immutable object IDs hash ciphertext,
// never a path or plaintext. Local history is used as a three-way merge base.
export async function synchronize(store, secret, local, previous, validate, rotateTo, previousKey) {
  const loadKey = (s) => {
    const raw = bytes(s.trim());
    if (raw.length !== 32) throw Error('Expected a 256-bit sync key');
    return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  };
  const key = await loadKey(secret),
    next = rotateTo ? await loadKey(rotateTo) : key;
  const params = (iv, label) => ({
    name: 'AES-GCM',
    iv,
    additionalData: enc.encode('wasm-agent/sync/v1/' + label),
  });
  async function seal(label, data) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(params(iv, label), next, data);
    const out = new Uint8Array(12 + cipher.byteLength);
    out.set(iv);
    out.set(new Uint8Array(cipher), 12);
    return out;
  }
  async function open(label, data, readKey = key) {
    return new Uint8Array(
      await crypto.subtle.decrypt(params(data.slice(0, 12), label), readKey, data.slice(12)),
    );
  }
  const head = await store('head');
  const index =
    head && !head.empty
      ? JSON.parse(decode(await open('head', head.data)))
      : { revision: 0, files: [], deleted: [] };
  await validateCheckpoint(index, head?.data, previous);
  async function read(files, readKey = key) {
    const map = new Map();
    for (const [path, id] of files) {
      if (!validate(path) || map.has(path) || !/^[a-f0-9]{64}$/.test(id))
        throw Error('Invalid file index');
      const object = await store(id);
      if (!object || (await digest(object.data)) !== id) throw Error('Missing or corrupt object');
      map.set(path, b64(await open(path, object.data, readKey)));
    }
    return map;
  }
  const remote = await read(index.files),
    base = previous
      ? previous.revision === index.revision
        ? remote
        : await read(previous.files, previousKey ? await loadKey(previousKey) : key)
      : new Map();
  const { result, conflicts } = reconcile(local, base, remote);
  const files = [],
    ids = new Map(index.files),
    deleted = new Set(index.deleted);
  for (const path of remote.keys()) if (!result.has(path)) deleted.add(path);
  for (const [path, value] of result) {
    if (!validate(path)) throw Error('Invalid sync path');
    deleted.delete(path);
    let id = ids.get(path);
    if (rotateTo || remote.get(path) !== value) {
      const data = await seal(path, bytes(value));
      id = await digest(data);
      await store(id, data);
    }
    files.push([path, id]);
  }
  const revision = index.revision + 1;
  const data = await seal(
    'head',
    enc.encode(JSON.stringify({ revision, files, deleted: [...deleted] })),
  );
  await store('head', data, head?.tag);
  return { result, conflicts, checkpoint: { revision, files, hash: await digest(data) } };
}

// Out-of-band enrollment. The receiving private key never leaves memory.
// Compare the SHA-256 fingerprint in person or over an authenticated channel.
const oaep = { name: 'RSA-OAEP', hash: 'SHA-256' };
export async function requestEnrollment() {
  const keys = await crypto.subtle.generateKey(
    { ...oaep, modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]) },
    false,
    ['encrypt', 'decrypt'],
  );
  const spki = await crypto.subtle.exportKey('spki', keys.publicKey);
  return {
    request: b64(new Uint8Array(spki)),
    fingerprint: await digest(spki),
    async receive(response) {
      const raw = new Uint8Array(
        await crypto.subtle.decrypt(oaep, keys.privateKey, bytes(response)),
      );
      if (raw.length !== 32) throw Error('Invalid enrollment key');
      return b64(raw);
    },
  };
}
export async function approveEnrollment(request, secret, verify) {
  const spki = bytes(request);
  const pub = await crypto.subtle.importKey('spki', spki, oaep, false, ['encrypt']);
  if (pub.algorithm.modulusLength !== 3072 || !(await verify(await digest(spki))))
    throw Error('Unverified device');
  return b64(new Uint8Array(await crypto.subtle.encrypt(oaep, pub, bytes(secret))));
}
