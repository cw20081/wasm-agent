import { cloudHead } from './cloud-head.mjs';
import { s3Store } from './sync-store.mjs';
import { driveStore } from './drive.mjs';
import { syncUnderMaintenance } from './sync-local.js';
import { withMaintenance } from './maintenance.js';
import { connections } from './connections.mjs';

// Unlike a backup or sessionStorage, the binding survives reload without
// being copied into a new device. Only the Vault can read the credentials.
const binding = 'wasm-agent/cloud-session/v2';
export const linked = () => localStorage.getItem(binding) !== null;
let tab;
async function claimTab() {
  if (!tab) {
    tab = new Promise((resolve, reject) => {
      navigator.locks
        .request(binding, { ifAvailable: true }, (lock) => {
          if (!lock) throw Error('Close the other workspace tab and retry.');
          resolve();
          // The browser releases this lock when this document is destroyed.
          return new Promise(() => {});
        })
        .catch(reject);
    });
  }
  try {
    await tab;
  } catch (error) {
    tab = null;
    throw error;
  }
}

function load(client) {
  const raw = localStorage.getItem(binding);
  if (!raw) throw Error('No linked cloud workspace');
  return JSON.parse(client.openConnection(raw));
}
function save(client, record) {
  const value = client.sealConnection(JSON.stringify(record));
  localStorage.setItem(binding, value);
  return record;
}
function connect({ kind, config }) {
  const store = kind === 'drive' ? driveStore(config.token, config.id) : s3Store(config);
  return cloudHead(store, config.syncKey, config.checkpoint);
}

export function sessionStatus(client) {
  const { kind, phase, conflicts } = load(client);
  return { kind, phase, conflicts };
}

// Called before exposing an unlocked workspace and before starting a turn.
export async function verifySession(client) {
  if (!linked()) return;
  await claimTab();
  const record = load(client);
  if (record.phase !== 'active') throw Error('Open the cloud session to continue.');
  const head = await connect(record);
  const current = await head.read();
  if (current.owner === record.owner && record.owner) return;
  // A device recovered elsewhere may come back from sleep. Persist standby
  // before exposing the recovery UI, even if the old page still has a Vault.
  await withMaintenance(
    async (worker) => {
      const latest = load(client);
      if (latest.phase !== 'active' || latest.owner !== record.owner) return;
      await worker('cloud-pause', true);
      save(client, { ...latest, phase: 'standby', owner: null });
    },
    { drain: true },
  );
  throw Error('Cloud session changed. Reopen the workspace.');
}

async function transfer(client, record, lock) {
  const { checkpoint, references, conflicts } = await syncUnderMaintenance(
    client,
    lock.store,
    record.config,
  );
  record.config = { ...record.config, checkpoint, references };
  delete record.config.archive;
  delete record.config.previousKey;
  record.conflicts = conflicts.length;
}

// No unload handlers or elapsed-time takeovers. Persist the proposed owner
// before sending a write so a lost response can be reconciled after restart.
export async function changeSession(client, { initial, release, recover, credentials } = {}) {
  await claimTab();
  if (initial && !connections(client).canSync(initial.kind)) throw Error('ui.sync.choose_one');
  if (initial && linked()) throw Error('Already linked to a cloud workspace');
  const record = initial ? { ...initial, phase: 'standby' } : load(client);
  // Persist intent before waiting for workers or doing network I/O.
  if (release && record.phase === 'active') {
    record.phase = 'closing';
    save(client, record);
  }
  return withMaintenance(
    async (worker) => {
      if (initial) {
        if (linked()) throw Error('ui.sync.choose_one');
        connections(client).assertSyncTarget(initial.kind, initial.config);
      }
      if (!initial) await worker('cloud-pause', true);
      if (credentials) {
        const fields =
          record.kind === 'drive' ? ['token'] : ['accessKeyId', 'secretAccessKey', 'sessionToken'];
        if (credentials.accessKeyId && credentials.secretAccessKey && !credentials.sessionToken)
          delete record.config.sessionToken;
        for (const field of fields)
          if (credentials[field]) record.config[field] = credentials[field];
      }
      const head = await connect(record);
      const current = await head.read();
      if (initial || credentials) save(client, record);
      if (initial) await worker('cloud-pause', true);

      if (release || record.phase === 'releasing') {
        if (!record.owner) throw Error('No session to release');
        if (current.owner !== record.owner) {
          if (record.phase !== 'releasing') {
            save(client, { ...record, owner: null, phase: 'standby' });
            throw Error('Cloud ownership lost. Reopen to merge changes.');
          }
          // An earlier release succeeded (a successor may already be active).
        } else {
          const lock = await head.open(record.owner);
          if (record.phase !== 'releasing') {
            await transfer(client, record, lock);
            save(client, { ...record, phase: 'releasing' });
            connections(client).save(record.kind, record.config);
          }
          await lock.release();
        }
        return save(client, { ...record, owner: null, phase: 'standby' });
      }

      if (record.phase === 'closing') throw Error('Retry the pending handoff.');
      const occupied = current.owner && current.owner !== record.owner;
      if (occupied && (await recover?.(current.operation)) !== true) {
        save(client, { ...record, owner: null, phase: 'standby' });
        throw Error('Cloud workspace in use');
      }
      if (current.owner !== record.owner || !record.owner) record.owner = crypto.randomUUID();
      record.phase = 'opening';
      save(client, record);
      // Never transfer consent to a successor who acquired during the dialog.
      const lock = await head.open(record.owner, {
        acquire: true,
        recover: operation => Boolean(occupied) && operation === current.operation,
      });
      await transfer(client, record, lock);
      await lock.check();
      connections(client).save(record.kind, record.config);
      // Keep the checkpoint recoverable if either worker restarts. The
      // session becomes usable only once both queues have acknowledged.
      save(client, record);
      await worker('cloud-pause', false);
      return save(client, { ...record, phase: 'active' });
    },
    { drain: true },
  );
}

export async function detachSession(client) {
  await claimTab();
  const record = load(client);
  if (record.phase !== 'standby') throw Error('Release before disconnecting.');
  await withMaintenance(async (worker) => {
    await worker('cloud-pause', false);
    localStorage.removeItem(binding);
  });
}
