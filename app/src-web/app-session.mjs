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

// The in-memory queue preserves one tab's call order. The Web Lock makes
// compare/write, create and delete atomic relative to *other* tabs. The last
// sealed body is the compare token; this works for existing records too.
const lockRun = (key, operation) => navigator.locks.request('wasm-agent-app-run:' + key, operation);
const readText = async (dir, name) => (await (await dir.getFileHandle(name)).getFile()).text();
async function removeIfPresent(dir, name) {
  try {
    await dir.removeEntry(name);
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
  }
}

function session(client, id, store, definition, progress, expected) {
  const { key, dir } = store;
  return {
    id,
    definition,
    progress,
    async save(patch) {
      const change = structuredClone(patch);
      await queueWrite(id, () => lockRun(key, async () => {
        let actual;
        try {
          actual = await readText(dir, key);
        } catch (error) {
          if (error.name !== 'NotFoundError') throw error;
        }
        if (actual !== expected) throw Error('ui.project.runConflict');
        const next = { ...progress, ...change };
        const sealed = client.appSnapshot(key, false, JSON.stringify(next), true);
        await atomic(dir, key, sealed);
        // Publish only after durable success. A failed write must not become
        // part of the next unrelated checkpoint or clear an interrupted action.
        expected = sealed;
        Object.assign(progress, change);
      }));
    },
  };
}

export async function createRun(client, id, definition, state) {
  const store = await record(id, true);
  const { dir, key } = store;
  const revision = await revisionOf(definition.files);
  definition = { ...definition, revision };
  return lockRun(key, async () => {
    const progress = { revision, state };
    const body = client.appSnapshot(key, false, JSON.stringify(progress), true);
    const header = client.appSnapshot(key, true, JSON.stringify({ id, definition }), true);
    // Check and publish the header under the same lock. Two tabs must never
    // both create sessions for the same id.
    try {
      await dir.getFileHandle(key + '.app');
      throw Error('ui.shelf.failed');
    } catch (error) {
      if (error.name !== 'NotFoundError') throw error;
    }
    try {
      await atomic(dir, key, body);
      await atomic(dir, key + '.app', header);
    } catch (error) {
      await removeIfPresent(dir, key + '.app');
      await removeIfPresent(dir, key);
      throw error;
    }
    return session(client, id, store, definition, progress, body);
  });
}
export async function readRun(client, id) {
  await saves.get(id);
  let store;
  try {
    store = await record(id);
  } catch (error) {
    if (error.name === 'NotFoundError') return null;
    throw error;
  }
  const { key, dir } = store;
  return lockRun(key, async () => {
    let header;
    try {
      header = await readText(dir, key + '.app');
    } catch (error) {
      if (error.name === 'NotFoundError') return null;
      throw error;
    }
    const data = JSON.parse(client.appSnapshot(key, true, header, false));
    if (data.id !== id) throw Error();
    const body = await readText(dir, key);
    const progress = JSON.parse(client.appSnapshot(key, false, body, false));
    await validateRevision(data.definition, progress);
    return session(client, id, store, data.definition, progress, body);
  });
}
export async function removeRun(id) {
  await saves.get(id)?.catch(() => {});
  await clearDesign('conversation:' + id);
  await clearDesign('planner:' + id);
  await clearDesign('edit:' + id);
  let store;
  try {
    store = await record(id);
  } catch (error) {
    if (error.name === 'NotFoundError') return;
    throw error;
  }
  const { dir, key } = store;
  await lockRun(key, async () => {
    await removeIfPresent(dir, key + '.app');
    await removeIfPresent(dir, key);
  });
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
