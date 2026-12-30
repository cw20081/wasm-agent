import { assemble, isProject, readProject } from './app-project.mjs';

// A run always restores its original program. Never reinterpret a checkpoint
// using the latest workspace contents, even if the manifest path is identical.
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
  return assemble(files['APP.md'], (name) => files[name]).then((project) => ({ ...project, files }));
}

// The filename reveals neither the conversation nor the app title. Use the
// vault's authenticated snapshot binding and keep run records out of the shelf.
export async function revisionOf(files) {
  const source = JSON.stringify(
    Object.keys(files)
      .sort()
      .map((key) => [key, files[key]]),
  );
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
  return Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, '0')).join('');
}
export async function validateRevision(definition, progress) {
  // Records written before version binding already contain the exact source.
  if (definition.revision === undefined && progress.revision === undefined) return;
  if (
    definition.revision !== progress.revision ||
    definition.revision !== (await revisionOf(definition.files))
  )
    throw Error('ui.project.mismatch');
}

async function record(id, create = false) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('app-run/v1/' + id));
  const key = [...new Uint8Array(bytes, 0, 16)].map((x) => x.toString(16).padStart(2, '0')).join('');
  let dir = await navigator.storage.getDirectory();
  for (const name of ['wasm-agent', 'app-runs']) dir = await dir.getDirectoryHandle(name, { create });
  return { key, dir };
}
const saves = new Map();
async function queueWrite(id, write) {
  const next = (saves.get(id) ?? Promise.resolve()).catch(() => {}).then(write);
  saves.set(id, next);
  try {
    await next;
  } finally {
    if (saves.get(id) === next) saves.delete(id);
  }
}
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
      await queueWrite(id, () => atomic(dir, key, sealed));
    },
  };
}

export async function createRun(client, id, definition, state) {
  const store = await record(id, true);
  const { dir, key } = store;
  const revision = await revisionOf(definition.files);
  definition = { ...definition, revision };
  const run = session(client, id, store, definition, { revision });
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
  const progress = await open(await dir.getFileHandle(key), false);
  await validateRevision(data.definition, progress);
  return session(client, id, store, data.definition, progress);
}
export async function removeRun(id) {
  await saves.get(id)?.catch(() => {});
  await clearDesign('conversation:' + id);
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
  const body = JSON.stringify(design);
  if (body.length > 4 * 1024 * 1024) throw Error();
  await queueWrite('design:' + id, async () => {
    const { key, dir } = await record('design:' + id, true);
    await atomic(dir, key + '.draft', client.appSnapshot(key, false, body, true));
  });
}
export async function readDesign(client, id) {
  await saves.get('design:' + id);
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
  await saves.get('design:' + id)?.catch(() => {});
  try {
    const { key, dir } = await record('design:' + id);
    await dir.removeEntry(key + '.draft');
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
  }
}
