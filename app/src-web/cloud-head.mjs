import { b64, bytes, validateCheckpoint } from './sync-store.mjs';

const enc = new TextEncoder();
const decode = (data) => new TextDecoder('utf-8', { fatal: true }).decode(data);
const magic = enc.encode('WASM-AGENT-SESSION-2\n');
const lost = () => Error('Cloud session changed. Reopen the workspace.');
export const isSessionHead = (data) => magic.every((v, i) => data[i] === v);

// The ownership and encrypted index change in ONE conditional write. Every
// transition has fresh bytes, including a release of an unchanged index.
export async function cloudHead(store, secret, checkpoint) {
  const raw = bytes(secret.trim());
  if (raw.length !== 32) throw Error('Expected a 256-bit sync key');
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  async function decrypt(data, additionalData) {
    return crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: data.slice(0, 12), additionalData },
      key,
      data.slice(12),
    );
  }
  async function validate(data) {
    if (!data) {
      if (checkpoint) throw Error('Missing cloud index');
      return;
    }
    const clear = await decrypt(data, enc.encode('wasm-agent/sync/v1/head'));
    await validateCheckpoint(JSON.parse(decode(clear)), data, checkpoint);
  }
  async function read() {
    const head = await store('head');
    if (head && !/^"[^"]+"$/.test(head.tag)) throw Error('Strong ETag required');
    const tag = head?.tag;
    if (!head || head.empty) {
      await validate(null);
      return { tag, owner: null, index: null };
    }
    if (!isSessionHead(head.data)) {
      // Authenticate a v1 index before migrating it. Its exact ciphertext
      // remains the checkpoint, even when ownership changes.
      await validate(head.data);
      return { tag, owner: null, index: b64(head.data) };
    }
    const clear = await decrypt(head.data.slice(magic.length), magic);
    const { owner, index, operation } = JSON.parse(decode(clear));
    if (
      !(owner === null || (typeof owner === 'string' && owner.length === 36)) ||
      !(index === null || typeof index === 'string') ||
      typeof operation !== 'string'
    )
      throw Error('Invalid cloud session');
    await validate(index === null ? null : bytes(index));
    return { tag, owner, index, operation };
  }
  async function write(before, owner, index) {
    const operation = crypto.randomUUID();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: magic },
      key,
      enc.encode(JSON.stringify({ owner, index, operation })),
    );
    const data = new Uint8Array(magic.length + iv.length + cipher.byteLength);
    data.set(magic);
    data.set(iv, magic.length);
    data.set(new Uint8Array(cipher), magic.length + iv.length);
    let failure;
    try {
      await store('head', data, before.tag);
    } catch (error) {
      // A timeout may have happened after the server committed the PUT.
      failure = error;
    }
    const current = await read();
    if (current.operation !== operation || current.tag === before.tag) throw failure ?? lost();
    return current;
  }
  async function open(owner, { acquire = false, recover } = {}) {
    if (typeof owner !== 'string' || owner.length !== 36) throw Error('Invalid session ID');
    let state = await read();
    if (state.owner !== owner) {
      if (!acquire) throw lost();
      if (state.owner && (await recover?.(state.operation)) !== true)
        throw Error('Cloud workspace in use');
      state = await write(state, owner, state.index);
    }
    // Keep the acquired ETag. Never adopt a newer holder's tag on retry.
    const check = async () => {
      const now = await read();
      if (now.owner !== owner || now.tag !== state.tag) throw lost();
    };
    const lockedStore = async (name, data, tag) => {
      if (name !== 'head') return store(name, data, tag);
      if (!data) return { tag: state.tag, empty: !state.index, data: bytes(state.index ?? '') };
      if (tag !== state.tag || state.owner !== owner) throw lost();
      state = await write(state, owner, b64(data));
    };
    return {
      store: lockedStore,
      check,
      async release() {
        if (state.owner !== owner) throw lost();
        state = await write(state, null, state.index);
      },
    };
  }
  return { read, open };
}
