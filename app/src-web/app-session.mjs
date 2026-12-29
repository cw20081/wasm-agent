import { assemble, isProject, readProject } from './app-project.mjs';

// Pin the code to the run. Workspace recipes still resolve against the active
// workspace at invocation time, subject to the usual review and tool policies.
export async function materialize(client, item) {
  if (item.files) return item;
  if (isProject(item.path)) {
    const { files } = await readProject(client, item.path);
    return { ...item, files };
  }
  const html =
    item.source ??
    JSON.parse(
      await client.editorRequest(
        JSON.stringify({
          action: 'read',
          path: item.path,
        }),
      ),
    ).content;
  return {
    title: item.title,
    files: { 'APP.md': '# ' + item.title + '\n{{include index.html}}', 'index.html': html },
  };
}

export function compile(files) {
  return assemble(files['APP.md'], (name) => files[name]);
}

// The filename reveals neither the conversation nor the app title. Use the
// vault's authenticated snapshot binding and keep run records out of the shelf.
async function record(id, create = false) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('app-run/v1/' + id));
  const key = [...new Uint8Array(bytes, 0, 16)].map((x) => x.toString(16).padStart(2, '0')).join('');
  let dir = await navigator.storage.getDirectory();
  for (const name of ['wasm-agent', 'app-runs']) dir = await dir.getDirectoryHandle(name, { create });
  return { key, dir };
}
const saves = new Map();
async function atomic(dir, key, sealed) {
  const writer = await (await dir.getFileHandle(key, { create: true })).createWritable();
  try {
    await writer.write(sealed);
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
}

function session(client, id, store, definition, progress) {
  const { key, dir } = store;
  return {
    id,
    definition,
    progress,
    async save(patch) {
      Object.assign(progress, patch);
      const sealed = client.appSnapshot(key, false, JSON.stringify(progress), true);
      const write = (saves.get(id) ?? Promise.resolve())
        .catch(() => {})
        .then(() => atomic(dir, key, sealed));
      saves.set(id, write);
      try {
        await write;
      } finally {
        if (saves.get(id) === write) saves.delete(id);
      }
    },
  };
}

export async function createRun(client, id, definition, state) {
  const store = await record(id, true);
  const { dir, key } = store;
  const run = session(client, id, store, definition, {});
  const header = client.appSnapshot(key, true, JSON.stringify({ id, definition }), true);
  // Never silently replace a previous run if a server recycles a session ID.
  try {
    await dir.getFileHandle(key + '.app');
    throw Error('ui.shelf.failed');
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
  }
  await run.save({ state });
  await atomic(dir, key + '.app', header);
  return run;
}
export async function readRun(client, id) {
  await saves.get(id);
  let store, header;
  try {
    store = await record(id);
    header = await store.dir.getFileHandle(store.key + '.app');
  } catch (error) {
    if (error.name === 'NotFoundError') return null;
    throw error;
  }
  const { key, dir } = store;
  const open = async (handle, meta) =>
    JSON.parse(client.appSnapshot(key, meta, await (await handle.getFile()).text(), false));
  const data = await open(header, true);
  if (data.id !== id) throw Error();
  return session(client, id, store, data.definition, await open(await dir.getFileHandle(key), false));
}
export async function removeRun(id) {
  await saves.get(id)?.catch(() => {});
  await clearDesign('planner:' + id);
  await clearDesign('edit:' + id);
  try {
    const { dir, key } = await record(id);
    await dir.removeEntry(key + '.app');
    await dir.removeEntry(key);
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
  }
}

// Studio drafts are separate from both executable versions and run checkpoints.
export async function saveDesign(client, id, design) {
  const { key, dir } = await record('design:' + id, true);
  const body = JSON.stringify(design);
  if (body.length > 4 * 1024 * 1024) throw Error();
  await atomic(dir, key + '.draft', client.appSnapshot(key, false, body, true));
}
export async function readDesign(client, id) {
  try {
    const { key, dir } = await record('design:' + id);
    const file = await (await dir.getFileHandle(key + '.draft')).getFile();
    return JSON.parse(client.appSnapshot(key, false, await file.text(), false));
  } catch (error) {
    if (error.name === 'NotFoundError') return null;
    throw error;
  }
}
export async function clearDesign(id) {
  try {
    const { key, dir } = await record('design:' + id);
    await dir.removeEntry(key + '.draft');
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
  }
}
