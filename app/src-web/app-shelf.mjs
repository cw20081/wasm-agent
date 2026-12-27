const LIMIT = 65536;

// This function is serialized into the opaque preview. It has no host bindings.
// The parent initiates a single read using a fresh, private reply port.
function sandboxState(initial, limit) {
  let staged = initial?.custom;
  let oversized = false;
  const controls = () =>
    [...document.querySelectorAll('input, select')].filter(
      (el) =>
        ['checkbox', 'radio', 'range', 'number', 'select-one'].includes(el.type) &&
        !el.disabled &&
        el.autocomplete !== 'off' &&
        el.form?.autocomplete !== 'off',
    );
  const checked = (el) => el.type === 'checkbox' || el.type === 'radio';
  Object.defineProperty(window, 'wasmAgentState', {
    value: Object.freeze({
      load: () => (staged === undefined ? undefined : JSON.parse(staged)),
      save: (data) => {
        const encoded = JSON.stringify(data);
        oversized = !encoded || new TextEncoder().encode(encoded).length > limit;
        if (oversized) throw new RangeError('64 KiB');
        staged = encoded;
      },
    }),
  });
  if (initial?.fields)
    window.addEventListener(
      'load',
      () => {
        const restored = [];
        controls().forEach((el, i) => {
          const field = initial.fields[i];
          if (!field || field.type !== el.type || field.id !== el.id || field.name !== el.name) return;
          if (checked(el)) el.checked = field.value;
          else el.value = field.value;
          restored.push(el);
        });
        for (const el of restored) {
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      },
      { once: true },
    );
  window.addEventListener(
    'message',
    (e) => {
      if (e.source !== parent || e.data !== 'app-snapshot-v1' || !e.ports[0]) return;
      e.stopImmediatePropagation();
      const state =
        staged !== undefined
          ? { custom: staged }
          : {
              fields: controls().map((el) => ({
                id: el.id,
                name: el.name,
                type: el.type,
                value: checked(el) ? el.checked : el.value,
              })),
            };
      e.ports[0].postMessage(oversized ? null : JSON.stringify(state));
      e.ports[0].close();
    },
    true,
  );
}

export function stateScript(state) {
  const json = JSON.stringify(state ?? null).replaceAll('<', '\\u003c');
  return '<script>(' + sandboxState.toString() + ')(' + json + ',' + LIMIT + ')</script>';
}

export function captureState(frame) {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const finish = () => {
      clearTimeout(timer);
      port1.close();
    };
    const timer = setTimeout(() => {
      finish();
      reject(Error());
    }, 3000);
    port1.onmessage = ({ data }) => {
      finish();
      try {
        if (typeof data !== 'string' || data.length > LIMIT * 6 + 128) throw Error();
        const state = JSON.parse(data);
        if (typeof state.custom === 'string') {
          if (new TextEncoder().encode(state.custom).length > LIMIT) throw Error();
          JSON.parse(state.custom);
          resolve({ custom: state.custom });
        } else {
          if (!Array.isArray(state.fields) || new TextEncoder().encode(data).length > LIMIT)
            throw Error();
          resolve(state.fields.length ? { fields: state.fields } : null);
        }
      } catch (error) {
        reject(error);
      }
    };
    try {
      frame.contentWindow.postMessage('app-snapshot-v1', '*', [port2]);
    } catch (error) {
      finish();
      reject(error);
    }
  });
}

async function directory(create = false) {
  let dir = await navigator.storage.getDirectory();
  for (const part of ['wasm-agent', 'app-shelf']) dir = await dir.getDirectoryHandle(part, { create });
  return dir;
}

// One atomic OPFS file per immutable version. Listing only reads the header.
export async function saveVersion(client, title, origin, source, state) {
  const id = crypto.randomUUID().replaceAll('-', '');
  const seal = (meta, data) => client.appSnapshot(id, meta, JSON.stringify(data), true);
  const header = seal(true, { title, origin, created: Date.now(), progress: !!state });
  const body = seal(false, { source, state });
  const file = await (await directory(true)).getFileHandle(id, { create: true });
  const writer = await file.createWritable();
  try {
    await writer.write(header + '\n' + body);
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
}

export async function listVersions(client) {
  const items = [];
  let skipped = false;
  let dir;
  try {
    dir = await directory();
  } catch (error) {
    if (error.name === 'NotFoundError') return { items, skipped };
    throw error;
  }
  for await (const [id, handle] of dir.entries()) {
    if (handle.kind !== 'file' || !/^[0-9a-f]{32}$/.test(id)) continue;
    try {
      const file = await handle.getFile();
      const prefix = new Uint8Array(await file.slice(0, 16384).arrayBuffer());
      const offset = prefix.indexOf(10);
      if (offset < 0) throw Error();
      const header = new TextDecoder().decode(prefix.subarray(0, offset));
      items.push({ ...JSON.parse(client.appSnapshot(id, true, header, false)), id, offset });
    } catch {
      skipped = true;
    }
  }
  return { items: items.sort((a, b) => b.created - a.created), skipped };
}
export async function readVersion(client, item) {
  const file = await (await (await directory()).getFileHandle(item.id)).getFile();
  const body = await file.slice(item.offset + 1).text();
  return JSON.parse(client.appSnapshot(item.id, false, body, false));
}
export async function removeVersion(item) {
  await (await directory()).removeEntry(item.id);
}
