import { canonicalJson, sha256Hex } from '../pwa/job-queue.js';

const merged = (pkg, raw) => ({ ...pkg.workspaceStorageDefaults, ...JSON.parse(raw) });

// A background result can be reopened later, even after an update, a
// reinstall, or edits in a different tab. Apply only to its original base.
export async function applyPluginState(client, pkg, state, guard, current) {
  if (!guard || pkg.revision !== guard.revision || pkg.workspaceStorage !== 'vault') return false;
  const raw = client.pluginState(pkg.id);
  const base = await sha256Hex(canonicalJson(merged(pkg, raw)));
  if (!guard.bases.includes(base) || !current() || raw !== client.pluginState(pkg.id)) return false;
  client.savePluginState(pkg.id, JSON.stringify(state));
  return true;
}

export function frameStorage(client, pkg, signal, current, conflict) {
  let raw = client.pluginState(pkg.id);
  return {
    signal,
    state: merged(pkg, raw),
    save(value) {
      if (signal.aborted || !current()) return;
      if (raw !== client.pluginState(pkg.id)) return conflict();
      client.savePluginState(pkg.id, value);
      raw = client.pluginState(pkg.id);
    },
  };
}
