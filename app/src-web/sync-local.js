import { isSessionHead } from './cloud-head.mjs';
import { dir, readTree, putTree, validPath } from './backup.js';
import { withMaintenance } from './maintenance.js';
import { bytes, b64, synchronize } from './sync-store.mjs';

const utf8 = (s) => new TextEncoder().encode(s);
const text = (b) => new TextDecoder('utf-8', { fatal: true }).decode(b);
const pack = (o) => b64(utf8(JSON.stringify(o))),
  unpack = (s) => JSON.parse(text(bytes(s)));
const hash = async (s) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(s))));
const sid = /^[a-zA-Z0-9-]{1,80}$/;
const valid = (p) =>
  validPath(p) &&
  (/^(sources|providers)\/[a-zA-Z0-9_-]{1,80}$/.test(p) ||
    p.startsWith('workspace/') ||
    (p.startsWith('sessions/') && sid.test(p.slice(9))) ||
    ['prefs/light', 'prefs/locale'].includes(p));

async function conversations(client, log, local) {
  async function read(path) {
    const parts = path.split('/'),
      name = parts.pop();
    const file = await (await (await dir(log, parts.join('/'))).getFileHandle(name)).getFile();
    return file.text();
  }
  const open = (path, raw) => JSON.parse(client.syncLog(path, raw, false));
  let raw;
  try {
    raw = await read('index');
  } catch (e) {
    if (e.name !== 'NotFoundError') throw e;
  }
  const index = raw ? open('index', raw) : { sessions: [], active: null };
  for (const { id, ...meta } of index.sessions) {
    if (!sid.test(id)) throw Error('Invalid session id');
    const root = 'sessions/' + id + '/',
      path = root + 'manifest';
    let manifest;
    try {
      manifest = await read(path);
    } catch (e) {
      if (e.name === 'NotFoundError' && !meta.title) continue;
      throw e;
    }
    const { version, segments } = open(path, manifest);
    if (version !== 1) throw Error('Unknown session format');
    const events = [];
    for (const { key, digest } of segments) {
      if (!validPath(key) || !key.startsWith(root)) throw Error('Invalid segment');
      const sealed = await read(key);
      if (JSON.stringify(await hash(sealed)) !== JSON.stringify(digest))
        throw Error('Corrupt local log');
      events.push(open(key, sealed));
    }
    if (events.length) local.set('sessions/' + id, pack({ meta, events }));
  }
  return index;
}

async function restoreSessions(client, log, index, local, result) {
  const seal = (path, obj) => client.syncLog(path, JSON.stringify(obj), true);
  const write = (path, s) => putTree(log, [{ path, data: b64(utf8(s)) }]);
  let changed = false;
  for (const [path, value] of result) {
    if (!path.startsWith('sessions/') || local.get(path) === value) continue;
    const { meta, events } = unpack(value),
      id = path.slice(9),
      segments = [];
    if (
      !Array.isArray(events) ||
      !events.every(Array.isArray) ||
      typeof meta.title !== 'string' ||
      ![meta.created_ms, meta.updated_ms].every(Number.isSafeInteger)
    )
      throw Error('Invalid remote session');
    for (const batch of events) {
      const key = path + '/objects/' + crypto.randomUUID().replaceAll('-', ''),
        sealed = seal(key, batch);
      await write(key, sealed);
      segments.push({ key, digest: await hash(sealed) });
    }
    await write(path + '/manifest', seal(path + '/manifest', { version: 1, segments }));
    index.sessions = index.sessions.filter((s) => s.id !== id);
    index.sessions.push({ ...meta, id });
    changed = true;
  }
  for (const path of local.keys())
    if (path.startsWith('sessions/') && !result.has(path)) {
      index.sessions = index.sessions.filter((s) => s.id !== path.slice(9));
      changed = true;
    }
  if (changed) {
    index.sessions.sort((a, b) => b.updated_ms - a.updated_ms);
    if (!index.sessions.some((s) => s.id === index.active))
      index.active = index.sessions[0]?.id ?? null;
    await write('index', seal('index', index));
  }
}

// OPFS cannot create a file in place of a directory (or vice versa).
// Only prune empty directories: a file created after our snapshot must survive.
async function pruneEmptyDirectory(parent, name) {
  let child;
  try {
    child = await parent.getDirectoryHandle(name);
  } catch (e) {
    if (e.name === 'NotFoundError' || e.name === 'TypeMismatchError') return;
    throw e;
  }
  for await (const [part, entry] of child.entries()) {
    if (entry.kind !== 'directory') throw Error('Workspace changed during sync. Retry.');
    await pruneEmptyDirectory(child, part);
  }
  await parent.removeEntry(name);
}

async function applyWorkspace(folder, files, local, result) {
  const destinations = new Set(files.map(f => f.path)), parents = new Set();
  const later = [];
  const ancestors = (path) => {
    const out = [];
    for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1))
      out.push(path.slice(0, i));
    return out;
  };
  for (const path of destinations) for (const parent of ancestors(path)) parents.add(parent);
  const remove = async path => {
    const parts = path.split('/'), name = parts.pop();
    await (await dir(folder, parts.join('/'))).removeEntry(name);
  };
  for (const path of local.keys()) {
    if (!path.startsWith('workspace/') || result.has(path)) continue;
    const relative = path.slice(10);
    // Unrelated deletions wait until the incoming files have been written.
    if (parents.has(relative) || ancestors(relative).some(p => destinations.has(p))) await remove(relative);
    else later.push(relative);
  }
  for (const file of files) {
    if (!local.has('workspace/' + file.path)) {
      const parts = file.path.split('/'), name = parts.pop();
      await pruneEmptyDirectory(await dir(folder, parts.join('/'), true), name);
    }
    await putTree(folder, [file]);
  }
  return async () => { for (const path of later) await remove(path); };
}

// Only app-owned OPFS. External directory handles, plugin grants, credentials,
// schedules and idle/security preferences never enter the shared index.
export function syncLocal(client, store, config, rotateTo, { before, persist } = {}) {
  async function manualStore(name, ...args) {
    const response = await store(name, ...args);
    if (name === 'head' && response?.data && isSessionHead(response.data))
      throw Error('Use exclusive cloud session for this workspace.');
    return response;
  }
  return withMaintenance(async () => {
    before?.();
    const result = await syncUnderMaintenance(client, manualStore, config, rotateTo);
    persist?.(result);
    return result;
  });
}

export async function syncUnderMaintenance(client, store, config, rotateTo) {
  const root = await navigator.storage.getDirectory();
  const folder = await dir(root, 'wasm-agent/workspace', true);
  const log = await dir(root, 'wasm-agent/log/v1', true);
  const local = new Map((await readTree(folder)).map((f) => ['workspace/' + f.path, f.data]));
  const initialPrefs = client.preferences();
  const prefs = JSON.parse(initialPrefs);
  for (const field of ['locale', 'light']) local.set('prefs/' + field, pack(prefs[field]));
  // Preserve source references without installing code or granting rights.
  for (const [path, value] of config.references || []) local.set(path, value);
  for (const pkg of JSON.parse(localStorage.getItem('wasm-agent-ui-tools-v1') || '[]')) {
    if (!pkg.source || !/^[a-z0-9_]{1,24}$/.test(pkg.id)) continue;
    const url = new URL(pkg.source, location.href);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash)
      local.set('sources/' + pkg.id, pack({ name: pkg.id, url: url.href }));
  }
  if (config.archive) local.set('providers/' + crypto.randomUUID(), pack(config.archive));
  const index = await conversations(client, log, local);
  const { result, checkpoint, conflicts } = await synchronize(
    store,
    config.syncKey,
    local,
    config.checkpoint,
    valid,
    rotateTo,
    config.previousKey,
  );
  const files = [];
  for (const [path, value] of result) {
    if (path.startsWith('workspace/') && local.get(path) !== value)
      files.push({ path: path.slice(10), data: value });
    if (path.startsWith('prefs/')) prefs[path.slice(6)] = unpack(value);
  }
  // Never overwrite edits made while the remote request was in flight.
  const latest = new Map((await readTree(folder)).map((f) => ['workspace/' + f.path, f.data]));
  for (const name of new Set([...latest.keys(), ...local.keys()])) {
    if (name.startsWith('workspace/') && latest.get(name) !== local.get(name))
      throw Error('Workspace changed during sync. Retry.');
  }
  const changed = new Map();
  await conversations(client, log, changed);
  for (const name of new Set([...changed.keys(), ...local.keys()])) {
    if (name.startsWith('sessions/') && changed.get(name) !== local.get(name))
      throw Error('Chat changed during sync. Retry.');
  }
  if (client.preferences() !== initialPrefs) throw Error('Settings changed during sync. Retry.');
  const finishRemovals = await applyWorkspace(folder, files, local, result);
  await restoreSessions(client, log, index, local, result);
  await finishRemovals();
  client.savePreferences(JSON.stringify(prefs));
  const references = [...result].filter(([k]) => /^(sources|providers)\//.test(k));
  return { checkpoint, conflicts, references };
}
