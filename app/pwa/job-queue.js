// Background job queue v2: credential-for-ticket, queue-for-custodian/executor.
//
// Physical tiers (explicit tradeoff, see docs in README/security report):
//   A "extension" — custodian lives in the extension origin. KEK and the
//      ticket verify key are non-extractable CryptoKeys in a custodian
//      database separate from the job database; provider credentials are
//      sealed under the KEK in the custodian. Jobs run while the Vault is
//      locked, and a same-origin page script cannot read the extension
//      databases at all.
//   B "pwa" — custodian lives in the app origin (service worker), still a
//      separate database from the job rows, so reading a job row alone
//      cannot decrypt its payload (per-job key is wrapped by the KEK).
//      Only reminders and non-secret tasks run here; secret tasks are
//      never given a credential snapshot.
//   C "unlock-required" — a secret task in the PWA tier is stored as a
//      signed ticket with an encrypted payload and NO credential. It
//      waits (state unlock_required) until the app unlocks and provisions
//      the credential into custodian memory only; it is never silently
//      deleted and never stores a plaintext snapshot.
//
// A job row contains only: the signed ticket (scope/budget/providerRef/
// expiry/repeat/tier), state, lease, a KEK-wrapped per-job key, the
// AES-GCM sealed payload, checkpoint/result references and a short
// summary. There is no row.key usable by itself and no provider snapshot.
const STORE = 'jobs';
const BLOBS = 'blobs';
const CUSTODIAN_STORE = 'custodian';
const POLICY = 'background-policy';
const TICKET_EPOCH = 'ticket-revoke-epoch';
const revokeId = id => 'ticket-revoked:' + id;
const issuedId = id => 'ticket-issued:' + id;
const budgetId = job => job.ticket.parentTicketId ? 'ticket-budget:' + job.ticket.ticketId : 'job-budget:' + job.id;
const budgetFields = ['maxTurns', 'maxRuns', 'maxWallMs'];
const emptyBudget = () => ({maxTurns:0,maxRuns:0,maxWallMs:0});
const budgetSum = (a, b) => Object.fromEntries(budgetFields.map(k => [k, (a?.[k] ?? 0) + (b?.[k] ?? 0)]));
const usedBudget = row => ({maxTurns:row.usage?.turns ?? 0,maxWallMs:row.usage?.wallMs ?? 0,maxRuns:row.runs ?? 0});
const budgetRemaining = (ticket, ledger) => Object.fromEntries(budgetFields.map(k =>
  [k, ticket.budget[k] - (ledger.spent?.[k] ?? 0) - (ledger.allocated?.[k] ?? 0) - (ledger.active?.[k] ?? 0)]));
const hasBudget = remaining => budgetFields.every(k => remaining[k] > 0);
function reminderHours(policy) {
  const {startHour=8,endHour=22}=policy;
  if (![startHour,endHour].every(h=>Number.isInteger(h)&&h>=0&&h<24) || startHour===endHour)
    throw Error('BG_INVALID');
  return {startHour,endHour};
}
function withinHours(policy,hour) {
  const {startHour,endHour}=reminderHours(policy);
  return startHour<endHour ? hour>=startHour && hour<endHour : hour>=startHour || hour<endHour;
}
// A local reminder has no provider, external actions or network dependency.
const runnable = row => navigator.onLine !== false || row.ticket?.providerRef === null;
const DAY = 86400000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const b64 = bytes => { const view = new Uint8Array(bytes); let out = ''; for (let i = 0; i < view.length; i += 32768) out += String.fromCharCode(...view.subarray(i, i + 32768)); return btoa(out); };
const unb64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const hex = bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  return '{' + Object.keys(value).sort()
    .filter(key => value[key] !== undefined)
    .map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
}

export async function sha256Hex(text) {
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

async function sha256HexBytes(bytes) {
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

// A workspace path is inside a writePaths prefix when, after rejecting
// traversal/absolute/backslash forms, it equals the prefix or lives under
// it. Prefix '' or '.' means the whole workspace (only when the ticket
// explicitly grants it).
export function cleanWorkspacePath(path) {
  if (typeof path !== 'string' || path.includes('\\') || path.includes('\0')) return null;
  let raw = path;
  if (raw === '/workspace') raw = '';
  else if (raw.startsWith('/workspace/')) raw = raw.slice('/workspace/'.length);
  else if (raw.startsWith('/')) return null;
  const parts = [];
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') return null;
    parts.push(part);
  }
  return parts.join('/');
}

export function pathAllowed(path, prefixes) {
  const clean = cleanWorkspacePath(path);
  if (clean === null || !Array.isArray(prefixes)) return false;
  return prefixes.some(prefix => {
    const base = cleanWorkspacePath(prefix);
    if (base === null) return false;
    return base === '' || clean === base || clean.startsWith(base + '/');
  });
}

const subsetOf = (child, parent) => Array.isArray(child) && Array.isArray(parent) &&
  child.every(item => parent.includes(item));

// Child scope must be a subset of the parent in every dimension; writePaths
// are prefix-checked (a child prefix must itself be inside a parent prefix).
export function scopeSubset(child, parent) {
  if (!child || !parent) return false;
  if (!subsetOf(child.tools ?? [], parent.tools ?? [])) return false;
  if (!subsetOf(child.origins ?? [], parent.origins ?? [])) return false;
  if (!subsetOf(child.browserOrigins ?? [], parent.browserOrigins ?? [])) return false;
  if (!subsetOf(child.browserActions ?? [], parent.browserActions ?? [])) return false;
  if (!subsetOf(child.plugins ?? [], parent.plugins ?? [])) return false;
  if ((child.memory ?? 'none') !== (parent.memory ?? 'none') &&
      !(child.memory === 'none' || (child.memory === 'read' && parent.memory === 'readwrite'))) return false;
  for (const prefix of child.writePaths ?? []) {
    if (!pathAllowed(prefix, parent.writePaths ?? [])) return false;
  }
  for (const prefix of child.readPaths ?? []) {
    if (!pathAllowed(prefix, parent.readPaths ?? parent.writePaths ?? [])) return false;
  }
  return true;
}

export function budgetSubset(child, parent, remaining = {}) {
  const cap = (key, fallback) => Math.min(parent?.[key] ?? fallback, remaining[key] ?? Infinity);
  return (child?.maxTurns ?? 0) <= cap('maxTurns', 0) &&
    (child?.maxWallMs ?? 0) <= cap('maxWallMs', 0) &&
    (child?.maxRuns ?? 0) <= cap('maxRuns', 0) &&
    (child?.perRunDeadlineMs ?? 0) <= (parent?.perRunDeadlineMs ?? 0);
}

const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const ORIGIN = /^https?:\/\/[^\s/]+$/;

export function validateScope(scope) {
  if (!scope || typeof scope !== 'object') throw Error('BG_INVALID');
  for (const key of ['tools', 'writePaths', 'readPaths', 'origins', 'browserOrigins', 'browserActions', 'plugins']) {
    if (scope[key] != null && (!Array.isArray(scope[key]) || scope[key].length > 256 ||
        !scope[key].every(item => typeof item === 'string' && item.length <= 512))) throw Error('BG_INVALID');
  }
  if (!(scope.tools ?? []).every(tool => TOOL_NAME.test(tool))) throw Error('BG_INVALID');
  // Plugin grants are explicit "pluginId:tool" pairs; a bare plugin id or a
  // wildcard never authorizes a background plugin call.
  if (!(scope.plugins ?? []).every(spec =>
      /^[a-z][a-z0-9_]{0,23}:[a-z][a-z0-9_]{0,63}$/.test(spec))) throw Error('BG_INVALID');
  for (const origin of [...(scope.origins ?? []), ...(scope.browserOrigins ?? [])]) {
    if (!ORIGIN.test(origin)) throw Error('BG_INVALID');
    const url = new URL(origin);
    if (url.origin !== origin || url.username || url.password) throw Error('BG_INVALID');
  }
  for (const prefix of [...(scope.writePaths ?? []), ...(scope.readPaths ?? [])]) {
    if (cleanWorkspacePath(prefix) === null) throw Error('BG_INVALID');
  }
  if (!['none', 'read', 'readwrite'].includes(scope.memory ?? 'none')) throw Error('BG_INVALID');
  return {
    tools: [...new Set(scope.tools ?? [])],
    writePaths: [...new Set((scope.writePaths ?? []).map(cleanWorkspacePath))],
    readPaths: [...new Set((scope.readPaths ?? scope.writePaths ?? []).map(cleanWorkspacePath))],
    origins: [...new Set(scope.origins ?? [])],
    browserOrigins: [...new Set(scope.browserOrigins ?? [])],
    browserActions: [...new Set(scope.browserActions ?? [])],
    plugins: [...new Set(scope.plugins ?? [])],
    memory: scope.memory ?? 'none',
  };
}

export function validateBudget(budget) {
  const value = {
    maxTurns: budget?.maxTurns ?? 64,
    maxWallMs: budget?.maxWallMs ?? 30 * 60000,
    maxRuns: budget?.maxRuns ?? 32,
    perRunDeadlineMs: budget?.perRunDeadlineMs ?? 60000,
  };
  for (const [key, max] of Object.entries({maxTurns: 10000, maxWallMs: 7 * DAY, maxRuns: 10000, perRunDeadlineMs: 10 * 60000})) {
    if (!Number.isSafeInteger(value[key]) || value[key] <= 0 || value[key] > max) throw Error('BG_INVALID');
  }
  return value;
}

export function failureReason(error) {
  const code = String(error?.message ?? error)
    .match(/\bBG_(?:LOCAL_TIMEOUT|LOGIN_REQUIRED|PLAN_EXPIRED|EXTENSION_REQUIRED|USERSCRIPT_REQUIRES_PAGE|TOOL_CALLS_UNEXECUTED|TICKET_[A-Z_]+|ORIGIN_(?:REVOKED|GRANTS_[A-Z]+)|PROVIDER_CHANGED|BUDGET_EXHAUSTED|NEEDS_ATTENTION|NETWORK_AUTHORIZATION_REQUIRED|RESULT_UNKNOWN)\b/)?.[0] ?? 'BG_LOCAL_FAILED';
  const next = code === 'BG_NETWORK_AUTHORIZATION_REQUIRED' ? 'authorize'
    : code === 'BG_RESULT_UNKNOWN' ? 'verify'
    : code.endsWith('_REVOKED') ? 'revoked'
    : /^BG_(NEEDS_ATTENTION|USERSCRIPT_REQUIRES_PAGE|EXTENSION_REQUIRED)/.test(code) ? 'foreground'
    : /^BG_(TICKET_|ORIGIN_|PROVIDER_CHANGED|LOGIN_REQUIRED|PLAN_EXPIRED|BUDGET_EXHAUSTED)/.test(code) ? 'review' : null;
  return {code,next,state:next ? 'needs_attention' : 'failed'};
}
const external = ticket => !!(ticket?.scope?.browserActions?.length || ticket?.scope?.plugins?.length ||
  ticket?.scope?.tools?.includes('manage_schedule'));
const status = row => ({
  next:row.error ? failureReason(row.error).next : null, receipt:!!row.resultRef,
  reminder:!!row.ticket && !row.ticket.providerRef, delivery:row.delivery, acknowledged:row.acknowledged,
  id: row.id, state: row.state, created: row.created, changed: row.changed, due: row.due,
  source: row.source, repeatMs: row.repeatMs ?? null, scheduleId: row.scheduleId ?? null,
  ticketId: row.ticket?.ticketId ?? null, tier: row.ticket?.tier ?? row.tier ?? null,
  providerRef: row.ticket?.providerRef ?? null, expiresAt: row.ticket?.expiresAt ?? null,
  error: row.error ?? null, attempts: row.attempts ?? 0, runs: row.runs ?? 0,
  summary: row.summary ?? null,
  renewalDue: !!(row.repeatMs && row.ticket && row.ticket.expiresAt - Date.now() < 7 * DAY),
  needsAttention: row.state === 'needs_attention' || row.state === 'unlock_required',
});

export function createJobQueue({
  database, custodianDatabase = database + ':custodian', tier = 'B',
  owners, loadRuntime, onNotify, onDue, onEnqueue = async () => {},
  browserCall = null, pluginCall = null, leaseMs = 30000,
}) {
  let running;
  let runtime;
  const activeRuns = new Map();
  let maintenance = false;
  let migrated = false;
  // Tier B/C credential provision is memory-only: a service-worker restart
  // drops it and secret jobs fall back to unlock_required. Nothing secret
  // is persisted in the app origin.
  const memoryCredentials = new Map();
  const memoryPlugins = new Map();
  // Tickets may share a plugin. Its invocation, state seal, and provision
  // handoff must never overlap, even when a job issues parallel requests.
  const pluginTails = new Map();
  async function withPlugin(id, operation) {
    const previous = pluginTails.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(operation);
    pluginTails.set(id, next);
    try { return await next; }
    finally { if (pluginTails.get(id) === next) pluginTails.delete(id); }
  }


  // A guest VM is private to its ticket. Mount the last committed storage
  // on the next ticket and reject stale VMs instead of merging opaque data.
  async function storedView(id) {
    if (tier !== 'A') return;
    const key = 'plugin-state:' + id;
    const row = await custodianGet(key);
    if (!row?.sealed || row.version !== 2) return;
    return JSON.parse(await openWith(await kek(), key, row.sealed));
  }

  async function mountView(bundle, previous) {
    const pkg = JSON.parse(bundle.pkgJson);
    if (!pkg.workspace?.hasStorage) return {bundle};
    const base = await sha256Hex(canonicalJson(pkg.workspace.storageState ?? {}));
    const guard = {revision: bundle.revision, bases: [base]};
    if (previous?.guard.revision !== bundle.revision || !previous?.guard.bases.includes(base))
      return {bundle, guard};
    pkg.workspace.storageState = previous.state;
    guard.bases.push(await sha256Hex(canonicalJson(previous.state)));
    const pkgJson = JSON.stringify(pkg);
    return {bundle: {...bundle, pkgJson, sha256: await sha256Hex(pkgJson)}, guard};
  }

  function openDb(name, version, stores) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name, version);
      request.onupgradeneeded = () => {
        for (const store of stores) {
          if (!request.result.objectStoreNames?.contains?.(store)) {
            try { request.result.createObjectStore(store, {keyPath: 'id'}); } catch { /* fake shim */ }
          }
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function transact(storeName, action, custodian = false) {
    const db = custodian
      ? await openDb(custodianDatabase, 1, [CUSTODIAN_STORE])
      : await openDb(database, 2, [STORE, BLOBS]);
    try {
      return await new Promise((resolve, reject) => {
        const transaction = db.transaction(storeName, 'readwrite');
        const store = transaction.objectStore(storeName);
        const read = store.getAll();
        let result;
        read.onsuccess = () => {
          try { result = action(store, read.result); }
          catch (error) { reject(error); transaction.abort?.(); }
        };
        transaction.oncomplete = () => resolve(result);
        transaction.onabort = () => reject(transaction.error ?? Error('BG_STORAGE'));
      });
    } finally { db.close(); }
  }
  const transactJobs = action => transact(STORE, action);
  const transactBlobs = action => transact(BLOBS, action);
  const transactCustodian = action => transact(CUSTODIAN_STORE, action, true);

  async function custodianGet(id) {
    const rows = await transactCustodian((store, rows) => rows);
    return rows.find(row => row.id === id) ?? null;
  }
  async function custodianPut(row) {
    await transactCustodian(store => store.put(row));
  }

  async function kek() {
    const existing = await custodianGet('kek');
    if (existing?.key) return existing.key;
    const key = await crypto.subtle.generateKey(
      {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']);
    await custodianPut({id: 'kek', key, created: Date.now()});
    return key;
  }

  async function audit(type, ticketId, detail = {}) {
    const detailHash = await sha256Hex(canonicalJson(detail));
    const rows = await transactCustodian((store, rows) => rows);
    const entries = rows.filter(row => row.id.startsWith('audit:'))
      .sort((a, b) => a.seq - b.seq);
    const prev = entries.at(-1)?.hash ?? '0'.repeat(64);
    const seq = (entries.at(-1)?.seq ?? 0) + 1;
    const entry = {id: 'audit:' + seq, seq, ts: Date.now(), type, ticketId: ticketId ?? null, detailHash, prev};
    entry.hash = await sha256Hex(canonicalJson(entry));
    await custodianPut(entry);
    // Bound growth: keep the newest 2000 entries; the chain head hash of
    // the first kept entry still anchors verification of what remains.
    if (entries.length > 2000) {
      const drop = entries.slice(0, entries.length - 2000);
      await transactCustodian(store => { for (const row of drop) store.delete(row.id); });
    }
    return entry;
  }

  async function sealWith(key, aad, value) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(
      {name: 'AES-GCM', iv, additionalData: encoder.encode(aad)}, key, encoder.encode(value));
    return {iv: b64(iv), cipher: b64(cipher)};
  }
  async function openWith(key, aad, sealed) {
    const clear = await crypto.subtle.decrypt(
      {name: 'AES-GCM', iv: unb64(sealed.iv), additionalData: encoder.encode(aad)},
      key, unb64(sealed.cipher));
    return decoder.decode(clear);
  }

  async function newJobKey() {
    const key = await crypto.subtle.generateKey({name: 'AES-GCM', length: 256}, true, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const wrapped = await crypto.subtle.wrapKey('raw', key, await kek(), {name: 'AES-GCM', iv});
    return {key, wrappedKey: {iv: b64(iv), cipher: b64(wrapped)}};
  }
  async function jobKey(row) {
    return crypto.subtle.unwrapKey('raw', unb64(row.wrappedKey.cipher), await kek(),
      {name: 'AES-GCM', iv: unb64(row.wrappedKey.iv)},
      {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
  }

  const enabled = rows => rows.some(row => row.id === POLICY && row.enabled && !row.cloudPaused);

  // Revocation records share the same jobs transaction as enqueue and
  // lease updates. They survive removal of the original job and prevent
  // a signed ticket from being re-enqueued. New child tickets carry their
  // chain, so a revoked ancestor remains revoked after its rows expire.
  function ancestry(ticket, rows) {
    const ids = new Set([ticket.ticketId, ...(Array.isArray(ticket.ancestorTicketIds) ? ticket.ancestorTicketIds : [])]);
    let parent = ticket.parentTicketId;
    while (parent && !ids.has(parent)) {
      ids.add(parent);
      const row = rows.find(item => item.ticket?.ticketId === parent);
      if (row?.ticket?.ancestorTicketIds)
        for (const id of row.ticket.ancestorTicketIds) ids.add(id);
      parent = row?.ticket?.parentTicketId;
    }
    return ids;
  }
  function ticketRevoked(ticket, rows) {
    if ((ticket.revokeEpoch ?? 0) < (rows.find(row => row.id === TICKET_EPOCH)?.epoch ?? 0)) return true;
    const ids = ancestry(ticket, rows);
    return rows.some(row => row.kind === 'ticket-revoked' && ids.has(row.ticketId));
  }
  function checkTicketLive(ticket, rows) {
    if (ticketRevoked(ticket, rows)) throw Error('BG_TICKET_REVOKED');
    if (ticket.expiresAt <= Date.now()) throw Error('BG_TICKET_EXPIRED');
  }
  function checkRunLive(job, rows) {
    checkTicketLive(job.ticket, rows);
    const row = rows.find(item => item.id === job.id);
    if (row?.state !== 'running' || row.lease?.id !== job.lease.id || row.lease.expiresAt < Date.now())
      throw Error(row?.error === 'BG_TICKET_REVOKED' ? 'BG_TICKET_REVOKED' : 'BG_RESULT_UNKNOWN');
    return row;
  }
  async function assertRunAuthorized(job) {
    const meta = await custodianGet('meta');
    if ((job.ticket.revokeEpoch ?? 0) < (meta?.revokeEpoch ?? 0)) throw Error('BG_TICKET_REVOKED');
    await transactJobs((store, rows) => checkRunLive(job, rows));
  }
  // Root schedules have the original per-occurrence budget. A delegated
  // ticket has ONE total allocation, even if it repeats. The ledger is
  // independent of expiring/deleted result rows. Legacy delegated tickets
  // start with visible prior usage; already-issued old allocations cannot
  // be retroactively recovered.
  function ledgerFor(job, rows) {
    const id = budgetId(job);
    const existing = rows.find(row => row.id === id);
    if (existing) return existing;
    const spent = job.ticket.parentTicketId
      ? rows.filter(row => row.v === 2 && row.ticket?.ticketId === job.ticket.ticketId)
        .reduce((total, row) => budgetSum(total, usedBudget(row)), emptyBudget())
      : usedBudget(job);
    // Recover surviving child allocations for pre-fix tickets. A
    // delegated parent owns one lifetime budget. A resumed legacy root
    // occurrence (attempts > 1 or prior work) conservatively counts old
    // unattributed children of its ticket; fresh root occurrences have
    // their original per-occurrence authorization. Dedupe schedule and
    // occurrence clones by ticket id, including completed old children.
    const recovering = !!job.ticket.parentTicketId || (job.attempts ?? 0) > 1 ||
      budgetFields.some(k => (spent[k] ?? 0) > 0);
    const children=new Map();
    for(const row of rows) {
      const child=row.ticket;
      if(!child || child.parentTicketId!==job.ticket.ticketId ||
          (child.parentBudgetId ? child.parentBudgetId!==id : !recovering))continue;
      children.set(child.ticketId,child);
    }
    let allocated=emptyBudget();
    for(const child of children.values()) {
      // A malformed legacy reservation must not create more authority.
      let budget;
      try { budget=validateBudget(child.budget); }
      catch {budget=job.ticket.budget;}
      allocated=budgetSum(allocated,budget);
    }
    return {id,kind:'ticket-budget',ticketId:job.ticket.ticketId,expiresAt:job.ticket.expiresAt,
      spent,allocated,active:null};
  }
  function settleBudget(store, rows, job, used = null) {
    const ledger = rows.find(row => row.id === budgetId(job));
    if (!ledger?.active || ledger.active.leaseId !== job.lease?.id) return ledger;
    // On lost/aborted segments charge the whole reservation; never refund
    // unknown work. Normal completed segments report their actual usage.
    const charged=used ? Object.fromEntries(budgetFields.map(k=>
      [k,Math.max(0,Math.min(ledger.active[k],used[k] ?? ledger.active[k]))])) : ledger.active;
    const next = {...ledger,spent:budgetSum(ledger.spent, charged),active:null};
    store.put(next);
    const index = rows.indexOf(ledger);
    if (index !== -1) rows[index] = next;
    if (job.ticket.parentTicketId && !hasBudget(budgetRemaining(job.ticket,next))) {
      for (const row of rows) if (row.ticket?.ticketId===job.ticket.ticketId && row.state==='scheduled' &&
          !ticketRevoked(row.ticket,rows)) {
        Object.assign(row,{state:'needs_attention',error:'BG_BUDGET_EXHAUSTED',changed:Date.now()});
        store.put(row);
      }
    }
    return next;
  }
  async function reserveRun(job) {
    return transactJobs((store, rows) => {
      checkRunLive(job, rows);
      const ledger = ledgerFor(job, rows);
      let settled = ledger;
      if (ledger.active) {
        // A lease-lost run cannot release its unknown budget reservation.
        if (ledger.active.leaseId === job.lease.id) throw Error('BG_RESULT_UNKNOWN');
        settled = {...ledger,spent:budgetSum(ledger.spent,ledger.active),active:null};
      }
      const remaining = budgetRemaining(job.ticket, settled);
      if (!hasBudget(remaining)) throw Error('BG_BUDGET_EXHAUSTED');
      const active = {leaseId:job.lease.id,jobId:job.id,maxRuns:1,maxTurns:1,
        maxWallMs:Math.min(job.ticket.budget.perRunDeadlineMs,remaining.maxWallMs)};
      store.put({...settled, active});
      return active;
    });
  }
  function cancelRevokedRows(store, rows) {
    let count=0;
    for (const row of rows) {
      if (row.v !== 2 || !row.ticket ||
          !['scheduled','queued','held','unlock_required','needs_attention','running'].includes(row.state) ||
          !ticketRevoked(row.ticket, rows)) continue;
      settleBudget(store, rows, row);
      Object.assign(row,{state:'cancelled',error:'BG_TICKET_REVOKED',payload:null,
        wrappedKey:null,lease:null,changed:Date.now()});
      store.put(row);
      count++;
    }
    return count;
  }
  async function signalRevokedRuns() {
    for (const [job, controller] of activeRuns) {
      try { await assertRunAuthorized(job); }
      catch(error) { controller.abort(error); }
    }
  }

  async function verifyTicket(ticket, internal = false) {
    if (!ticket || ticket.v !== 2 || typeof ticket.ticketId !== 'string') throw Error('BG_TICKET_INVALID');
    if (ticket.tier !== tier) throw Error('BG_TICKET_INVALID');
    validateScope(ticket.scope);
    validateBudget(ticket.budget);
    if (!Number.isSafeInteger(ticket.expiresAt) || !Number.isSafeInteger(ticket.revokeEpoch ?? 0)) {
      throw Error('BG_TICKET_INVALID');
    }
    const meta = await custodianGet('meta');
    if ((ticket.revokeEpoch ?? 0) < (meta?.revokeEpoch ?? 0)) throw Error('BG_TICKET_REVOKED');
    await transactJobs((store, rows) => checkTicketLive(ticket, rows));
    if (ticket.issuedBy === 'custodian') {
      if (!internal) throw Error('BG_TICKET_INVALID');
      // Child/migration tickets are authenticated by the sealed ticketHash
      // inside the payload (checked at run time), not by MAC: the custodian
      // deliberately holds only a verify-only MAC key.
      return;
    }
    const verifyRow = await custodianGet('ticket-verify-key');
    if (!verifyRow?.key) throw Error('BG_TICKET_KEY_REQUIRED');
    const {mac, ...unsigned} = ticket;
    if (typeof mac !== 'string') throw Error('BG_TICKET_INVALID');
    const ok = await crypto.subtle.verify('HMAC', verifyRow.key, unb64(mac),
      encoder.encode(canonicalJson(unsigned)));
    if (!ok) throw Error('BG_TICKET_MAC');
  }

  async function sealPayload(key, ticket, payload) {
    const ticketHash = await sha256Hex(canonicalJson(ticket));
    return sealWith(key, ticket.ticketId + ':payload',
      JSON.stringify({...payload, ticketHash}));
  }

  // ---- legacy migration -------------------------------------------------
  // Snapshot-bearing v1 rows are invalidated (payload/key/result cleared,
  // visible expired record kept). v1 reminders carry no credential and are
  // converted to provider-less tickets with tools=[].
  async function migrate() {
    if (migrated) return;
    migrated = true;
    const rows = await transactJobs((store, rows) => rows);
    for (const row of rows) {
      if (row.id === POLICY || row.id === TICKET_EPOCH || row.kind === 'ticket-revoked' ||
          row.kind === 'ticket-budget' || row.kind === 'ticket-issued' || row.v === 2) continue;
      let reminder = null;
      if (row.key && row.payload && row.snapshot === false) {
        try {
          const clear = await crypto.subtle.decrypt(
            {name: 'AES-GCM', iv: row.payload.iv, additionalData: encoder.encode(row.id + ':payload')},
            row.key, row.payload.cipher);
          const parsed = JSON.parse(decoder.decode(clear));
          if (parsed.notifyOnly === true && typeof parsed.task === 'string') reminder = parsed;
        } catch { /* fall through to invalidation */ }
      }
      if (reminder && ['scheduled', 'queued', 'held'].includes(row.state)) {
        const ticket = {
          v: 2, ticketId: crypto.randomUUID(), issuedBy: 'custodian', parentTicketId: null,
          providerRef: null, secret: false, tier,
          scope: {tools: [], writePaths: [], readPaths: [], origins: [], browserOrigins: [], browserActions: [], plugins: [], memory: 'none'},
          budget: validateBudget({}), expiresAt: Date.now() + 365 * DAY, revokeEpoch: 0,
          repeatMs: row.repeatMs ?? null,
        };
        const {key, wrappedKey} = await newJobKey();
        const payload = await sealPayload(key, ticket, {task: reminder.task, reminder: true});
        await transactJobs(store => store.put({
          v: 2, id: row.id, created: row.created, changed: Date.now(), due: row.due,
          source: row.source, state: row.state, attempts: 0, runs: 0, usage: {wallMs: 0, turns: 0},
          scheduleId: row.scheduleId, repeatMs: row.repeatMs ?? null,
          ticket, wrappedKey, payload, lease: null, checkpointRef: null, resultRef: null,
          summary: null, error: null,
        }));
        await audit('ticket-migrated-reminder', ticket.ticketId, {scheduleId: row.scheduleId ?? null});
      } else {
        await transactJobs(store => store.put({
          v: 2, id: row.id, created: row.created, changed: Date.now(), due: row.due,
          source: row.source, state: 'expired', attempts: row.attempts ?? 0, runs: 0,
          usage: {wallMs: 0, turns: 0}, scheduleId: row.scheduleId, repeatMs: row.repeatMs ?? null,
          ticket: null, wrappedKey: null, payload: null, lease: null,
          checkpointRef: null, resultRef: null, summary: null,
          error: 'BG_LEGACY_SNAPSHOT_INVALIDATED',
        }));
        await audit('legacy-snapshot-invalidated', null, {scheduleId: row.scheduleId ?? null});
      }
    }
  }

  function expire(store, rows) {
    const now = Date.now();
    const jobs = [];
    for (const row of rows) {
      if (row.id === POLICY) continue;
      if (row.v !== 2) {
        // Budget ledgers are needed until ticket expiry; revocation
        // tombstones cannot be inferred from surviving job rows.
        if (row.kind === 'ticket-issued' && row.expiresAt < now) store.delete(row.id);
        if (row.kind === 'ticket-budget' && (row.expiresAt < now ||
            (row.id.startsWith('job-budget:') && !rows.some(job=>job.id===row.id.slice('job-budget:'.length))))) store.delete(row.id);
        continue;
      } // migrate() handles legacy jobs before reads
      if (now - row.changed > 30 * DAY && !['scheduled', 'queued', 'held', 'unlock_required', 'needs_attention'].includes(row.state)) {
        store.delete(row.id);
        continue;
      }
      // Lease expiry (heartbeat-based) replaces the old 120s guess: a
      // running job whose lease lapsed is re-queued, bounded by budget.
      if (row.state === 'running' && row.lease && row.lease.expiresAt < now) {
        settleBudget(store, rows, row);
        row.state = (row.runs ?? 0) < (row.ticket?.budget?.maxRuns ?? 1) ? 'queued' : 'interrupted';
        if (external(row.ticket)) {
          row.state='needs_attention';
          row.error='BG_RESULT_UNKNOWN';
          row.payload=null;
        }
        row.lease = null;
        row.changed = now;
        store.put(row);
      }
      // Expired recurring tickets become visible needs_attention, never
      // silently deleted.
      if (row.state === 'scheduled' && row.ticket && row.ticket.expiresAt < now) {
        row.state = 'needs_attention';
        row.error = 'BG_TICKET_EXPIRED_RENEWAL_REQUIRED';
        row.changed = now;
        store.put(row);
      }
      jobs.push(row);
    }
    return jobs;
  }

  const liveScheduled = rows => rows.filter(row => row.v === 2 && row.state === 'scheduled');

  function initialState(ticket, schedule, owner) {
    if (schedule) return 'scheduled';
    if (owner) return 'held';
    if (tier !== 'A' && ticket.secret) return 'unlock_required';
    return 'queued';
  }

  async function enqueue(message, owner, internal = false, parentJob = null) {
    const {ticket, payload, schedule} = message;
    // Capture the creation time before the async ticket verification: a
    // schedule due shortly after creation must not be rejected as "past"
    // merely because verification took longer than the lead time.
    const created = Date.now();
    await verifyTicket(ticket, internal);
    if (!payload || typeof payload.task !== 'string' || !payload.task.trim() ||
        encoder.encode(payload.task).length > 8192 ||
        encoder.encode(JSON.stringify(payload)).length > 256 * 1024)
      throw Error('BG_INVALID_TASK: task must be non-empty text up to 8192 bytes');
    if (payload.provider !== undefined) throw Error('BG_PROVIDER_SNAPSHOT_FORBIDDEN');
    const reminder = ticket.providerRef == null;
    if (reminder && (ticket.scope.tools.length || ticket.secret)) throw Error('BG_INVALID');
    if (!reminder && !ticket.providerRef?.profileId) throw Error('BG_INVALID');
    // Tier B/C: ChatGPT plan and any secret credential are not persisted.
    // The ticket is accepted and waits for unlock (C) instead of storing
    // a snapshot; recurring secret schedules in B are marked the same way
    // at run time.
    const due = message.due ?? payload.due ?? created;
    if (!Number.isSafeInteger(due))
      throw Error('BG_SCHEDULE_INVALID_START_AT: start_at must be an ISO 8601 timestamp with a timezone offset, e.g. 2026-12-16T09:00:00+08:00');
    if (schedule && due <= created)
      throw Error('BG_SCHEDULE_PAST: start_at is in the past; choose a future time');
    if (due > created + 365 * DAY)
      throw Error('BG_SCHEDULE_TOO_FAR: start_at must be within one year');
    if (ticket.expiresAt <= due) throw Error('BG_TICKET_EXPIRED');
    const id = crypto.randomUUID();
    const {key, wrappedKey} = await newJobKey();
    const sealed = await sealPayload(key, ticket, payload);
    const row = {
      v: 2, id, created, changed: created, due,
      source: schedule ? 'schedule' : 'resume',
      state: initialState(ticket, schedule, owner),
      attempts: 0, runs: 0, usage: {wallMs: 0, turns: 0},
      ticket, wrappedKey, payload: sealed, lease: null,
      checkpointRef: null, resultRef: null, summary: null, error: null,
    };
    if (owner) Object.assign(row, {owner, handoff: true});
    if (schedule) {
      const {id: scheduleId, repeatMs} = schedule;
      if (typeof scheduleId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(scheduleId))
        throw Error('BG_SCHEDULE_INVALID_ID: id must be 1-64 characters of letters, digits, _ or -');
      if (repeatMs != null && (!Number.isSafeInteger(repeatMs) || repeatMs < 60000 || repeatMs > 365 * DAY))
        throw Error('BG_SCHEDULE_INVALID_REPEAT: repeat_minutes must be an integer between 1 and 525600');
      Object.assign(row, {scheduleId, repeatMs: repeatMs ?? null});
    }
    await transactJobs((store, rows) => {
      if (!enabled(rows)) throw Error('BG_DISABLED');
      checkTicketLive(ticket, rows);
      // A ticket authorizes one enqueue, not arbitrarily many parent
      // jobs. Recurrence and segment resume are internal claim/yield
      // operations and keep the original ticket. The issuance marker
      // survives user removal of the job, up to ticket expiry.
      if(rows.some(row=>row.id===issuedId(ticket.ticketId) || row.ticket?.ticketId===ticket.ticketId))
        throw Error('BG_TICKET_INVALID');
      const jobs = expire(store, rows);
      const schedules = liveScheduled(rows);
      if (schedule ? schedules.length >= 20
        : jobs.filter(item => ['held', 'queued', 'running', 'unlock_required'].includes(item.state)).length >= 20) {
        throw Error('BG_QUEUE_FULL');
      }
      if (schedule && schedules.some(item => item.scheduleId === row.scheduleId)) throw Error('BG_SCHEDULE_EXISTS');
      if (parentJob) {
        checkRunLive(parentJob, rows);
        const ledger = ledgerFor(parentJob, rows);
        if (ledger.active?.leaseId !== parentJob.lease.id ||
            !budgetSubset(ticket.budget,parentJob.ticket.budget,budgetRemaining(parentJob.ticket,ledger)))
          throw Error('BG_SUBTICKET_SCOPE');
        // Insert the child and reserve its whole lifetime budget in one
        // readwrite transaction. Failed enqueue attempts allocate nothing.
        store.put({...ledger,allocated:budgetSum(ledger.allocated,ticket.budget)});
      }
      store.add(row);
      store.put({id:issuedId(ticket.ticketId),kind:'ticket-issued',expiresAt:ticket.expiresAt});
    });
    await audit('ticket-issued', ticket.ticketId, {
      scheduleId: row.scheduleId ?? null, providerRef: ticket.providerRef, tier: ticket.tier,
      scopeHash: await sha256Hex(canonicalJson(ticket.scope)),
    });
    await onEnqueue();
    return status(row);
  }

  // ---- credential custodian ---------------------------------------------
  async function provision(message) {
    // message: {macKey?: base64 raw HMAC key, credentials?: [bundle],
    //           revokeEpoch?: number}
    // bundle: {providerRef:{profileId,credentialEpoch}, provider: string
    //          (broker tuple), secret: boolean, kind: string}
    if (message.macKey) {
      const raw = unb64(message.macKey);
      if (raw.length < 32) throw Error('BG_INVALID');
      const existing = await custodianGet('ticket-verify-key');
      if (existing?.key) {
        const signKey = await crypto.subtle.importKey('raw', raw,
          {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
        const probe = await crypto.subtle.sign('HMAC', signKey, encoder.encode('wasm-agent-ticket-key-probe'));
        const ok = await crypto.subtle.verify('HMAC', existing.key, probe,
          encoder.encode('wasm-agent-ticket-key-probe'));
        if (!ok) throw Error('BG_TICKET_KEY_MISMATCH');
      } else {
        const verifyKey = await crypto.subtle.importKey('raw', raw,
          {name: 'HMAC', hash: 'SHA-256'}, false, ['verify']);
        await custodianPut({id: 'ticket-verify-key', key: verifyKey, created: Date.now()});
        await audit('ticket-key-provisioned', null, {tier});
      }
    }
    let provisioned = 0;
    for (const bundle of message.credentials ?? []) {
      if (!bundle?.providerRef?.profileId || typeof bundle.provider !== 'string') throw Error('BG_INVALID');
      const id = 'credential:' + bundle.providerRef.profileId;
      if (tier === 'A') {
        const sealed = await sealWith(await kek(), id, JSON.stringify(bundle));
        await custodianPut({id, sealed, credentialEpoch: bundle.providerRef.credentialEpoch, updated: Date.now()});
      } else {
        memoryCredentials.set(bundle.providerRef.profileId, bundle);
      }
      provisioned++;
      await audit('credential-provisioned', null, {
        profileId: bundle.providerRef.profileId,
        credentialEpoch: bundle.providerRef.credentialEpoch, tier,
      });
    }
    // Plugin bundles provisioned by the unlocked app for tickets whose
    // scope names them: headless binary plugins (bytesB64) and view
    // plugins (kind:'view', pkgJson = remote view URL or workspace file
    // snapshot, hosted in a hidden extension page). Tier A seals them in
    // the custodian (extension origin); tier B keeps them memory-only and
    // has no plugin host, so calls there fail needs_attention.
    const pluginStates = {}, pluginStateGuards = {};
    for (const bundle of message.plugins ?? []) {
      if (!/^[a-z][a-z0-9_]{0,23}$/.test(bundle?.id ?? '') ||
          !/^[a-f0-9]{64}$/.test(bundle?.sha256 ?? '')) {
        throw Error('BG_INVALID');
      }
      if (bundle.kind === 'view') {
        if (typeof bundle.pkgJson !== 'string' ||
            bundle.pkgJson.length > 34 * 1024 * 1024 ||
            await sha256Hex(bundle.pkgJson) !== bundle.sha256) throw Error('BG_INVALID');
        let pkg;
        try { pkg = JSON.parse(bundle.pkgJson); } catch { throw Error('BG_INVALID'); }
        if (!Array.isArray(pkg.tools) || !pkg.tools.length || pkg.tools.length > 32 ||
            !pkg.tools.every(tool => /^[a-z][a-z0-9_]{0,63}$/.test(tool?.name ?? '')) ||
            (!pkg.workspace && typeof pkg.view !== 'string')) throw Error('BG_INVALID');
      } else {
        if (typeof bundle?.bytesB64 !== 'string' || bundle.bytesB64.length > 12 * 1024 * 1024 ||
            !bundle.pkg || typeof bundle.pkg !== 'object' ||
            !['core', 'wasi', 'extism', 'component'].includes(bundle.pkg.runtime?.type)) {
          throw Error('BG_INVALID');
        }
        const bytes = unb64(bundle.bytesB64);
        if (bytes.length > 8 * 1024 * 1024 ||
            await sha256HexBytes(bytes) !== bundle.sha256) throw Error('BG_INVALID');
      }
      await withPlugin(bundle.id, async () => {
        const id = 'plugin:' + bundle.id;
        if (tier === 'A') {
          const prior = await storedView(bundle.id);
          const mounted = prior && bundle.kind === 'view' ? await mountView(bundle, prior) : {bundle};
          const sealed = await sealWith(await kek(), id, JSON.stringify(mounted.bundle));
          await custodianPut({id, sealed, sha256: mounted.bundle.sha256, updated: Date.now()});
          if (prior) {
            // Never transfer old state to a replacement package or overwrite
            // a newer foreground edit. The original job retains its result.
            if (mounted.bundle !== bundle) {
              pluginStates[bundle.id] = prior.state;
              pluginStateGuards[bundle.id] = prior.guard;
            }
            await custodianPut({id: 'plugin-state:' + bundle.id, sealed: null, updated: Date.now()});
          }
        } else {
          memoryPlugins.set(bundle.id, bundle);
        }
        await audit('plugin-provisioned', null, {pluginId: bundle.id, sha256: bundle.sha256, tier});
      });
    }
    if (Number.isSafeInteger(message.revokeEpoch)) {
      // Mirror the maximum epoch in the jobs DB so it participates in
      // the same transaction as enqueue/claim/cancellation.
      const oldMeta = await custodianGet('meta');
      const epoch = Math.max(oldMeta?.revokeEpoch ?? 0, message.revokeEpoch);
      const changed = await transactJobs((store,rows) => {
        const old = rows.find(row=>row.id===TICKET_EPOCH);
        if (epoch <= (old?.epoch ?? 0)) return false;
        const marker={id:TICKET_EPOCH,epoch};
        store.put(marker);
        const index=rows.indexOf(old);
        if(index===-1)rows.push(marker); else rows[index]=marker;
        cancelRevokedRows(store,rows);
        return true;
      });
      await transactCustodian((store,rows) => {
        const meta = rows.find(row=>row.id==='meta') ?? {id:'meta',revokeEpoch:0};
        if (epoch > meta.revokeEpoch) store.put({...meta,revokeEpoch:epoch});
      });
      if (changed) {
        await signalRevokedRuns();
        await audit('tickets-revoked', null, {revokeEpoch:epoch});
      }
    }
    // Every provision carries the current domain grant lists, so a
    // ticket created or released by this provision is judged against
    // grants as of now, not as of some earlier settings sync.
    if (message.originGrants) await storeOriginGrants(message.originGrants).catch(error=>{if(!String(error?.message).startsWith('BG_ORIGIN_GRANTS_STALE'))throw error;});
    // Unlock provision releases tier-C jobs whose credential just arrived.
    if (tier !== 'A' && provisioned) {
      await transactJobs((store, rows) => {
        for (const row of rows) {
          if (row.state === 'unlock_required' &&
              memoryCredentials.has(row.ticket?.providerRef?.profileId)) {
            row.state = 'queued';
            row.changed = Date.now();
            store.put(row);
          }
        }
      });
    }
    return {provisioned, tier, pluginStates, pluginStateGuards};
  }

  // ---- current origin grants (revocation intersection) ------------------
  // A signed ticket is a standing capability, but it is not a grant that
  // outlives the user's domain authorization: at execution time every
  // browser origin must be in ticket.scope.browserOrigins AND in the
  // user's current browser-origin grant list, and every non-provider
  // network origin in ticket.scope.origins AND in the current agent
  // network grant list. The app syncs both lists here on every grant
  // change, on load, and piggybacked on provision; the copy is sealed
  // under the custodian KEK (AES-GCM, AAD-bound) with a monotonic seq, so
  // direct storage tampering is detected and fails closed instead of
  // resurrecting a revoked origin. Tier A keeps this in the extension
  // origin, which page scripts cannot read at all; writes arrive only
  // through the exact-app-origin bridge. A missing list (never synced:
  // tickets issued before this mechanism, app not opened since) also
  // fails closed for grant-dependent origins, while reminders and
  // provider-only schedules (credential-bound origins, below) still run.
  const ORIGIN_GRANTS_ID = 'origin-grants';
  function validateOriginList(list) {
    if (!Array.isArray(list) || list.length > 1024) throw Error('BG_INVALID');
    for (const origin of list) {
      if (typeof origin !== 'string' || !ORIGIN.test(origin)) throw Error('BG_INVALID');
      const url = new URL(origin);
      if (url.origin !== origin || url.username || url.password) throw Error('BG_INVALID');
    }
    return [...new Set(list)].sort();
  }
  function normalizeOriginGrants(source) {
    if (!source || typeof source !== 'object') throw Error('BG_INVALID');
    // Both lists are required: a missing field used to default to []
    // (silently revoking everything) or, worse, let a partial sync
    // look authoritative. Missing/malformed is BG_INVALID, never a
    // guessed empty list.
    const browser = source.browser ?? source.browserOrigins;
    const network = source.network ?? source.networkOrigins;
    if (browser === undefined || network === undefined) throw Error('BG_INVALID');
    const version = source.version ?? null;
    if (version !== null && (!Number.isSafeInteger(version) || version < 0))
      throw Error('BG_INVALID');
    return {
      browser: validateOriginList(browser),
      network: validateOriginList(network),
      version,
    };
  }
  async function readOriginGrants() {
    const row = await custodianGet(ORIGIN_GRANTS_ID);
    if (!row) return {synced: false, browser: [], network: [], seq: 0};
    try {
      if (!row.sealed) throw Error('unsealed');
      const parsed = JSON.parse(await openWith(await kek(), ORIGIN_GRANTS_ID, row.sealed));
      const grants = normalizeOriginGrants(parsed);
      if (!Number.isSafeInteger(parsed.seq) || parsed.seq < 1) throw Error('seq');
      return {synced: true, ...grants, version: grants.version ?? 0, seq: parsed.seq};
    } catch {
      // Tampered or corrupt grant copy: never fall back to ticket scope
      // alone. The next app sync overwrites it with the true lists.
      throw Error('BG_ORIGIN_GRANTS_INVALID: 背景 custodian 的網域授權清單完整性檢查失敗，拒絕存取；開啟 app 重新同步後可恢復');
    }
  }
  async function storeOriginGrants(source) {
    const grants = normalizeOriginGrants(source);
    let existing = null;
    try { existing = await readOriginGrants(); } catch { /* repaired below */ }
    // Compare-and-swap on the app's monotonic grant version: a stale
    // tab or piggybacked snapshot (older version, or same version with
    // different content — the loser of a cross-tab race) must never
    // resurrect a revocation a newer sync already sealed. The error
    // names the sealed version so the app can bump past it (local
    // storage cleared) and retry with the true current lists.
    if (existing?.synced && (existing.version ?? 0) > 0 &&
        (grants.version === null || grants.version < existing.version ||
         (grants.version === existing.version &&
          canonicalJson({browser: existing.browser, network: existing.network}) !==
            canonicalJson({browser: grants.browser, network: grants.network})))) {
      await audit('origin-grants-stale-rejected', null,
        {sealedVersion: existing.version, incomingVersion: grants.version});
      throw Error(`BG_ORIGIN_GRANTS_STALE:${existing.version}`);
    }
    if (existing?.synced &&
        canonicalJson({browser: existing.browser, network: existing.network}) ===
          canonicalJson({browser: grants.browser, network: grants.network})) {
      return {seq: existing.seq, unchanged: true};
    }
    const seq = (existing?.seq ?? 0) + 1;
    const sealed = await sealWith(await kek(), ORIGIN_GRANTS_ID,
      JSON.stringify({...grants, version: grants.version ?? existing?.version ?? 0, seq, updatedAt: Date.now()}));
    await custodianPut({id: ORIGIN_GRANTS_ID, sealed, seq, updated: Date.now()});
    await audit(existing && !existing.synced ? 'origin-grants-synced' : 'origin-grants-updated',
      null, {seq, browser: grants.browser.length, network: grants.network.length,
        hash: await sha256Hex(canonicalJson(grants))});
    return {seq, unchanged: false};
  }
  // Origins the credential itself authorizes (the provider endpoint the
  // user configured, plus the ChatGPT plan hosts). These enter
  // ticket.scope.origins automatically at issue time and were never
  // domain grants, so revoking a domain grant must not kill the model
  // connection; every other scope origin is grant-dependent.
  function providerOrigins(bundle) {
    const origins = new Set();
    try {
      const tuple = JSON.parse(bundle?.provider ?? 'null');
      const base = tuple?.[0]?.base_url;
      if (typeof base === 'string') {
        const url = new URL(base);
        if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
          origins.add(url.origin);
        }
      }
    } catch { /* malformed bundle: no exemption, fail closed */ }
    if (bundle?.kind === 'ChatGptPlan') {
      for (const origin of ['https://auth.openai.com', 'https://chatgpt.com',
        'https://api.openai.com']) origins.add(origin);
    }
    return origins;
  }
  const revokedError = origin => Error(
    `BG_ORIGIN_REVOKED: ${origin} 的網域授權已撤銷，背景 ticket 不得存取；重新授權後同一排程可恢復執行`);
  const unsyncedError = origin => Error(
    `BG_ORIGIN_GRANTS_UNSYNCED: 尚未同步目前網域授權清單到背景 custodian，拒絕存取 ${origin}；開啟 app 後將自動同步`);

  async function credentialFor(ticket) {
    if (!ticket.providerRef) return null;
    const {profileId, credentialEpoch} = ticket.providerRef;
    let bundle = null;
    if (tier === 'A') {
      const row = await custodianGet('credential:' + profileId);
      if (row?.sealed) bundle = JSON.parse(await openWith(await kek(), 'credential:' + profileId, row.sealed));
    } else {
      bundle = memoryCredentials.get(profileId) ?? null;
    }
    if (!bundle) return {error: tier === 'A' ? 'BG_CREDENTIAL_NOT_PROVISIONED' : 'BG_UNLOCK_REQUIRED'};
    if (bundle.providerRef.credentialEpoch !== credentialEpoch) return {error: 'BG_PROVIDER_CHANGED'};
    return {bundle};
  }

  // ---- execution ----------------------------------------------------------
  async function claim() {
    if (maintenance) return null;
    const clients = await owners();
    return transactJobs((store, rows) => {
      if (maintenance || !enabled(rows)) return null;
      cancelRevokedRows(store,rows);
      const jobs = expire(store, rows).filter(row=>!ticketRevoked(row.ticket ?? {},rows));
      const now = Date.now();
      for (const row of jobs) {
        if (row.state === 'held' && !clients.has(row.owner)) {
          row.state = tier !== 'A' && row.ticket?.secret ? 'unlock_required' : 'queued';
          row.changed = now;
          delete row.owner;
          store.put(row);
        }
      }
      if (jobs.some(row => row.state === 'running')) return null;
      for (const row of jobs) {
        if (row.state==='scheduled' && row.ticket?.parentTicketId &&
            !hasBudget(budgetRemaining(row.ticket,ledgerFor(row,rows)))) {
          row.state='needs_attention';row.error='BG_BUDGET_EXHAUSTED';row.changed=now;
          store.put(row);
        }
      }
      const candidates = jobs.filter(row =>
        (row.state === 'queued' || row.state === 'scheduled') && row.due <= now && runnable(row))
        .sort((a, b) => a.due - b.due || a.created - b.created);
      const job = candidates[0];
      if (!job) return null;
      const claimed = {
        ...job, state: 'running', attempts: job.attempts + 1, changed: now,
        lease: {id: crypto.randomUUID(), heartbeat: now, expiresAt: now + leaseMs},
      };
      if (job.state === 'scheduled') {
        const due = job.repeatMs
          ? job.due + (Math.floor((now - job.due) / job.repeatMs) + 1) * job.repeatMs : null;
        if (due == null) store.delete(job.id);
        else store.put({...job, due, changed: now});
        claimed.id = crypto.randomUUID();
        claimed.occurrenceOf = job.id;
        claimed.created = now;
        claimed.due = job.due;
        delete claimed.repeatMs;
      }
      store.put(claimed);
      return claimed;
    });
  }

  async function heartbeat(job) {
    const now = Date.now();
    await transactJobs((store, rows) => {
      const row = rows.find(item => item.id === job.id);
      if (row?.state === 'running' && row.lease?.id === job.lease.id && row.lease.expiresAt >= now &&
          !ticketRevoked(row.ticket,rows)) {
        row.lease = {...row.lease, heartbeat: now, expiresAt: now + leaseMs};
        row.changed = now;
        store.put(row);
      }
    }).catch(() => {});
  }

  async function storeSealedChunks(job, key, kind, text) {
    const chunks = [];
    for (let offset = 0; offset < text.length || offset === 0; offset += 65536) {
      chunks.push(text.slice(offset, offset + 65536));
      if (offset + 65536 >= text.length) break;
    }
    const sealed = [];
    for (let i = 0; i < chunks.length; i++) {
      sealed.push({id: `${job.id}:${kind}:${i}`, jobId: job.id, kind, seq: i,
        sealed: await sealWith(key, `${job.id}:${kind}:${i}`, chunks[i])});
    }
    await transactBlobs(store => { for (const row of sealed) store.put(row); });
    return {chunks: sealed.length, bytes: encoder.encode(text).length};
  }

  async function readSealedChunks(job, key, kind, ref) {
    if (!ref) return null;
    const rows = await transactBlobs((store, rows) => rows);
    const parts = rows.filter(row => row.jobId === job.id && row.kind === kind)
      .sort((a, b) => a.seq - b.seq);
    let text = '';
    for (const part of parts) text += await openWith(key, `${job.id}:${kind}:${part.seq}`, part.sealed);
    return text;
  }

  async function finish(job, patch) {
    let finished = false;
    await transactJobs((store, rows) => {
      const row = rows.find(item => item.id === job.id);
      if (row?.state === 'running' && row.lease?.id === job.lease.id) {
        if (ticketRevoked(job.ticket, rows)) {
          settleBudget(store,rows,row);
          store.put({...row,state:'cancelled',error:'BG_TICKET_REVOKED',payload:null,
            wrappedKey:null,lease:null,changed:Date.now()});
          return;
        }
        const elapsed = patch.usage && {maxTurns:patch.usage.turns - (row.usage?.turns ?? 0),
          maxWallMs:patch.usage.wallMs - (row.usage?.wallMs ?? 0),
          maxRuns:(patch.runs ?? row.runs ?? 0) - (row.runs ?? 0)};
        const ledger = settleBudget(store,rows,row,elapsed && patch.state !== 'failed' &&
          patch.error !== 'BG_RESULT_UNKNOWN' ? elapsed : null);
        if (patch.state==='queued' && ledger && !hasBudget(budgetRemaining(row.ticket,ledger)))
          patch={...patch,state:'needs_attention',error:'BG_BUDGET_EXHAUSTED'};
        store.put({...row, ...patch, lease: null, changed: Date.now()});
        finished = true;
      }
    });
    return finished;
  }

  async function runOne() {
    const job = await claim();
    if (!job) return false;
    const started = Date.now();
    const ticket = job.ticket;
    let payload = {};
    const fail = async (error, state = 'failed', detail = null) => {
      const output = {error, detail: detail ? String(detail).slice(0, 300) : null,
        task: payload.task, sourceSession:payload.sourceSession, sessionId: payload.sessionId, scheduleId: job.scheduleId ?? null};
      let resultRef = null;
      // Revocation already committed the cancelled state; do not seal
      // a late error or result using the old in-memory wrapped key.
      if (!await transactJobs((store,rows)=>rows.some(row=>row.id===job.id &&
          row.state==='running' && row.lease?.id===job.lease.id))) return true;
      try {
        const key = await jobKey(job);
        resultRef = await storeSealedChunks(job, key, 'result', JSON.stringify(output));
      } catch { /* row still records the error code */ }
      if (!await finish(job, {state, error, resultRef, payload: null, runs: (job.runs ?? 0) + 1,
        usage: {wallMs: (job.usage?.wallMs ?? 0) + (Date.now() - started), turns: (job.usage?.turns ?? 0) + 1}})) return true;
      await audit('run-blocked', ticket?.ticketId, {error, state});
      await notify(job, state);
      return true;
    };
    try {
      await verifyTicket(ticket, true);
      if (ticket.expiresAt < Date.now()) return fail('BG_TICKET_EXPIRED', 'needs_attention');
      const key = await jobKey(job);
      payload = JSON.parse(await openWith(key, ticket.ticketId + ':payload', job.payload));
      const ticketHash = await sha256Hex(canonicalJson(ticket));
      if (payload.ticketHash !== ticketHash) return fail('BG_TICKET_TAMPERED', 'needs_attention');
      delete payload.ticketHash;
      const budget = ticket.budget;
      if ((job.runs ?? 0) >= budget.maxRuns || (job.usage?.wallMs ?? 0) >= budget.maxWallMs ||
          (job.usage?.turns ?? 0) >= budget.maxTurns) {
        return fail('BG_BUDGET_EXHAUSTED', 'needs_attention');
      }
      if (!ticket.providerRef) {
        await reserveRun(job);
        // Reminder: provider-less ticket, tools=[]; notification is the work.
        const output = {output: payload.task, text: payload.task, task: payload.task,
          sourceSession:payload.sourceSession,startAt:payload.startAt,sourceTurn:payload.sourceTurn,due:job.due,processedAt:started,
          sessionId: payload.sessionId ?? null, scheduleId: job.scheduleId ?? null};
        const resultRef = await storeSealedChunks(job, key, 'result', JSON.stringify(output));
        // Win the lease before notifying. A crash after commit leaves an
        // unknown delivery, never a second send for this occurrence.
        if (!await finish(job, {state:'completed',error:null,resultRef,payload:null,
          summary:null,delivery:'unknown',runs:(job.runs??0)+1,
          usage:{wallMs:(job.usage?.wallMs??0)+(Date.now()-started),turns:0}})) return true;
        const delivery=await notify(job,'completed',payload.task).catch(()=> 'unknown');
        await transactJobs((store,rows)=>{
          const row=rows.find(item=>item.id===job.id);
          if(row)store.put({...row,delivery});
        }).catch(()=>{});
        await audit('run-completed', ticket.ticketId, {reminder:true,delivery}).catch(()=>{});
        return true;
      }
      const credential = await credentialFor(ticket);
      if (credential.error) {
        const state = credential.error === 'BG_UNLOCK_REQUIRED' ? 'unlock_required' : 'needs_attention';
        // Provider change / missing provision: explicit visible state,
        // schedule row (if recurring) is untouched and not deleted.
        await finish(job, {state, error: credential.error});
        await audit('run-blocked', ticket.ticketId, {error: credential.error});
        await notify(job, 'failed');
        return true;
      }
      const segment = await reserveRun(job);
      const checkpointText = await readSealedChunks(job, key, 'checkpoint', job.checkpointRef);
      const checkpoint = checkpointText ? JSON.parse(checkpointText) : null;
      await audit('run-started', ticket.ticketId, {runs: job.runs ?? 0, tier});
      const beat = setInterval(() => void heartbeat(job), Math.max(1000, leaseMs / 3));
      const controller = new AbortController();
      activeRuns.set(job,controller);
      let checking=false;
      // Another queue instance may revoke in the same DB. The executor
      // observes local cancellation immediately, and cross-instance
      // cancellation independently of heartbeat. Every external action
      // also checks the live ticket and lease immediately before dispatch.
      const watch=setInterval(async()=>{
        if(checking || controller.signal.aborted)return;
        checking=true;
        try { await assertRunAuthorized(job); }
        catch(error) { controller.abort(error); }
        finally {checking=false;}
      },250);
      let result;
      let pluginStates = {}, pluginStateGuards = {};
      try {
        runtime ??= loadRuntime();
        const run = await runtime;
        await assertRunAuthorized(job);
        const host = makeHost(job, payload, credential.bundle, controller.signal);
        pluginStates = host.pluginStates;
        pluginStateGuards = host.pluginStateGuards;
        try {
        result = await run(JSON.stringify({
          task: payload.task, context: payload.context ?? null,
          sessionId: payload.sessionId ?? null, source: job.source,
          read_workspace: payload.readWorkspace === true,
          files: payload.files ?? [],
          provider: credential.bundle.provider,
          ticket, checkpoint,
          deadlineMs: segment.maxWallMs,
          appliedWrites: checkpoint?.appliedWrites ?? [],
          pluginTools: await pluginToolDefs(ticket),
          tier,
        }), host);
        } finally {
          // Close any browser popup the run opened (best effort).
          if (host.browserUsed && browserCall) {
            await browserCall({op: 'end', ticketId: ticket.ticketId}).catch(() => {});
          }
          // Close hosted view-plugin frames for this ticket.
          if (pluginCall) {
            await pluginCall({op: 'end', ticketId: ticket.ticketId}).catch(() => {});
          }
        }
      } finally {
        clearInterval(beat);clearInterval(watch);activeRuns.delete(job);
        controller.abort();
      }
      await assertRunAuthorized(job);
      const parsed = typeof result === 'string' ? JSON.parse(result) : result;
      if (parsed.credentialUpdate && ticket.providerRef) {
        // Rotated ChatGPT credential from the executor: re-seal into the
        // custodian bundle (tier A) or refresh memory (tier B/C).
        try {
          const current = await credentialFor(ticket);
          if (current.bundle) {
            const tuple = JSON.parse(current.bundle.provider);
            if (tuple[2] && typeof tuple[2] === 'object') tuple[2].credential = parsed.credentialUpdate;
            const bundle = {...current.bundle, provider: JSON.stringify(tuple)};
            if (tier === 'A') {
              const id = 'credential:' + ticket.providerRef.profileId;
              await custodianPut({id, sealed: await sealWith(await kek(), id, JSON.stringify(bundle)),
                credentialEpoch: ticket.providerRef.credentialEpoch, updated: Date.now()});
            } else memoryCredentials.set(ticket.providerRef.profileId, bundle);
            await audit('credential-rotated', ticket.ticketId, {});
          }
        } catch { /* next provision reconciles */ }
        delete parsed.credentialUpdate;
      }
      const wallMs = (job.usage?.wallMs ?? 0) + (Date.now() - started);
      const turns = (job.usage?.turns ?? 0) + (parsed.turns ?? 1);
      for (const entry of parsed.audit ?? []) {
        await audit(entry.type ?? 'tool-call', ticket.ticketId, entry.detail ?? {});
      }
      if (parsed.error || parsed.blocked || (parsed.yielded && external(ticket))) {
        const reason=failureReason(parsed.error || parsed.blocked || 'BG_RESULT_UNKNOWN');
        return fail(reason.code,reason.state,parsed.detail);
      }
      if (parsed.yielded) {
        // Segment deadline: checkpoint and re-queue; the turn is not lost.
        const checkpointRef = await storeSealedChunks(job, key, 'checkpoint',
          JSON.stringify(parsed.checkpoint ?? {}));
        const exhausted = wallMs >= budget.maxWallMs || turns >= budget.maxTurns ||
          (job.runs ?? 0) + 1 >= budget.maxRuns;
        if (!await finish(job, {
          state: exhausted ? 'needs_attention' : 'queued',
          error: exhausted ? 'BG_BUDGET_EXHAUSTED' : null,
          checkpointRef, runs: (job.runs ?? 0) + 1, usage: {wallMs, turns},
          due: Date.now() + 1000,
        })) return true;
        await audit('run-yielded', ticket.ticketId, {wallMs, turns, exhausted});
        return true;
      }
      const output = {...parsed,sourceSession:payload.sourceSession,sourceTurn:payload.sourceTurn,task: payload.task, sessionId: payload.sessionId ?? null,
        scheduleId: job.scheduleId ?? null,
        ...(Object.keys(pluginStates).length ? {pluginStates, pluginStateGuards} : {})};
      delete output.audit;
      delete output.checkpoint;
      const resultRef = await storeSealedChunks(job, key, 'result', JSON.stringify(output));
      const text = typeof parsed.text === 'string' ? parsed.text : '';
      if (!await finish(job, {state: 'completed', error: null, resultRef, payload: null,
        // Row summary is capped well under 2KiB; secret jobs keep only a
        // generic marker in the row, full text is in the sealed result.
        summary: ticket.secret ? null : text.slice(0, 512),
        runs: (job.runs ?? 0) + 1, usage: {wallMs, turns}})) return true;
      await audit('run-completed', ticket.ticketId, {wallMs, turns, resultBytes: resultRef.bytes});
      await notify(job, 'completed');
      return true;
    } catch (error) {
      runtime = undefined;
      const {code,state}=failureReason(error);
      return fail(code,state,error?.message ?? error);
    }
  }

  async function pluginBundle(pluginId) {
    if (tier === 'A') {
      const row = await custodianGet('plugin:' + pluginId);
      if (!row?.sealed) return null;
      return JSON.parse(await openWith(await kek(), 'plugin:' + pluginId, row.sealed));
    }
    return memoryPlugins.get(pluginId) ?? null;
  }

  // Tool definitions for exactly the plugin tools this ticket grants, so
  // the executor's model only sees scoped plugin tools.
  async function pluginToolDefs(ticket) {
    const defs = [];
    for (const spec of ticket.scope.plugins ?? []) {
      const [pluginId, toolName] = spec.split(':');
      const bundle = await pluginBundle(pluginId).catch(() => null);
      if(ticket.pluginRevisions && (!bundle || bundle.revision!==ticket.pluginRevisions[ticket.scope.plugins.indexOf(spec)]))
        throw Error('BG_NEEDS_ATTENTION: plugin revision changed');
      const pkg = bundle?.kind === 'view'
        ? JSON.parse(bundle.pkgJson) : bundle?.pkg;
      const tool = pkg?.tools?.find(item => item.name === toolName);
      if (!tool) continue;
      defs.push({name: `wasm_ui_${pluginId}__${toolName}`, pluginId, tool: toolName,
        description: tool.description ?? '', revision: bundle.revision ?? bundle.sha256,
        inputSchema: tool.inputSchema ?? {type: 'object'}});
    }
    return defs;
  }

  function makeHost(job, payload, credentialBundle = null, signal) {
    const ticket = job.ticket;
    const provider = providerOrigins(credentialBundle);
    const views = new Map();
    const host = {
      ticket,
      browserUsed: false,
      pluginStates: {}, pluginStateGuards: {},
      // Intersection, checked fresh on every access so a revocation
      // mid-run also applies: ticket scope AND current grant list.
      // Provider origins are credential-bound, not domain grants.
      async authorizeNetwork(value) {
        await assertRunAuthorized(job);
        const url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
            !ticket.scope.origins.includes(url.origin)) {
          await audit('origin-denied', ticket.ticketId, {origin: url.origin});
          throw Error('BG_NETWORK_AUTHORIZATION_REQUIRED');
        }
        if (!provider.has(url.origin)) {
          const grants = await readOriginGrants();
          if (!grants.synced) {
            await audit('origin-grants-unsynced', ticket.ticketId, {origin: url.origin});
            throw unsyncedError(url.origin);
          }
          if (!grants.network.includes(url.origin)) {
            await audit('origin-revoked', ticket.ticketId, {origin: url.origin});
            throw revokedError(url.origin);
          }
        }
        await audit('origin-connect', ticket.ticketId, {origin: url.origin});
        await assertRunAuthorized(job);
      },
      async browser(request) {
        await assertRunAuthorized(job);
        if (tier !== 'A' || !browserCall) {
          await audit('browser-needs-attention', ticket.ticketId, {tier});
          throw Error('BG_NEEDS_ATTENTION');
        }
        const inner = request?.request?.request ?? request?.request ?? request;
        const target = request?.url ?? request?.request?.url ?? inner?.action?.url;
        // Fresh intersection per call: allowedOrigins handed to the
        // custodian/content script is scope ∩ current grants, so
        // snapshot landing origins and click/submit destinations are
        // re-checked there too; revokedOrigins lets those layers name
        // the revocation instead of a generic scope denial.
        const grants = await readOriginGrants();
        const allowedOrigins = ticket.scope.browserOrigins
          .filter(origin => grants.browser.includes(origin));
        const revokedOrigins = ticket.scope.browserOrigins
          .filter(origin => !grants.browser.includes(origin));
        const known = [];
        if (target) {
          try { known.push(new URL(target).origin); } catch { /* custodian validates */ }
        }
        if (typeof inner?.binding?.origin === 'string') known.push(inner.binding.origin);
        for (const origin of known) {
          if (revokedOrigins.includes(origin)) {
            await audit(grants.synced ? 'browser-origin-revoked' : 'origin-grants-unsynced',
              ticket.ticketId, {origin});
            throw grants.synced ? revokedError(origin) : unsyncedError(origin);
          }
          if (target && origin === known[0] &&
              !ticket.scope.browserOrigins.includes(origin)) {
            await audit('browser-origin-denied', ticket.ticketId, {origin});
            throw Error(`BG_NETWORK_AUTHORIZATION_REQUIRED: ${origin} (background browser ticket)`);
          }
        }
        // browser_action arrives wrapped {request:{request:{action}}}
        // from the tools layer (inspect/action ops).
        const action = inner?.action?.type;
        if (action && !ticket.scope.browserActions.includes(action)) {
          await audit('browser-action-denied', ticket.ticketId, {action});
          throw Error('BG_NEEDS_ATTENTION');
        }
        await assertRunAuthorized(job);
        host.browserUsed = true;
        return browserCall({...request, ticketId: ticket.ticketId,
          allowedOrigins, revokedOrigins, grantsSynced: grants.synced,
          windowOptions: payload.browserWindow});
      },
      async plugin(request) {
        await assertRunAuthorized(job);
        const spec = `${request?.pluginId}:${request?.tool}`;
        if (!(ticket.scope.plugins ?? []).includes(spec)) {
          await audit('plugin-denied', ticket.ticketId, {spec});
          throw Error('BG_NEEDS_ATTENTION');
        }
        if (tier !== 'A' || !pluginCall) {
          await audit('plugin-needs-attention', ticket.ticketId, {spec, tier});
          throw Error('BG_NEEDS_ATTENTION');
        }
        return withPlugin(request.pluginId, async () => {
          await assertRunAuthorized(job);
          const bundle = await pluginBundle(request.pluginId);
          if(ticket.pluginRevisions && bundle?.revision!==ticket.pluginRevisions[ticket.scope.plugins.indexOf(spec)])
            throw Error('BG_NEEDS_ATTENTION: plugin revision changed');
          if (!bundle) {
            await audit('plugin-needs-attention', ticket.ticketId, {spec, reason: 'not-provisioned'});
            throw Error('BG_NEEDS_ATTENTION');
          }
          let view;
          if (bundle.kind === 'view') {
            const prior = await storedView(bundle.id);
            view = views.get(bundle.id);
            if (!view) {
              view = {...await mountView(bundle, prior), source: bundle.sha256, stamp: prior?.stamp};
              views.set(bundle.id, view);
            } else if (view.source !== bundle.sha256 || view.stamp !== prior?.stamp) {
              throw Error('BG_NEEDS_ATTENTION: plugin storage changed');
            }
          }
          await assertRunAuthorized(job);
          const outcome = await pluginCall({
            bundle: view?.bundle ?? bundle, tool: request.tool, args: request.args ?? {}, ticketId: ticket.ticketId,
          });
          await assertRunAuthorized(job);
          await audit('plugin-call', ticket.ticketId, {spec, sha256: bundle.sha256});
          if (bundle.kind === 'view') {
            // View host wraps {result, pluginState}; seal flushed vault
            // state in the custodian for handoff at next provision, and
            // surface it in the job result for the reopened app.
            const state = outcome?.pluginState;
            if (state && view.guard) {
              if (typeof state !== 'object' || Array.isArray(state) ||
                  encoder.encode(JSON.stringify(state)).length > 256 * 1024)
                throw Error('BG_NEEDS_ATTENTION: invalid plugin storage');
              const guard = view.guard;
              if (tier === 'A') {
                const id = 'plugin-state:' + request.pluginId;
                const stamp = crypto.randomUUID();
                const sealed = await sealWith(await kek(), id, JSON.stringify({state, guard, stamp}));
                await custodianPut({id, version: 2, sealed, updated: Date.now()});
                view.stamp = stamp;
              }
              host.pluginStates[request.pluginId] = state;
              host.pluginStateGuards[request.pluginId] = guard;
            }
            return outcome?.result;
          }
          return outcome;
        });
      },
      async createSubticket(request) {
        await assertRunAuthorized(job);
        return createSubticket(job, request, payload.browserWindow);
      },
      async audit(type, detail) { await assertRunAuthorized(job); await audit(type, ticket.ticketId, detail ?? {}); },
      async heartbeat() { await assertRunAuthorized(job); await heartbeat(job); },
      async checkAlive() { await assertRunAuthorized(job); },
      waitRevoked() {
        return new Promise(resolve => {
          const stopped=()=>resolve(failureReason(signal.reason).code);
          if (signal.aborted) stopped();
          else signal.addEventListener('abort',stopped,{once:true});
        });
      },
    };
    return host;
  }

  async function createSubticket(parentJob, request, browserWindow) {
    const parent = parentJob.ticket;
    const scope = validateScope(request.scope);
    const {remaining,ancestors} = await transactJobs((store,rows)=>{
      checkRunLive(parentJob,rows);
      const ledger=ledgerFor(parentJob,rows);
      if(ledger.active?.leaseId!==parentJob.lease.id)throw Error('BG_SUBTICKET_SCOPE');
      return {remaining:budgetRemaining(parent,ledger),ancestors:[...ancestry(parent,rows)]};
    });
    if (!hasBudget(remaining)) throw Error('BG_SUBTICKET_SCOPE');
    // The automatic tool request has no caller budget. Give it at most
    // one quarter of the parent's original allowance, capped by what
    // remains (the running segment is already reserved). Explicit
    // requests are validated strictly rather than silently widened.
    const allocation=Object.fromEntries(budgetFields.map(k=>
      [k,Math.min(remaining[k],Math.max(1,Math.floor(parent.budget[k]/4)))]));
    const budget=validateBudget(request.budget ?? {...allocation,
      perRunDeadlineMs:Math.min(parent.budget.perRunDeadlineMs,allocation.maxWallMs)});
    if (!scopeSubset(scope, parent.scope) || !budgetSubset(budget, parent.budget, remaining) ||
        !Number.isSafeInteger(request.expiresAt) || request.expiresAt > parent.expiresAt ||
        (request.providerRef && request.providerRef !== 'parent' &&
         canonicalJson(request.providerRef) !== canonicalJson(parent.providerRef))) {
      await audit('subticket-denied', parent.ticketId, {});
      throw Error('BG_SUBTICKET_SCOPE');
    }
    const ticket = {
      v: 2, ticketId: crypto.randomUUID(), issuedBy: 'custodian',
      parentTicketId: parent.ticketId, parentBudgetId:budgetId(parentJob), ancestorTicketIds:ancestors,
      providerRef: request.providerRef === 'parent' ? parent.providerRef
        : ('providerRef' in request ? request.providerRef : parent.providerRef),
      secret: (request.providerRef === null) ? false : parent.secret,
      tier: parent.tier, scope, budget,
      expiresAt: request.expiresAt, revokeEpoch: parent.revokeEpoch ?? 0,
    };
    if(parent.pluginRevisions)ticket.pluginRevisions=scope.plugins.map(spec=>parent.pluginRevisions[parent.scope.plugins.indexOf(spec)]);
    const child = await enqueue({
      ticket, due: request.due, schedule: request.schedule ?? null,
      payload: {task: request.task, context: request.context ?? null, browserWindow},
    }, null, true, parentJob);
    await audit('subticket-issued', ticket.ticketId, {parentTicketId: parent.ticketId});
    return child;
  }

  async function notify(job, state, message) {
    const policy = await transactJobs((store, rows) => rows.find(row => row.id === POLICY));
    if (!policy?.notifications) return 'disabled';
    if (message && policy.daytime && !withinHours(policy,new Date().getHours())) return 'quiet';
    try {return await onNotify(job,state,policy,message)===false ? 'denied' : 'sent';}
    catch {return 'failed';}
  }

  async function scheduleWake() {
    const nextDue = await transactJobs((store, rows) => {
      if (!enabled(rows)) return null;
      const jobs = expire(store, rows);
      return jobs.reduce((earliest, row) => {
        if (row.state === 'held') return Math.min(earliest, Date.now() + 30000);
        if (row.state === 'running') return Math.min(earliest, (row.lease?.expiresAt ?? row.changed) + 1000);
        if (['queued', 'scheduled'].includes(row.state)) {
          const due = runnable(row) ? row.due : Math.max(row.due,Date.now()+60000);
          return Math.min(earliest,due);
        }
        return earliest;
      }, Infinity);
    });
    await onDue(Number.isFinite(nextDue) ? nextDue : null);
  }

  function wake() {
    if (running) return running;
    const drain = async () => {
      await migrate();
      // Fair drain: due order, bounded by a generous anti-explosion cap
      // (64 jobs / 10 minutes) instead of the old 4-job/5s window that
      // starved due batches. Segments yield and re-queue within budget.
      const started = Date.now();
      for (let i = 0; i < 64 && Date.now() - started < 10 * 60000; i++) {
        if (!await runOne()) break;
      }
      await scheduleWake();
    };
    running = drain().finally(() => { running = undefined; });
    return running;
  }

  async function readResult(message) {
    const row = await transactJobs((store, rows) =>
      expire(store, rows).find(item => item.id === message.id));
    if (!row?.resultRef) return null;
    const key = await jobKey(row);
    const text = await readSealedChunks(row, key, 'result', row.resultRef);
    const output = JSON.parse(text);
    const full = typeof output.text === 'string' ? output.text
      : typeof output.output === 'string' ? output.output : '';
    const offset = Math.max(0, message.offset ?? 0);
    const limit = Math.min(Math.max(1, message.limit ?? 16384), 262144);
    return {
      ...output,
      text: full.slice(offset, offset + limit),
      total: full.length, offset,
      nextOffset: offset + limit < full.length ? offset + limit : null,
    };
  }

  async function handle(message, owner, reply) {
    if (maintenance) throw Error('ui.maintenance.running');
    await migrate();
    if (['enqueue', 'hold', 'schedule-create'].includes(message.action)) {
      if (message.originGrants) await storeOriginGrants(message.originGrants).catch(error=>{if(!String(error?.message).startsWith('BG_ORIGIN_GRANTS_STALE'))throw error;});
      const row = await enqueue(message, message.action === 'hold' ? owner : null);
      reply(row);
      if (message.action !== 'hold') await wake();
      else await scheduleWake();
    } else if (message.action === 'origin-grants') {
      // Grant/revoke sync from the app (exact-origin bridge tier A,
      // same-origin service worker tier B). Stored sealed; see
      // readOriginGrants. No wake: revocation must not start work, and
      // the next due run reads the fresh lists.
      reply(await storeOriginGrants(message));
    } else if (message.action === 'provision') {
      reply(await provision(message));
      await wake();
    } else if (message.action === 'revoke') {
      const removed = await transactJobs((store, rows) => {
        const ids=new Set();
        if(typeof message.ticketId==='string' && message.ticketId) ids.add(message.ticketId);
        if(typeof message.id==='string' && message.id)
          for(const row of rows)if((row.scheduleId===message.id || row.id===message.id) && row.ticket)ids.add(row.ticket.ticketId);
        for(const ticketId of ids){
          const marker={id:revokeId(ticketId),kind:'ticket-revoked',ticketId,revokedAt:Date.now()};
          store.put(marker);
          rows.push(marker);
        }
        return cancelRevokedRows(store,rows);
      });
      await signalRevokedRuns();
      await audit('ticket-revoked', message.ticketId ?? null, {count: removed});
      reply(removed);
      await scheduleWake();
    } else if (message.action === 'policy') {
      const result = await transactJobs((store, rows) => {
        const policy = {...rows.find(row => row.id === POLICY), id: POLICY};
        // Only a field that passes its type check counts as a write: a
        // malformed value ({enabled:'yes'}) must not create a policy row
        // with enabled coerced to false and silently disable background.
        let writes = false;
        if(typeof message.daytime==='boolean'){policy.daytime=message.daytime;writes=true;}
        if ('startHour' in message || 'endHour' in message) { // reminderHours throws BG_INVALID on bad values
          Object.assign(policy,reminderHours({...policy,...message})); writes = true;
        }
        if (typeof message.enabled === 'boolean') { policy.enabled = message.enabled; writes = true; }
        if (typeof message.notifications === 'boolean') { policy.notifications = message.notifications; writes = true; }
        if (['en', 'zh-Hant'].includes(message.locale)) { policy.locale = message.locale; writes = true; }
        if (writes) store.put({...policy, enabled: !!policy.enabled});
        if (message.enabled === false) {
          for (const row of rows) {
            if (['held', 'queued', 'failed', 'interrupted', 'unlock_required'].includes(row.state)) store.delete(row.id);
          }
        }
        return {enabled: !!policy.enabled, notifications: !!policy.notifications, daytime:!!policy.daytime, ...reminderHours(policy), locale: policy.locale};
      });
      reply(result);
      if (message.enabled) await wake();
      else if (message.enabled === false) await scheduleWake();
    } else if (message.action === 'finish') {
      await transactJobs((store, rows) => {
        if (rows.some(row => row.id === message.id && row.owner === owner && row.state === 'held')) {
          store.delete(message.id);
        }
      });
      reply(null);
      await scheduleWake();
    } else if (['list', 'schedule-list', 'session-jobs'].includes(message.action)) {
      const result = await transactJobs((store, rows) => {
        const jobs = expire(store, rows);
        if (message.action === 'schedule-list') {
          return jobs.filter(row => ['scheduled', 'needs_attention'].includes(row.state) && row.scheduleId)
            .map(status);
        }
        if (message.action === 'session-jobs') return jobs.filter(row => row.source === 'resume').map(status);
        return jobs.filter(row => row.state !== 'held').map(status).sort((a, b) => b.created - a.created);
      });
      reply(result);
    } else if (message.action === 'invalidate-snapshots') {
      // Back-compat name: provider/profile/key changed. Tickets are NOT
      // deleted; the credential epoch mismatch surfaces explicitly at run
      // time (BG_PROVIDER_CHANGED / needs_attention). Only legacy rows
      // (already migrated/invalidated) are affected. Returns 0 deletions.
      await audit('provider-change-noted', null, {});
      reply(0);
    } else if (['snooze','acknowledge'].includes(message.action)) {
      await transactJobs((store,rows)=>{
        const row=expire(store,rows).find(item=>item.id===message.id);
        if (!row?.ticket || row.ticket.providerRef || !row.scheduleId) throw Error('BG_INVALID');
        if(message.action==='snooze'){
          if(row.state!=='scheduled'||row.repeatMs||row.due+600000>row.ticket.expiresAt||row.due!==message.due) throw Error('BG_INVALID');
          store.put({...row,due:row.due+600000,changed:Date.now()});
        }else{
          if(row.state!=='completed')throw Error('BG_INVALID');
          store.put({...row,acknowledged:true,changed:Date.now()});
        }
      });
      reply(null);
      await scheduleWake();
    } else if (message.action === 'schedule-remove') {
      const result = await transactJobs((store, rows) => {
        const matches = rows.filter(row => row.scheduleId === message.id && row.ticket &&
          ['scheduled','needs_attention','running','queued','held','unlock_required'].includes(row.state));
        // Removing a schedule revokes its ticket as well as future
        // occurrences; completed records stay available for inspection.
        for (const ticketId of new Set(matches.map(row=>row.ticket.ticketId))) {
          const marker={id:revokeId(ticketId),kind:'ticket-revoked',ticketId,revokedAt:Date.now()};
          store.put(marker);rows.push(marker);
        }
        const scheduleIds=matches.filter(row=>!row.occurrenceOf &&
          ['scheduled','needs_attention'].includes(row.state)).map(row=>row.id);
        cancelRevokedRows(store,rows);
        for (const id of scheduleIds) store.delete(id);
        return !!matches.length;
      });
      if (result) {
        await signalRevokedRuns();
        await audit('schedule-removed', null, {scheduleId: message.id});
      }
      reply(result);
      await scheduleWake();
    } else if (message.action === 'release') {
      await transactJobs((store, rows) => {
        for (const row of rows.filter(row => row.state === 'held' && row.owner === owner)) {
          delete row.owner;
          store.put({...row, state: tier !== 'A' && row.ticket?.secret ? 'unlock_required' : 'queued', changed: Date.now()});
        }
      });
      reply(null);
      await wake();
    } else if (message.action === 'read') {
      reply(await readResult(message));
    } else if (message.action === 'remove') {
      const row = await transactJobs((store, rows) => {
        const row = expire(store, rows).find(item => item.id === message.id);
        if (row && !['running', 'held'].includes(row.state)) store.delete(row.id);
        return row;
      });
      if (row?.state === 'running') throw Error('BG_RUNNING');
      reply(null);
    } else if (message.action === 'audit-list') {
      const rows = await transactCustodian((store, rows) => rows);
      const entries = rows.filter(row => row.id.startsWith('audit:'))
        .sort((a, b) => b.seq - a.seq)
        .slice(0, Math.min(message.limit ?? 100, 1000))
        .map(({id, ...entry}) => entry);
      reply(entries);
    } else if (message.action === 'audit-verify') {
      const rows = await transactCustodian((store, rows) => rows);
      const entries = rows.filter(row => row.id.startsWith('audit:')).sort((a, b) => a.seq - b.seq);
      let ok = true;
      for (let i = 0; i < entries.length; i++) {
        const {hash, ...unsigned} = entries[i];
        if (await sha256Hex(canonicalJson(unsigned)) !== hash) { ok = false; break; }
        if (i > 0 && entries[i].prev !== entries[i - 1].hash) { ok = false; break; }
      }
      reply({ok, entries: entries.length});
    } else if (message.action === 'wake') {
      reply(null);
      await wake();
    } else throw Error('BG_UNKNOWN_ACTION: ' + String(message?.action ?? '').slice(0, 64));
  }

  async function maintain(message, reply) {
    if (message.action === 'resume') { maintenance = false; await scheduleWake(); reply(true); return; }
    if (message.action === 'cloud-pause') {
      if (!maintenance || typeof message.data !== 'boolean') throw Error('BG_INVALID');
      await transactJobs((store, rows) => {
        const policy = rows.find(row => row.id === POLICY) ?? {id: POLICY, enabled: false};
        store.put({...policy, cloudPaused: message.data});
      });
      reply(true);
      return;
    }
    if (message.action === 'backup-export') {
      if (!maintenance) throw Error('BG_DISABLED');
      await migrate();
      const rows = await transactJobs((store, rows) => rows);
      const schedules = [];
      for (const row of liveScheduled(rows)) {
        // Export never carries a credential-bearing payload in plaintext:
        // provider schedules export ticket metadata only and must be
        // re-authorized after import. Reminders (no provider, tools=[])
        // export their message text.
        const base = {id: row.id, created: row.created, changed: row.changed, due: row.due,
          scheduleId: row.scheduleId, repeatMs: row.repeatMs};
        if (!row.ticket?.providerRef) {
          const key = await jobKey(row);
          const payload = JSON.parse(await openWith(key, row.ticket.ticketId + ':payload', row.payload));
          schedules.push({...base, reminderTask: payload.task});
        } else {
          schedules.push({...base, ticket: {...row.ticket, mac: undefined}});
        }
      }
      const storedPolicy = rows.find(row => row.id === POLICY);
      reply({policy: storedPolicy ? {id: POLICY, enabled: !!storedPolicy.enabled,
        notifications: !!storedPolicy.notifications, daytime: !!storedPolicy.daytime,
        ...reminderHours(storedPolicy),
        locale: storedPolicy.locale === 'zh-Hant' ? 'zh-Hant' : 'en'} : null,
        schedules, version: 2});
      return;
    }
    if (message.action === 'backup-import') {
      if (!maintenance) throw Error('BG_DISABLED');
      const data = message.data;
      if (!data || !Array.isArray(data.schedules) || data.schedules.length > 20) throw Error('BG_INVALID');
      const records = [];
      for (const s of data.schedules) {
        if (typeof s.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(s.id) ||
            typeof s.scheduleId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(s.scheduleId) ||
            !Number.isSafeInteger(s.due) ||
            (s.repeatMs != null && (!Number.isSafeInteger(s.repeatMs) || s.repeatMs < 60000 || s.repeatMs > 365 * DAY))) {
          throw Error('BG_INVALID');
        }
        if (typeof s.reminderTask === 'string') {
          const ticket = {
            v: 2, ticketId: crypto.randomUUID(), issuedBy: 'custodian', parentTicketId: null,
            providerRef: null, secret: false, tier,
            scope: {tools: [], writePaths: [], readPaths: [], origins: [], browserOrigins: [], browserActions: [], plugins: [], memory: 'none'},
            budget: validateBudget({}), expiresAt: Date.now() + 365 * DAY, revokeEpoch: 0,
          };
          const {key, wrappedKey} = await newJobKey();
          records.push({v: 2, id: s.id, created: Date.now(), changed: Date.now(), due: s.due,
            source: 'schedule', state: 'scheduled', attempts: 0, runs: 0, usage: {wallMs: 0, turns: 0},
            scheduleId: s.scheduleId, repeatMs: s.repeatMs ?? null, ticket, wrappedKey,
            payload: await sealPayload(key, ticket, {task: s.reminderTask, reminder: true}),
            lease: null, checkpointRef: null, resultRef: null, summary: null, error: null});
        } else {
          // Metadata-only provider schedule: visible placeholder that must
          // be re-authorized (new signed ticket) before it can run.
          records.push({v: 2, id: s.id, created: Date.now(), changed: Date.now(), due: s.due,
            source: 'schedule', state: 'needs_attention', attempts: 0, runs: 0, usage: {wallMs: 0, turns: 0},
            scheduleId: s.scheduleId, repeatMs: s.repeatMs ?? null,
            ticket: s.ticket ?? null, wrappedKey: null, payload: null,
            lease: null, checkpointRef: null, resultRef: null, summary: null,
            error: 'BG_REIMPORT_REQUIRES_REAUTHORIZE'});
        }
      }
      if (data.policy && (data.policy.id !== POLICY ||
          (data.policy.enabled !== undefined && typeof data.policy.enabled !== 'boolean')))
        throw Error('BG_INVALID');
      await transactJobs((store, rows) => {
        if (rows.length) throw Error('ui.backup.not_empty');
        if (data.policy) store.add({id: POLICY, enabled: !!data.policy.enabled,
          notifications: !!data.policy.notifications, daytime:!!data.policy.daytime, ...reminderHours(data.policy), locale: data.policy.locale === 'zh-Hant' ? 'zh-Hant' : 'en'});
        for (const row of records) store.add(row);
      });
      reply(true);
      return;
    }
    if (message.action === 'backup-rollback' || message.action === 'reset') {
      if (!maintenance) throw Error('BG_DISABLED');
      await transactJobs((store, rows) => { for (const row of rows) store.delete(row.id); });
      await transactBlobs((store, rows) => { for (const row of rows) store.delete(row.id); });
      reply(true);
      return;
    }
    if (message.action !== 'prepare') throw Error('ui.maintenance.check_failed');
    maintenance = true;
    if (running) await Promise.race([running, new Promise(resolve => setTimeout(resolve, 1000))]);
    if (running) { maintenance = false; throw Error('ui.maintenance.running'); }
    reply(true);
  }

  return {handle, maintain, wake};
}
