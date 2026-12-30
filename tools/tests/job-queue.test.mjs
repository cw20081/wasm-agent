// Exercises app/pwa/job-queue.js v2: signed tickets, custodian KEK-wrapped
// per-job keys, credential provision, legacy migration, result paging,
// yielded segments and attack re-tests with a minimal in-memory IDB shim.
// Run: node --test tools/tests/job-queue.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createJobQueue, canonicalJson, scopeSubset, pathAllowed,
} from '../../app/pwa/job-queue.js';

Object.defineProperty(globalThis, 'navigator', {value: {onLine: true}, configurable: true});

class FakeStore {
  constructor() { this.rows = new Map(); }
  getAll() {
    const req = {};
    queueMicrotask(() => { req.result = [...this.rows.values()]; req.onsuccess?.(); });
    return req;
  }
  add(row) { this.rows.set(row.id, {...row}); }
  put(row) { this.rows.set(row.id, {...row}); }
  delete(id) { this.rows.delete(id); }
}
class FakeTx {
  constructor(store) {
    this.store = store;
    setTimeout(() => { this.oncomplete?.(); }, 0);
  }
  objectStore() { return this.store; }
}
const dbs = new Map(); // name -> Map(storeName -> FakeStore)
globalThis.indexedDB = {
  open(name) {
    const req = {};
    queueMicrotask(() => {
      if (!dbs.has(name)) dbs.set(name, new Map());
      const stores = dbs.get(name);
      req.result = {
        objectStoreNames: {contains: store => stores.has(store)},
        createObjectStore: store => { if (!stores.has(store)) stores.set(store, new FakeStore()); },
        transaction: store => {
          if (!stores.has(store)) stores.set(store, new FakeStore());
          return new FakeTx(stores.get(store));
        },
        close: () => {},
      };
      req.onupgradeneeded?.();
      req.onsuccess?.();
    });
    return req;
  },
};
const jobRows = name => [...dbs.get(name).get('jobs').rows.values()];

const macRaw = crypto.getRandomValues(new Uint8Array(32));
const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
async function sign(ticket) {
  const key = await crypto.subtle.importKey('raw', macRaw,
    {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key,
    new TextEncoder().encode(canonicalJson(ticket)));
  return {...ticket, mac: b64(mac)};
}
const scope = (over = {}) => ({
  tools: ['read_file', 'write_file'], writePaths: ['notes'], readPaths: ['notes'],
  origins: ['https://api.example.com'], browserOrigins: [], browserActions: [],
  memory: 'readwrite', ...over,
});
const budget = (over = {}) => ({
  maxTurns: 64, maxWallMs: 1800000, maxRuns: 32, perRunDeadlineMs: 60000, ...over,
});
async function ticket(over = {}) {
  return sign({
    v: 2, ticketId: crypto.randomUUID(), issuedBy: 'app', parentTicketId: null,
    providerRef: {profileId: 'p1', credentialEpoch: 'epoch1'}, secret: true, tier: 'A',
    scope: scope(), budget: budget(), expiresAt: Date.now() + 86400000, revokeEpoch: 0,
    ...over,
  });
}
const bundle = (epoch = 'epoch1') => ({
  providerRef: {profileId: 'p1', credentialEpoch: epoch},
  provider: JSON.stringify([{kind: 'openai'}, 'sk-canary-secret']),
  secret: true, kind: 'OpenAi', extensionProxy: true,
});
function makeQueue(name, {tier = 'A', runtime, notifications = [], browserCall, pluginCall} = {}) {
  return createJobQueue({
    database: name, custodianDatabase: name + ':custodian', tier,
    owners: async () => new Set(),
    loadRuntime: async () => runtime ?? (async () => JSON.stringify({text: 'done'})),
    onNotify: async (job, state, policy, message) => { notifications.push({state, message}); },
    onDue: async () => {}, onEnqueue: async () => {}, browserCall, pluginCall,
  });
}
async function provision(queue, credentials = [bundle()]) {
  await queue.handle({action: 'policy', enabled: true, notifications: true}, 'owner', () => {});
  await queue.handle({action: 'provision', macKey: b64(macRaw), credentials}, 'owner', () => {});
}

test('offline provider jobs wait for connectivity and run once after reconnect', async () => {
  let calls=0;
  const queue=makeQueue('offline-provider',{runtime:async()=>{
    calls++;
    return JSON.stringify({text:'online'});
  }});
  await provision(queue);
  navigator.onLine=false;
  try {
    await queue.handle({action:'enqueue',ticket:await ticket(),payload:{task:'wait'}},'owner',()=>{});
    await queue.wake();
    assert.equal(calls,0);
  } finally {
    navigator.onLine=true;
  }
  await queue.wake();
  await queue.wake();
  assert.equal(calls,1);
});

test('invalid notification hours leave previous preferences intact',async()=>{
  const queue=makeQueue('hours-policy');
  const policy=async fields=>{
    let response;
    await queue.handle({action:'policy',...fields},'owner',row=>{response=row});
    return response;
  };
  const before=await policy({daytime:true,startHour:23,endHour:7});
  for(const startHour of [-1,24,1.5,'08',null,7]){
    await assert.rejects(policy({startHour}),/BG_INVALID/);
    assert.deepEqual(await policy({}),before);
  }
});

test('blocked runtime never reports success or silently repeats an action', async t => {
  for (const code of ['BG_NEEDS_ATTENTION','BG_NETWORK_AUTHORIZATION_REQUIRED','BG_ORIGIN_REVOKED']) {
    const name = 'blocked-' + code;
    let calls = 0;
    const queue = makeQueue(name, {runtime: async () => {
      calls++;
      throw Error(code);
    }});
    await provision(queue);
    let created;
    await queue.handle({action:'enqueue',ticket:await ticket(),payload:{task:'probe'}},
      'owner', row => { created = row; });
    const row = jobRows(name).find(r => r.id === created.id);
    t.diagnostic(JSON.stringify({code,state:row.state,error:row.error,hasPayload:!!row.payload}));
    assert.equal(calls, 1);
    assert.equal(row.state,'needs_attention');
    assert.equal(row.error,code);
    assert.equal(row.payload,null);
    const reboot=makeQueue(name);
    await reboot.wake();
    await reboot.handle({action:'list'},'owner',rows=>assert.equal(rows.find(r=>r.id===created.id).error,code));
    assert.ok(row.resultRef);
  }
});

test('fixed-instant reminders across zones, snooze, cancellation, missed wake and two owners', async t=>{
  let now=Date.parse('2026-12-17T09:00:00+08:00');
  t.mock.method(Date,'now',()=>now);
  const notifications=[],name='follow-day',queue=makeQueue(name,{notifications});
  await provision(queue,[]);
  const send=async message=>{let result;await queue.handle(message,'tab1',value=>{result=value});return result;};
  const startAt='2026-12-18T09:00:00+08:00';
  const create=async id=>send({action:'schedule-create',schedule:{id},due:Date.parse(startAt),
    ticket:await ticket({providerRef:null,secret:false,expiresAt:now+7*86400000,
      scope:scope({tools:[],writePaths:[],readPaths:[],origins:[],memory:'none'})}),
    payload:{task:'decaf-unique',sourceTurn:'turn',sourceSession:'session',startAt}});
  const a=await create('friday'), b=await create('cancel');
  await send({action:'remove',id:b.id});
  await send({action:'snooze',id:a.id,due:a.due});
  await assert.rejects(send({action:'snooze',id:a.id,due:a.due}),/BG_INVALID/);
  now=Date.parse('2026-12-17T17:00:00-08:00');
  await queue.wake();
  assert.equal(notifications.length,0);
  now+=3600000;
  await Promise.all([makeQueue(name,{notifications}).wake(),makeQueue(name,{notifications}).wake()]);
  assert.deepEqual(notifications.map(n=>n.message),['decaf-unique']);
  const rows=await send({action:'list'});
  assert.equal(rows.length,1);
  assert.equal(rows[0].due,a.due+600000);
  assert.equal(rows[0].delivery,'sent');
  assert.ok(!JSON.stringify(rows).includes('decaf-unique'));
  const result=await send({action:'read',id:rows[0].id});
  assert.equal(result.sourceTurn,'turn');
  assert.equal(result.startAt,startAt);
  assert.equal(result.processedAt,now);
  await send({action:'acknowledge',id:rows[0].id});
  assert.equal((await send({action:'list'}))[0].acknowledged,true);
});
test('tool blocks and uncertain external checkpoint cannot report success or replay',async()=>{
  for(const [result,error] of [[{text:'ok',blocked:'BG_NETWORK_AUTHORIZATION_REQUIRED'},'BG_NETWORK_AUTHORIZATION_REQUIRED'],[{yielded:true},'BG_RESULT_UNKNOWN'],[{error:'other'},'BG_LOCAL_FAILED']]){
    let count=0;
    const name='returned-'+error;
    const queue=makeQueue(name,{runtime:async()=>{count++;return result}});
    await provision(queue);
    await queue.handle({action:'enqueue',ticket:await ticket({scope:scope({browserActions:['click']})}),payload:{task:'check'}},'tab',()=>{});
    await queue.wake();
    assert.equal(count,1);
    const row=jobRows(name).find(row=>row.ticket);
    assert.equal(row.error,error);
    assert.equal(row.state,error==='BG_LOCAL_FAILED'?'failed':'needs_attention');
    assert.equal(row.payload,null);
  }
});

test('reminder ticket fires without provider; tampered MAC is rejected', async () => {
  const notifications = [];
  const queue = makeQueue('t-reminder', {notifications,
    runtime: async () => { throw new Error('runtime must not load for reminders'); }});
  await provision(queue, []);
  const reminder = await ticket({providerRef: null, secret: false,
    scope: scope({tools: [], writePaths: [], readPaths: [], origins: [], memory: 'none'})});
  let created;
  await queue.handle({action: 'schedule-create', schedule: {id: 'rem-1', repeatMs: null},
    due: Date.now() + 30, ticket: reminder, payload: {task: '喝水'}}, 'owner', row => { created = row; });
  assert.equal(created.state, 'scheduled');
  await new Promise(r => setTimeout(r, 80));
  await queue.wake();
  assert.deepEqual(notifications.map(n => n.message), ['喝水']);

  // Tamper scope after signing: MAC must fail.
  const forged = await ticket();
  forged.scope = scope({tools: ['read_file', 'write_file', 'browser_open']});
  await assert.rejects(
    queue.handle({action: 'enqueue', ticket: forged, payload: {task: 'x'}}, 'owner', () => {}),
    e => e.message === 'BG_TICKET_MAC');
  const forgedBudget = await ticket();
  forgedBudget.budget = budget({maxWallMs: 3600000});
  await assert.rejects(
    queue.handle({action: 'enqueue', ticket: forgedBudget, payload: {task: 'x'}}, 'owner', () => {}),
    e => e.message === 'BG_TICKET_MAC');
  const forgedExpiry = await ticket();
  forgedExpiry.expiresAt += 365 * 86400000;
  await assert.rejects(
    queue.handle({action: 'enqueue', ticket: forgedExpiry, payload: {task: 'x'}}, 'owner', () => {}),
    e => e.message === 'BG_TICKET_MAC');
});

test('job row alone cannot decrypt payload or credential (attack re-test)', async () => {
  const queue = makeQueue('t-attack');
  await provision(queue);
  await queue.handle({action: 'schedule-create', schedule: {id: 's1', repeatMs: 60000},
    due: Date.now() + 3600000, ticket: await ticket(),
    payload: {task: 'canary-task-text'}}, 'owner', () => {});
  const row = jobRows('t-attack').find(r => r.scheduleId === 's1');
  assert.equal(row.key, undefined);
  assert.equal(JSON.stringify(row).includes('canary-task-text'), false);
  assert.equal(JSON.stringify(row).includes('sk-canary-secret'), false);
  // Same-origin script with only the job row: wrapped key is useless
  // without the custodian KEK (separate database).
  await assert.rejects(crypto.subtle.decrypt(
    {name: 'AES-GCM', iv: Uint8Array.from(atob(row.payload.iv), c => c.charCodeAt(0))},
    await crypto.subtle.generateKey({name: 'AES-GCM', length: 256}, false, ['decrypt']),
    Uint8Array.from(atob(row.payload.cipher), c => c.charCodeAt(0))));
  // Credential in custodian DB is sealed, not plaintext.
  const custodian = [...dbs.get('t-attack:custodian').get('custodian').rows.values()];
  assert.equal(JSON.stringify(custodian.map(r => ({...r, key: undefined})))
    .includes('sk-canary-secret'), false);
  const kekRow = custodian.find(r => r.id === 'kek');
  assert.equal(kekRow.key.extractable, false);
  const verifyRow = custodian.find(r => r.id === 'ticket-verify-key');
  assert.equal(verifyRow.key.extractable, false);
  assert.deepEqual(verifyRow.key.usages, ['verify']);
});

test('provider epoch mismatch is explicit needs_attention, schedule kept', async (t) => {
  t.mock.timers.enable({apis:['Date'], now:Date.now()});
  const queue = makeQueue('t-epoch');
  await provision(queue, [bundle('epoch2')]); // provider changed after ticket issued
  await queue.handle({action: 'schedule-create', schedule: {id: 's-epoch', repeatMs: 60000},
    due: Date.now() + 30, ticket: await ticket(), payload: {task: 'recipe'}}, 'owner', () => {});
  t.mock.timers.tick(80);
  await queue.wake();
  let listed;
  await queue.handle({action: 'list'}, 'owner', rows => { listed = rows; });
  const occurrence = listed.find(r => r.scheduleId === 's-epoch' && r.state === 'needs_attention');
  assert.ok(occurrence, JSON.stringify(listed));
  assert.equal(occurrence.error, 'BG_PROVIDER_CHANGED');
  await queue.handle({action: 'schedule-list'}, 'owner', rows => { listed = rows; });
  assert.equal(listed.some(r => r.scheduleId === 's-epoch' && r.state === 'scheduled'), true);
});

test('tier B secret job waits unlock_required, provision releases it', async () => {
  let ran = 0;
  const queue = makeQueue('t-tierb', {tier: 'B',
    runtime: async source => { ran++; return JSON.stringify({text: 'ran:' + JSON.parse(source).task}); }});
  await provision(queue, []);
  let created;
  await queue.handle({action: 'enqueue', ticket: await ticket({tier: 'B'}),
    payload: {task: 'secret task'}}, 'owner', row => { created = row; });
  assert.equal(created.state, 'unlock_required');
  await queue.wake();
  assert.equal(ran, 0);
  await queue.handle({action: 'provision', credentials: [bundle()]}, 'owner', () => {});
  assert.equal(ran, 1);
  let result;
  await queue.handle({action: 'read', id: created.id}, 'owner', r => { result = r; });
  assert.equal(result.text, 'ran:secret task');
});

test('result over 16K is sealed whole and paged', async () => {
  const big = 'x'.repeat(50000);
  const queue = makeQueue('t-paging', {runtime: async () => JSON.stringify({text: big})});
  await provision(queue);
  let created;
  await queue.handle({action: 'enqueue', ticket: await ticket(), payload: {task: 'big'}},
    'owner', row => { created = row; });
  let page;
  await queue.handle({action: 'read', id: created.id, offset: 0, limit: 16384}, 'owner', r => { page = r; });
  assert.equal(page.text.length, 16384);
  assert.equal(page.total, 50000);
  assert.equal(page.nextOffset, 16384);
  await queue.handle({action: 'read', id: created.id, offset: page.nextOffset, limit: 100000},
    'owner', r => { page = r; });
  assert.equal(page.text.length, 50000 - 16384);
  assert.equal(page.nextOffset, null);
  const row = jobRows('t-paging').find(r => r.id === created.id);
  assert.ok(!row.summary || row.summary.length <= 2048);
});

test('yielded segment resumes with checkpoint and applied writes', async () => {
  const seen = [];
  const queue = makeQueue('t-yield', {runtime: async source => {
    const input = JSON.parse(source);
    seen.push(input);
    if (!input.checkpoint) {
      return JSON.stringify({yielded: true, turns: 1, checkpoint: {
        transcript: [{user: true, text: 'task'}], appliedWrites: ['ticket:abc'],
      }});
    }
    return JSON.stringify({text: 'finished after resume'});
  }});
  await provision(queue);
  let created;
  await queue.handle({action: 'enqueue', ticket: await ticket(), payload: {task: 'long'}},
    'owner', row => { created = row; });
  await new Promise(r => setTimeout(r, 1200));
  await queue.wake();
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1].appliedWrites, ['ticket:abc']);
  assert.ok(seen[1].checkpoint.transcript);
  let result;
  await queue.handle({action: 'read', id: created.id}, 'owner', r => { result = r; });
  assert.equal(result.text, 'finished after resume');
});

test('sub-ticket scope must be a subset of the parent', async () => {
  assert.equal(scopeSubset(scope({tools: ['read_file']}), scope()), true);
  assert.equal(scopeSubset(scope({tools: ['browser_open']}), scope()), false);
  assert.equal(scopeSubset(scope({writePaths: ['notes/sub']}), scope()), true);
  assert.equal(scopeSubset(scope({writePaths: ['other']}), scope()), false);
  assert.equal(scopeSubset(scope({origins: ['https://evil.example']}), scope()), false);
  assert.equal(pathAllowed('notes/../secret', ['notes']), false);
  assert.equal(pathAllowed('/etc/passwd', ['']), false);
  assert.equal(pathAllowed('notes/a.txt', ['notes']), true);

  // Through the host: widening is denied and audited.
  const queue = makeQueue('t-subticket', {runtime: async (source, host) => {
    await assert.rejects(host.createSubticket({
      task: 'child', due: Date.now() + 60000, expiresAt: Date.now() + 3600000,
      scope: scope({tools: ['read_file', 'browser_open']}), budget: budget(),
      providerRef: 'parent',
    }), e => e.message === 'BG_SUBTICKET_SCOPE');
    const child = await host.createSubticket({
      task: 'child reminder', due: Date.now() + 60000, expiresAt: Date.now() + 3600000,
      scope: scope({tools: [], writePaths: [], readPaths: [], origins: [], memory: 'none'}),
      providerRef: null,
      schedule: {id: 'child-rem', repeatMs: null},
    });
    return JSON.stringify({text: 'child:' + child.scheduleId});
  }});
  await provision(queue);
  await queue.handle({action: 'enqueue', ticket: await ticket(), payload: {task: 'parent'}},
    'owner', () => {});
  let listed;
  await queue.handle({action: 'schedule-list'}, 'owner', rows => { listed = rows; });
  assert.equal(listed.some(r => r.scheduleId === 'child-rem'), true);
  let audit;
  await queue.handle({action: 'audit-list'}, 'owner', rows => { audit = rows; });
  assert.ok(audit.some(e => e.type === 'subticket-denied'));
  assert.ok(audit.some(e => e.type === 'subticket-issued'));
  let verify;
  await queue.handle({action: 'audit-verify'}, 'owner', r => { verify = r; });
  assert.equal(verify.ok, true);
});

test('legacy snapshot rows are invalidated, reminders converted', async () => {
  const name = 't-legacy';
  const queue = makeQueue(name);
  await provision(queue, []);
  // Plant v1 rows directly.
  const store = dbs.get(name).get('jobs');
  const legacyKey = await crypto.subtle.generateKey(
    {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
  const sealLegacy = async (id, job) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(
      {name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(id + ':payload')},
      legacyKey, new TextEncoder().encode(JSON.stringify(job)));
    return {iv, cipher};
  };
  store.put({id: 'legacy-snap', created: Date.now(), changed: Date.now(), due: Date.now() + 60000,
    source: 'schedule', state: 'scheduled', attempts: 0, scheduleId: 'old-recipe',
    repeatMs: 60000, snapshot: true, key: legacyKey,
    payload: await sealLegacy('legacy-snap', {task: 'r', provider: '["cfg","sk-old"]'})});
  store.put({id: 'legacy-rem', created: Date.now(), changed: Date.now(), due: Date.now() + 60000,
    source: 'schedule', state: 'scheduled', attempts: 0, scheduleId: 'old-rem',
    repeatMs: null, snapshot: false, key: legacyKey,
    payload: await sealLegacy('legacy-rem', {task: 'stretch', notifyOnly: true})});
  // Fresh queue instance so migration runs.
  const queue2 = makeQueue(name);
  let listed;
  await queue2.handle({action: 'list'}, 'owner', rows => { listed = rows; });
  const snap = listed.find(r => r.scheduleId === 'old-recipe');
  assert.equal(snap.state, 'expired');
  assert.equal(snap.error, 'BG_LEGACY_SNAPSHOT_INVALIDATED');
  const snapRow = jobRows(name).find(r => r.id === 'legacy-snap');
  assert.equal(snapRow.payload, null);
  assert.equal(snapRow.wrappedKey, null);
  await queue2.handle({action: 'schedule-list'}, 'owner', rows => { listed = rows; });
  assert.equal(listed.some(r => r.scheduleId === 'old-rem' && r.state === 'scheduled'), true);
});

test('backup export carries no credential payload', async () => {
  const queue = makeQueue('t-backup');
  await provision(queue);
  await queue.handle({action: 'schedule-create', schedule: {id: 'bk1', repeatMs: 60000},
    due: Date.now() + 3600000, ticket: await ticket(),
    payload: {task: 'canary-task'}}, 'owner', () => {});
  await queue.maintain({action: 'prepare'}, () => {});
  let exported;
  await queue.maintain({action: 'backup-export'}, r => { exported = r; });
  const text = JSON.stringify(exported);
  assert.equal(text.includes('sk-canary-secret'), false);
  assert.equal(text.includes('canary-task'), false);
  assert.equal(exported.schedules[0].ticket.providerRef.profileId, 'p1');
  assert.equal(exported.schedules[0].ticket.mac, undefined);
});

test('policy read does not poison backup export/import', async () => {
  // Regression: opening the background settings reads the policy; that
  // read used to store a row without `enabled`, and the exported backup
  // then failed import with BG_INVALID.
  const queue = makeQueue('t-backup-policy');
  await queue.handle({action: 'policy'}, 'owner', () => {});
  assert.equal(jobRows('t-backup-policy').some(row => row.id === 'background-policy'), false);
  await queue.maintain({action: 'prepare'}, () => {});
  let exported;
  await queue.maintain({action: 'backup-export'}, r => { exported = r; });
  assert.equal(exported.policy, null);
  // Legacy archives already carrying the malformed policy still import.
  const legacy = {schedules: [], policy: {id: 'background-policy'}};
  const fresh = makeQueue('t-backup-policy-fresh');
  await fresh.maintain({action: 'prepare'}, () => {});
  await fresh.maintain({action: 'backup-import', data: legacy}, () => {});
  const row = jobRows('t-backup-policy-fresh').find(r => r.id === 'background-policy');
  assert.equal(row.enabled, false);
});

test('plugin scope: provisioned bundle callable only for granted id:tool', async () => {
  const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
  const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', wasm))]
    .map(b => b.toString(16).padStart(2, '0')).join('');
  const pluginBundle = {
    id: 'bgcalc', revision: 'rev1', sha256: sha,
    pkg: {runtime: {type: 'core'}, interface: {profile: 'wasm-core', export: 'add'},
      tools: [{name: 'add', description: 'add', inputSchema: {type: 'object'}}],
      integrity: {sha256: sha}, limits: {timeoutMs: 5000, memoryMiB: 0}},
    bytesB64: b64(wasm),
  };
  const calls = [];
  let seenTools = null;
  const queue = makeQueue('t-plugin', {
    pluginCall: async ({bundle, tool, args, op}) => {
      if (op === 'end') return null;
      calls.push({id: bundle.id, tool, args});
      return args.a + args.b;
    },
    runtime: async (source, host) => {
      seenTools = JSON.parse(source).pluginTools;
      const ok = await host.plugin({pluginId: 'bgcalc', tool: 'add', args: {a: 20, b: 22}});
      let denied = '';
      try { await host.plugin({pluginId: 'bgcalc', tool: 'sub', args: {}}); }
      catch (e) { denied = e.message; }
      let denied2 = '';
      try { await host.plugin({pluginId: 'other', tool: 'add', args: {}}); }
      catch (e) { denied2 = e.message; }
      return JSON.stringify({text: `plugin=${ok} denied=${denied} denied2=${denied2}`});
    },
  });
  await provision(queue);
  await queue.handle({action: 'provision', plugins: [pluginBundle]}, 'owner', () => {});
  // Tampered bundle bytes are refused at provision.
  await assert.rejects(
    queue.handle({action: 'provision',
      plugins: [{...pluginBundle, bytesB64: b64(new Uint8Array([1, 2, 3]))}]}, 'owner', () => {}),
    e => e.message === 'BG_INVALID');
  let created;
  await queue.handle({action: 'enqueue',
    ticket: await ticket({scope: scope({tools: ['wasm_ui_bgcalc__add'], plugins: ['bgcalc:add']})}),
    payload: {task: 'call plugin'}}, 'owner', row => { created = row; });
  let result;
  await queue.handle({action: 'read', id: created.id}, 'owner', r => { result = r; });
  assert.equal(result.text, 'plugin=42 denied=BG_NEEDS_ATTENTION denied2=BG_NEEDS_ATTENTION');
  assert.deepEqual(calls, [{id: 'bgcalc', tool: 'add', args: {a: 20, b: 22}}]);
  assert.deepEqual(seenTools.map(t => t.name), ['wasm_ui_bgcalc__add']);
  await queue.handle({action:'enqueue',ticket:await ticket({scope:scope({plugins:['bgcalc:add']}),
    pluginRevisions:['old-revision']}),payload:{task:'stale revision'}},'owner',row=>{created=row;});
  const stale=jobRows('t-plugin').find(row=>row.id===created.id);
  assert.equal(stale.state,'needs_attention');
  assert.equal(calls.length,1);
  // Child scope cannot widen plugin grants.
  assert.equal(scopeSubset(scope({plugins: ['bgcalc:add', 'x:y']}),
    scope({plugins: ['bgcalc:add']})), false);
  assert.equal(scopeSubset(scope({plugins: ['bgcalc:add']}),
    scope({plugins: ['bgcalc:add']})), true);
});

test('view plugin bundle: provision, scoped call, state handoff', async () => {
  const pkgJson = JSON.stringify({tools: [{name: 'js_echo', description: 'echo',
    inputSchema: {type: 'object'}}], bridge: 'javascript',
    workspace: {entry: 'index.html', files: [], hasStorage: true}});
  const sha = [...new Uint8Array(await crypto.subtle.digest(
    'SHA-256', new TextEncoder().encode(pkgJson)))]
    .map(b => b.toString(16).padStart(2, '0')).join('');
  const bundle = {kind: 'view', id: 'bgview', revision: 'rev1', sha256: sha, pkgJson};
  const calls = [];
  let seenTools = null;
  const queue = makeQueue('t-view-plugin', {
    pluginCall: async ({bundle: b, tool, args, op}) => {
      if (op === 'end') { calls.push({op}); return null; }
      calls.push({id: b.id, kind: b.kind, tool, args});
      const count = calls.filter(call=>!call.op).length;
      if (count > 2) assert.deepEqual(JSON.parse(b.pkgJson).workspace.storageState, {count: '2'});
      if (count === 1) await new Promise(resolve => setTimeout(resolve, 40));
      assert.equal(calls.filter(call=>!call.op).length, count);
      return {result: {echo: args.text, count}, pluginState: {count: String(count)}};
    },
    runtime: async (source, host) => {
      seenTools = JSON.parse(source).pluginTools;
      const [ok, second] = await Promise.all(['hi', 'bye'].map(text =>
        host.plugin({pluginId: 'bgview', tool: 'js_echo', args: {text}})));
      assert.deepEqual(second, {echo: 'bye', count: ok.count + 1});
      let denied = '';
      try { await host.plugin({pluginId: 'bgview', tool: 'js_other', args: {}}); }
      catch (e) { denied = e.message; }
      return JSON.stringify({text: `echo=${ok.echo}:${ok.count} denied=${denied}`});
    },
  });
  await provision(queue);
  // Tampered pkgJson is refused at provision (hash mismatch).
  await assert.rejects(
    queue.handle({action: 'provision',
      plugins: [{...bundle, pkgJson: pkgJson.replace('js_echo', 'js_evil')}]}, 'owner', () => {}),
    e => e.message === 'BG_INVALID');
  let reply;
  await queue.handle({action: 'provision', plugins: [bundle]}, 'owner', r => { reply = r; });
  assert.deepEqual(reply.pluginStates, {});
  let created;
  await queue.handle({action: 'enqueue',
    ticket: await ticket({scope: scope({tools: ['wasm_ui_bgview__js_echo'],
      plugins: ['bgview:js_echo']})}),
    payload: {task: 'call view plugin'}}, 'owner', row => { created = row; });
  let result;
  await queue.handle({action: 'read', id: created.id}, 'owner', r => { result = r; });
  assert.equal(result.text, 'echo=hi:1 denied=BG_NEEDS_ATTENTION');
  assert.deepEqual(result.pluginStates, {bgview: {count: '2'}});
  assert.deepEqual(seenTools.map(t => t.name), ['wasm_ui_bgview__js_echo']);
  assert.deepEqual(calls, [
    {id: 'bgview', kind: 'view', tool: 'js_echo', args: {text: 'hi'}},
    {id: 'bgview', kind: 'view', tool: 'js_echo', args: {text: 'bye'}}, {op: 'end'}]);
  assert.equal(result.pluginStateGuards.bgview.revision, 'rev1');
  // Separate VMs must mount the last sealed state even without a foreground tab.
  await queue.handle({action: 'enqueue',
    ticket: await ticket({scope: scope({tools: ['wasm_ui_bgview__js_echo'],
      plugins: ['bgview:js_echo']})}),
    payload: {task: 'continue view plugin'}}, 'owner', row => { created = row; });
  await queue.handle({action: 'read', id: created.id}, 'owner', r => { result = r; });
  assert.equal(result.text, 'echo=hi:3 denied=BG_NEEDS_ATTENTION');
  assert.deepEqual(result.pluginStates, {bgview: {count: '4'}});
  // Next provision hands the sealed state back exactly once.
  await queue.handle({action: 'provision', plugins: [bundle]}, 'owner', r => { reply = r; });
  assert.deepEqual(reply.pluginStates, {bgview: {count: '4'}});
  await queue.handle({action: 'provision', plugins: [bundle]}, 'owner', r => { reply = r; });
  assert.deepEqual(reply.pluginStates, {});
});

test('browser host: empty browserActions denies every action', async () => {
  const seen = [];
  const queue = makeQueue('t-browser-scope', {
    browserCall: async request => { seen.push(request); return {ok: true}; },
    runtime: async (source, host) => {
      const out = [];
      for (const request of [
        {op: 'open', url: 'http://127.0.0.1:19912/page.html'},
        {op: 'open', url: 'http://127.0.0.1:19913/evil.html'},
        {op: 'action', action: {type: 'scroll', x: 0, y: 10}},
        {op: 'action', action: {type: 'submit', node: '1'}},
      ]) {
        try { await host.browser(request); out.push('ok'); }
        catch (e) { out.push(e.message); }
      }
      return JSON.stringify({text: out.join(' ')});
    },
  });
  await provision(queue);
  await queue.handle({action: 'origin-grants',
    browser: ['http://127.0.0.1:19912'], network: []}, 'owner', () => {});
  let created;
  await queue.handle({action: 'enqueue',
    ticket: await ticket({scope: scope({
      tools: ['browser_open', 'browser_action'],
      browserOrigins: ['http://127.0.0.1:19912'], browserActions: ['scroll']})}),
    payload: {task: 'browse'}}, 'owner', row => { created = row; });
  let result;
  await queue.handle({action: 'read', id: created.id}, 'owner', r => { result = r; });
  assert.equal(result.text,
    'ok BG_NETWORK_AUTHORIZATION_REQUIRED: http://127.0.0.1:19913 (background browser ticket) ok BG_NEEDS_ATTENTION');
  // Two allowed calls plus the run-end cleanup that closes the popup.
  assert.equal(seen.length, 3);
  assert.equal(seen[2].op, 'end');
});

test('schedule validation errors name the cause; near-due schedule is not "past"', async (t) => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const queue = makeQueue('t-schedule-errors');
  await provision(queue);
  const reminder = () => ticket({providerRef: null, secret: false,
    scope: scope({tools: [], writePaths: [], readPaths: [], origins: [], memory: 'none'})});
  const create = async (over) => queue.handle({action: 'schedule-create',
    schedule: {id: 'err-1', repeatMs: null}, due: Date.now() + 3600000,
    ticket: await reminder(), payload: {task: '喝水'}, ...over}, 'owner', () => {});
  await assert.rejects(create({due: Date.now() - 1000}), /BG_SCHEDULE_PAST/);
  await assert.rejects(create({due: Date.now() + 400 * 86400000}), /BG_SCHEDULE_TOO_FAR/);
  await assert.rejects(create({due: 1.5}), /BG_SCHEDULE_INVALID_START_AT/);
  await assert.rejects(create({schedule: {id: 'bad id!', repeatMs: null}}),
    /BG_SCHEDULE_INVALID_ID/);
  await assert.rejects(create({schedule: {id: 'err-2', repeatMs: 1000}}),
    /BG_SCHEDULE_INVALID_REPEAT/);
  await assert.rejects(create({payload: {task: '  '}}), /BG_INVALID_TASK/);
  await assert.rejects(queue.handle({action: 'bogus'}, 'owner', () => {}),
    /BG_UNKNOWN_ACTION/);
  // Make verification cross the deadline deterministically. The one-shot
  // reminder may fire in wake(), so use a separate future row for list/remove.
  const verify = crypto.subtle.verify.bind(crypto.subtle);
  t.mock.method(crypto.subtle, 'verify', async (...args) => {
    const valid = await verify(...args);
    t.mock.timers.tick(50);
    return valid;
  }, {times: 1});
  const due = Date.now() + 30;
  await create({due, schedule: {id: 'during-verify', repeatMs: null}});
  assert.ok(Date.now() > due);

  let created;
  await queue.handle({action: 'schedule-create', schedule: {id: 'near-due', repeatMs: null},
    due: Date.now() + 60000, ticket: await reminder(), payload: {task: '喝水'}},
    'owner', row => { created = row; });
  assert.equal(created.state, 'scheduled');
  // list / duplicate / remove lifecycle.
  let listed;
  await queue.handle({action: 'schedule-list'}, 'owner', rows => { listed = rows; });
  assert.ok(listed.some(row => row.scheduleId === 'near-due'));
  await assert.rejects(create({schedule: {id: 'near-due', repeatMs: null}}),
    /BG_SCHEDULE_EXISTS/);
  let removed;
  await queue.handle({action: 'schedule-remove', id: 'near-due'}, 'owner',
    value => { removed = value; });
  assert.equal(removed, true);
  await queue.handle({action: 'schedule-remove', id: 'near-due'}, 'owner',
    value => { removed = value; });
  assert.equal(removed, false);
});

test('revoking a domain recalls issued tickets; re-grant restores the schedule', async () => {
  const seen = [];
  const queue = makeQueue('t-revoke-intersection', {
    browserCall: async request => { seen.push(request); return {ok: true}; },
    runtime: async (source, host) => {
      const out = [];
      for (const request of [
        {op: 'open', request: {url: 'https://known.example/page'}},
        {op: 'open', request: {url: 'https://other.example/page'}},
        {op: 'snapshot', request: {}},
      ]) {
        try { await host.browser(request); out.push('ok'); }
        catch (e) { out.push(e.message.split(':')[0]); }
      }
      try { await host.authorizeNetwork('https://known.example/data'); out.push('net-ok'); }
      catch (e) { out.push(e.message.split(':')[0]); }
      return JSON.stringify({text: out.join(' ')});
    },
  });
  await provision(queue);
  const runOnce = async () => {
    let created;
    await queue.handle({action: 'enqueue',
      ticket: await ticket({scope: scope({
        tools: ['browser_open', 'browser_snapshot'],
        origins: ['https://known.example'],
        browserOrigins: ['https://known.example', 'https://other.example'],
        browserActions: []})}),
      payload: {task: 'browse known'}}, 'owner', row => { created = row; });
    let result;
    await queue.handle({action: 'read', id: created.id}, 'owner', r => { result = r; });
    return result.text;
  };
  const sync = grants => queue.handle(
    {action: 'origin-grants', ...grants}, 'owner', () => {});
  // Both domains granted: browser + network access flow, and the
  // custodian receives the full intersection as allowedOrigins.
  await sync({browser: ['https://known.example', 'https://other.example'],
    network: ['https://known.example']});
  assert.equal(await runOnce(), 'ok ok ok net-ok');
  assert.deepEqual(seen[0].allowedOrigins,
    ['https://known.example', 'https://other.example']);
  assert.deepEqual(seen[0].revokedOrigins, []);
  // Revoke known.example (both lists): the already-issued ticket shape
  // is blocked with an explicit revocation error, other.example still
  // works, snapshot passes only the surviving intersection down.
  seen.length = 0;
  await sync({browser: ['https://other.example'], network: []});
  assert.equal(await runOnce(),
    'BG_ORIGIN_REVOKED ok ok BG_ORIGIN_REVOKED');
  assert.deepEqual(seen[0].allowedOrigins, ['https://other.example']);
  assert.deepEqual(seen[0].revokedOrigins, ['https://known.example']);
  // Per-list revocation mirrors the foreground: browser revoked but
  // network kept -> fetch flows, browser stays blocked.
  await sync({browser: ['https://other.example'],
    network: ['https://known.example']});
  assert.equal(await runOnce(), 'BG_ORIGIN_REVOKED ok ok net-ok');
  // Re-authorize: the same ticket scope works again, no rebuild needed.
  await sync({browser: ['https://known.example', 'https://other.example'],
    network: ['https://known.example']});
  assert.equal(await runOnce(), 'ok ok ok net-ok');
  let audit;
  await queue.handle({action: 'audit-list', limit: 100}, 'owner', rows => { audit = rows; });
  assert.ok(audit.some(e => e.type === 'browser-origin-revoked'));
  assert.ok(audit.some(e => e.type === 'origin-revoked'));
  assert.ok(audit.some(e => e.type === 'origin-grants-updated'));
});

test('unsynced or tampered grant copy fails closed; provider and reminder unaffected', async (t) => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const providerBundle = {
    providerRef: {profileId: 'p1', credentialEpoch: 'epoch1'},
    provider: JSON.stringify([{kind: 'openai', base_url: 'https://provider.example/v1'},
      'sk-canary-secret']),
    secret: true, kind: 'OpenAi', extensionProxy: true,
  };
  const queue = makeQueue('t-grants-unsynced', {
    browserCall: async () => ({ok: true}),
    runtime: async (source, host) => {
      const out = [];
      // Provider origin is credential-bound: no grant sync needed.
      try { await host.authorizeNetwork('https://provider.example/v1/chat'); out.push('provider-ok'); }
      catch (e) { out.push(e.message.split(':')[0]); }
      try { await host.authorizeNetwork('https://api.example.com/data'); out.push('net-ok'); }
      catch (e) { out.push(e.message.split(':')[0]); }
      try { await host.browser({op: 'open', request: {url: 'https://known.example/'}}); out.push('browser-ok'); }
      catch (e) { out.push(e.message.split(':')[0]); }
      return JSON.stringify({text: out.join(' ')});
    },
  });
  await provision(queue, [providerBundle]);
  const runOnce = async () => {
    let created;
    await queue.handle({action: 'enqueue',
      ticket: await ticket({scope: scope({
        tools: ['browser_open'],
        origins: ['https://provider.example', 'https://api.example.com'],
        browserOrigins: ['https://known.example'], browserActions: []})}),
      payload: {task: 'mixed'}}, 'owner', row => { created = row; });
    let result;
    await queue.handle({action: 'read', id: created.id}, 'owner', r => { result = r; });
    return result.text;
  };
  // Never synced (ticket issued before this mechanism): grant-dependent
  // access fails closed with an explicit unsynced error, provider runs.
  assert.equal(await runOnce(),
    'provider-ok BG_ORIGIN_GRANTS_UNSYNCED BG_ORIGIN_GRANTS_UNSYNCED');
  // Reminder with no browser/network scope still fires unsynced.
  const notifications = [];
  const reminderQueue = makeQueue('t-grants-reminder', {notifications,
    runtime: async () => { throw new Error('runtime must not load for reminders'); }});
  await provision(reminderQueue, []);
  await reminderQueue.handle({action: 'schedule-create',
    schedule: {id: 'rem-unsynced', repeatMs: null}, due: Date.now() + 30,
    ticket: await ticket({providerRef: null, secret: false,
      scope: scope({tools: [], writePaths: [], readPaths: [], origins: [], memory: 'none'})}),
    payload: {task: '喝水'}}, 'owner', () => {});
  t.mock.timers.tick(80);
  await reminderQueue.wake();
  assert.deepEqual(notifications.map(n => n.message), ['喝水']);
  // Synced, then the sealed copy is tampered with in storage: access
  // fails closed (integrity), and the next app sync repairs it.
  await queue.handle({action: 'origin-grants',
    browser: ['https://known.example'], network: ['https://api.example.com']},
    'owner', () => {});
  assert.equal(await runOnce(), 'provider-ok net-ok browser-ok');
  const custodian = dbs.get('t-grants-unsynced:custodian').get('custodian');
  const row = custodian.rows.get('origin-grants');
  assert.ok(row.sealed && !JSON.stringify(row).includes('known.example'),
    'grant copy is sealed, not plaintext');
  custodian.rows.set('origin-grants', {...row,
    sealed: {iv: row.sealed.iv, cipher: b64(new Uint8Array(48).fill(7))}});
  assert.equal(await runOnce(),
    'provider-ok BG_ORIGIN_GRANTS_INVALID BG_ORIGIN_GRANTS_INVALID');
  await queue.handle({action: 'origin-grants',
    browser: ['https://known.example'], network: ['https://api.example.com']},
    'owner', () => {});
  assert.equal(await runOnce(), 'provider-ok net-ok browser-ok');
  // Malformed grant syncs are rejected, never stored.
  await assert.rejects(queue.handle({action: 'origin-grants',
    browser: ['https://known.example/path'], network: []}, 'owner', () => {}),
    e => e.message === 'BG_INVALID');
  await assert.rejects(queue.handle({action: 'origin-grants',
    browser: ['javascript:alert(1)'], network: []}, 'owner', () => {}),
    e => e.message === 'BG_INVALID');
});

test('child ticket inherits revocation intersection', async (t) => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const results = [];
  const queue = makeQueue('t-child-revoke', {
    browserCall: async () => ({ok: true}),
    runtime: async (source, host) => {
      const input = JSON.parse(source);
      if (input.task === 'parent') {
        await host.createSubticket({
          task: 'child', due: Date.now() + 40, expiresAt: Date.now() + 3600000,
          scope: scope({tools: ['browser_open'],
            origins: [], browserOrigins: ['https://known.example'],
            browserActions: []}),
          providerRef: 'parent',
          schedule: {id: 'child-browser', repeatMs: null},
        });
        return JSON.stringify({text: 'parent-done'});
      }
      try {
        await host.browser({op: 'open', request: {url: 'https://known.example/'}});
        results.push('child-ok');
      } catch (e) { results.push(e.message.split(':')[0]); }
      return JSON.stringify({text: 'child-done'});
    },
  });
  await provision(queue);
  await queue.handle({action: 'origin-grants',
    browser: ['https://known.example'], network: []}, 'owner', () => {});
  await queue.handle({action: 'enqueue',
    ticket: await ticket({scope: scope({tools: ['browser_open', 'manage_schedule'],
      origins: [], browserOrigins: ['https://known.example'], browserActions: []})}),
    payload: {task: 'parent'}}, 'owner', () => {});
  // Revoke after the child ticket was issued, before it runs.
  await queue.handle({action: 'origin-grants', browser: [], network: []},
    'owner', () => {});
  t.mock.timers.tick(90);
  await queue.wake();
  assert.deepEqual(results, ['BG_ORIGIN_REVOKED']);
});

test('grant sync CAS: stale version cannot resurrect a revocation; missing field is BG_INVALID', async () => {
  const queue = makeQueue('t-grants-cas', {runtime: async () => '{"text":"ok"}'});
  await provision(queue);
  const sync = grants => queue.handle(
    {action: 'origin-grants', ...grants}, 'owner', () => {});
  await sync({browser: ['https://a.example'], network: [], version: 5});
  // Revocation at a newer version.
  await sync({browser: [], network: [], version: 6});
  // A stale tab re-sends the pre-revocation snapshot: rejected, and
  // the error names the sealed version so the app can bump past it.
  await assert.rejects(
    sync({browser: ['https://a.example'], network: [], version: 5}),
    e => e.message === 'BG_ORIGIN_GRANTS_STALE:6');
  // Same version, different content (cross-tab race loser): rejected.
  await assert.rejects(
    sync({browser: ['https://a.example'], network: [], version: 6}),
    e => e.message === 'BG_ORIGIN_GRANTS_STALE:6');
  // No version at all once a versioned copy is sealed: rejected.
  await assert.rejects(sync({browser: ['https://a.example'], network: []}),
    e => e.message === 'BG_ORIGIN_GRANTS_STALE:6');
  // Missing list field: BG_INVALID, never a guessed empty list.
  await assert.rejects(sync({browser: [], version: 7}),
    e => e.message === 'BG_INVALID');
  await assert.rejects(sync({network: [], version: 7}),
    e => e.message === 'BG_INVALID');
  // A genuinely newer sync still lands.
  await sync({browser: ['https://b.example'], network: [], version: 7});
});

test('cloud standby survives worker restart and policy updates until the next acquisition', async()=>{
  const name = 'cloud-standby';
  const queue = makeQueue(name);
  const pause = async (worker,data) => {
    for(const action of ['prepare','cloud-pause','resume'])
      await worker.maintain({action,data},()=>{});
  };
  await provision(queue);
  navigator.onLine=false;
  try {
    await queue.handle({action:'enqueue',ticket:await ticket(),payload:{task:'wait'}},'owner',()=>{});
    await pause(queue,true);
  } finally {
    navigator.onLine=true;
  }
  let calls=0;
  const restarted=makeQueue(name,{runtime:async()=>{
    calls++;
    return JSON.stringify({text:'done'});
  }});
  await restarted.handle({action:'policy',enabled:true},'owner',()=>{});
  await restarted.wake();
  assert.equal(calls,0);
  await pause(restarted,false);
  await restarted.wake();
  assert.equal(calls,1);
});

test('issue #37 H1: running ticket revoke stops new capabilities and survives reboot', async t => {
  const name = 'issue37-h1';
  let begin, proceed;
  const started = new Promise(resolve => { begin = resolve; });
  const gate = new Promise(resolve => { proceed = resolve; });
  let calls = 0, observed = {};
  const parent = await ticket({scope: scope({tools: ['manage_schedule','browser_open'], origins:['https://api.example.com'],
    browserOrigins:['https://known.example'], plugins:[]})});
  const queue = makeQueue(name, {
    browserCall: async request => { if(request.op!=='end') calls++; return {ok:true}; },
    runtime: async (_source, host) => {
      begin();
      await gate;
      const probe = async fn => { try { await fn(); return 'ALLOWED'; } catch(e) { return e.message; } };
      observed = {
        network: await probe(() => host.authorizeNetwork('https://api.example.com')),
        browser: await probe(() => host.browser({op:'open',request:{url:'https://known.example/'}})),
        child: await probe(() => host.createSubticket({task:'child', due:Date.now()+60000,
          expiresAt:Date.now()+3600000, scope:scope({tools:[],origins:[],browserOrigins:[],browserActions:[],memory:'none'}),
          budget:budget({maxTurns:1,maxRuns:1,maxWallMs:1000,perRunDeadlineMs:1000}), providerRef:'parent'})),
      };
      return JSON.stringify({text:'must not complete'});
    }
  });
  await provision(queue);
  await queue.handle({action:'origin-grants',network:['https://api.example.com'],browser:['https://known.example']},'owner',()=>{});
  const running = queue.handle({action:'enqueue',ticket:parent,payload:{task:'parent'}},'owner',()=>{});
  await started;
  let removed;
  try { await queue.handle({action:'revoke',ticketId:parent.ticketId},'owner',count=>{removed=count;}); }
  finally { proceed(); }
  await running;
  const row = jobRows(name).find(row=>row.ticket?.ticketId===parent.ticketId);
  t.diagnostic(JSON.stringify({removed, observed, browserCalls:calls,state:row.state}));
  assert.equal(removed,1);
  assert.equal(row.state,'cancelled');
  assert.equal(row.error,'BG_TICKET_REVOKED');
  assert.equal(calls,0);
  assert.deepEqual(observed,{network:'BG_TICKET_REVOKED',browser:'BG_TICKET_REVOKED',child:'BG_TICKET_REVOKED'});
  const reboot = makeQueue(name);
  await assert.rejects(reboot.handle({action:'enqueue',ticket:parent,payload:{task:'retry'}},'owner',()=>{}),/BG_TICKET_REVOKED/);
});

test('issue #37 M1: parallel sub-ticket issuance consumes a persistent budget', async t => {
  const name='issue37-m1';
  let outcome=[];
  const childBudget=budget({maxTurns:6,maxWallMs:10000,maxRuns:2,perRunDeadlineMs:1000});
  const queue=makeQueue(name,{runtime:async (_source,host)=>{
    const args={task:'child',due:Date.now()+60000,expiresAt:Date.now()+3600000,
      scope:scope({tools:[],origins:[],memory:'none'}),budget:childBudget,providerRef:'parent'};
    outcome=await Promise.allSettled(Array.from({length:5},()=>host.createSubticket(args)));
    return JSON.stringify({text:'done'});
  }});
  await provision(queue);
  await queue.handle({action:'enqueue',ticket:await ticket({budget:budget({maxTurns:10,maxWallMs:200000,maxRuns:4})}),
    payload:{task:'parent'}},'owner',()=>{});
  const issued=outcome.filter(result=>result.status==='fulfilled').length;
  t.diagnostic(JSON.stringify({issued, aggregateTurns:issued*childBudget.maxTurns, aggregateRuns:issued*childBudget.maxRuns}));
  assert.equal(issued,1);
  assert.ok(outcome.filter(r=>r.status==='rejected').every(r=>/BG_SUBTICKET_SCOPE|BG_BUDGET_EXHAUSTED/.test(r.reason?.message)));
});

test('H1: epoch increase recalls an active lease, wakes cancellation promise and blocks old tickets', async t=>{
  const name='issue37-epoch', old=await ticket();
  let begin, unblock;
  const started=new Promise(resolve=>{begin=resolve});
  const queue=makeQueue(name,{runtime:async(_source,host)=>{
    begin();
    await host.waitRevoked();
    unblock=true;
    await assert.rejects(host.authorizeNetwork('https://api.example.com'),/BG_TICKET_REVOKED/);
    await assert.rejects(host.plugin({pluginId:'example',tool:'run'}),/BG_TICKET_REVOKED/);
    return JSON.stringify({text:'must not complete'});
  }});
  await provision(queue);
  const run=queue.handle({action:'enqueue',ticket:old,payload:{task:'parent'}},'owner',()=>{});
  await started;
  // A second queue instance represents a new extension/PWA worker context.
  const second=makeQueue(name);
  await second.handle({action:'provision',revokeEpoch:1,macKey:b64(macRaw),credentials:[bundle()]},'owner',()=>{});
  await run;
  assert.equal(unblock,true);
  const row=jobRows(name).find(row=>row.ticket?.ticketId===old.ticketId);
  assert.equal(row.state,'cancelled');
  assert.equal(row.error,'BG_TICKET_REVOKED');
  await assert.rejects(second.handle({action:'enqueue',ticket:old,payload:{task:'retry'}},'owner',()=>{}),/BG_TICKET_REVOKED/);
  // A stale epoch sync cannot lower the monotonic floor.
  await second.handle({action:'provision',revokeEpoch:0,macKey:b64(macRaw),credentials:[bundle()]},'owner',()=>{});
  await assert.rejects(second.handle({action:'enqueue',ticket:old,payload:{task:'stale retry'}},'owner',()=>{}),/BG_TICKET_REVOKED/);
  await second.handle({action:'enqueue',ticket:await ticket({revokeEpoch:1}),payload:{task:'new'}},'owner',()=>{});
  t.diagnostic(JSON.stringify({activeCancelled:unblock,oldEpochDenied:true,newEpochAllowed:true}));
});

test('M1: parent segment and child lifetime reservations survive restart and bound recurrence and descendants', async t=>{
  const name='issue37-recurring-budget';
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const now=Date.now(), parent=await ticket({budget:budget({maxTurns:6,maxRuns:4,maxWallMs:120000,perRunDeadlineMs:1000})});
  const counts={parent:0,child:0,grandchild:0};
  let childTicketId;
  const runtime=async(source,host)=>{
    const job=JSON.parse(source);
    counts[job.task]++;
    const args={scope:scope({tools:[],origins:[],memory:'none'}),providerRef:'parent',expiresAt:now+3600000};
    if(job.task==='parent'){
      // The parent segment already reserves one run and turn and 1s wall;
      // it cannot issue a child spending its whole 4-run budget.
      await assert.rejects(host.createSubticket({...args,task:'oversize',due:Date.now()+1000,
        budget:budget({maxTurns:4,maxRuns:4,maxWallMs:10000,perRunDeadlineMs:1000})}),/BG_SUBTICKET_SCOPE/);
      const child=await host.createSubticket({...args,task:'child',due:now+1000,
        budget:budget({maxTurns:4,maxRuns:3,maxWallMs:10000,perRunDeadlineMs:1000}),
        schedule:{id:'child-recur',repeatMs:60000}});
      childTicketId=child.ticketId;
      // No residual run available for a sibling.
      await assert.rejects(host.createSubticket({...args,task:'another',due:now+2000,
        budget:budget({maxTurns:1,maxRuns:1,maxWallMs:1000,perRunDeadlineMs:1000})}),/BG_SUBTICKET_SCOPE/);
      // Non-external yielded segment must not consume the child's reservation.
      return JSON.stringify({yielded:true,turns:1,checkpoint:{transcript:[]}});
    }
    if(job.task==='child' && counts.child===1){
      await host.createSubticket({...args,task:'grandchild',due:Date.now()+1000,
        budget:budget({maxTurns:1,maxRuns:1,maxWallMs:1000,perRunDeadlineMs:1000}),
        schedule:{id:'grandchild',repeatMs:null}});
    }
    return JSON.stringify({text:'done',turns:1});
  };
  const queue=makeQueue(name,{runtime});
  await provision(queue);
  await queue.handle({action:'enqueue',ticket:parent,payload:{task:'parent'}},'owner',()=>{});
  const parentRow=jobRows(name).find(row=>row.ticket?.ticketId===parent.ticketId);
  assert.equal(parentRow.state,'needs_attention');
  assert.equal(parentRow.error,'BG_BUDGET_EXHAUSTED');
  // Restart loses the in-memory executor, not the IDB reservations.
  const reboot=makeQueue(name,{runtime});
  t.mock.timers.tick(1001);await reboot.wake(); // child #1
  t.mock.timers.tick(1001);await reboot.wake(); // grandchild
  t.mock.timers.tick(60000);await reboot.wake(); // child #2 + lifetime cap reached
  t.mock.timers.tick(60000);await reboot.wake(); // no child #3
  assert.deepEqual(counts,{parent:1,child:2,grandchild:1});
  const childLedger=jobRows(name).find(row=>row.id==='ticket-budget:'+childTicketId);
  assert.equal(childLedger.allocated.maxRuns,1);assert.equal(childLedger.spent.maxRuns,2);
  t.diagnostic(JSON.stringify({counts,childSpent:childLedger.spent,childAllocated:childLedger.allocated}));
});

test('H1: ancestor tombstones cancel descendant schedules even after parent row removal',async t=>{
  const name='issue37-ancestor';
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const now=Date.now(), root=await ticket();
  let runs=0;
  const runtime=async(source,host)=>{
    const {task}=JSON.parse(source);runs++;
    if(task!=='grandchild')await host.createSubticket({
      task:task==='root'?'child':'grandchild',due:Date.now()+1000,expiresAt:now+3600000,
      scope:scope({tools:[],origins:[],memory:'none'}),providerRef:'parent',schedule:{id:task+'-schedule',repeatMs:null},
    });
    return JSON.stringify({text:'done'});
  };
  const queue=makeQueue(name,{runtime});await provision(queue);
  let created;
  await queue.handle({action:'enqueue',ticket:root,payload:{task:'root'}},'owner',row=>created=row);
  t.mock.timers.tick(1001);await queue.wake();
  assert.equal(runs,2);
  await queue.handle({action:'remove',id:created.id},'owner',()=>{});
  const reboot=makeQueue(name,{runtime});
  let revoked;
  await reboot.handle({action:'revoke',ticketId:root.ticketId},'owner',count=>revoked=count);
  t.mock.timers.tick(1001);await reboot.wake();
  assert.equal(revoked,1);assert.equal(runs,2);
});

test('H1: revoke by visible job id cancels running job and prevents ticket replay',async()=>{
  const name='issue37-revoke-job-id', target=await ticket();
  let start,created;
  const started=new Promise(resolve=>start=resolve);
  const q=makeQueue(name,{runtime:async(_source,host)=>{
    start();await host.waitRevoked();
    return JSON.stringify({text:'late result'});
  }});
  await provision(q);
  const work=q.handle({action:'enqueue',ticket:target,payload:{task:'job'}},'owner',row=>created=row);
  await started;
  let count;
  await q.handle({action:'revoke',id:created.id},'owner',c=>count=c);
  await work;
  assert.equal(count,1);
  assert.equal(jobRows(name).find(row=>row.id===created.id).state,'cancelled');
  await assert.rejects(q.handle({action:'enqueue',ticket:target,payload:{task:'retry'}},'owner',()=>{}),/BG_TICKET_REVOKED/);
});

test('M1: signed ticket cannot be re-enqueued after earlier result removal',async()=>{
  const name='issue37-ticket-replay',once=await ticket();
  const q=makeQueue(name);await provision(q);
  let row;await q.handle({action:'enqueue',ticket:once,payload:{task:'one'}},'owner',r=>row=r);
  await q.handle({action:'remove',id:row.id},'owner',()=>{});
  const other=makeQueue(name);
  await assert.rejects(other.handle({action:'enqueue',ticket:once,payload:{task:'replay'}},'owner',()=>{}),/BG_TICKET_INVALID/);
});

test('M1: migration counts pre-fix child allocations once across schedule and occurrence records', async t=>{
  const name='issue37-legacy-child-allocation';
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const now=Date.now(), root=await ticket({budget:budget({maxRuns:4,maxTurns:6,maxWallMs:120000,perRunDeadlineMs:1000})});
  let attempts=0;
  const args={task:'child',providerRef:'parent',due:now+60000,expiresAt:now+3600000,
    scope:scope({tools:[],origins:[],memory:'none'}),budget:budget({maxTurns:2,maxRuns:2,maxWallMs:10000,perRunDeadlineMs:1000})};
  const q=makeQueue(name,{runtime:async(_source,host)=>{
    attempts++;
    if(attempts===1){await host.createSubticket({...args,schedule:{id:'legacy-child',repeatMs:60000}});return JSON.stringify({yielded:true,turns:1,checkpoint:{}});}
    await assert.rejects(host.createSubticket({...args,due:Date.now()+60000}),/BG_SUBTICKET_SCOPE/);
    return JSON.stringify({text:'done',turns:1});
  }});
  await provision(q);await q.handle({action:'enqueue',ticket:root,payload:{task:'parent'}},'owner',()=>{});
  const store=dbs.get(name).get('jobs');
  const parent=jobRows(name).find(row=>row.ticket?.ticketId===root.ticketId);
  const child=jobRows(name).find(row=>row.scheduleId==='legacy-child');
  // Emulate rows created before ledger/parentBudgetId was introduced.
  store.delete('job-budget:'+parent.id);
  const oldTicket={...child.ticket};delete oldTicket.parentBudgetId;
  store.put({...child,ticket:oldTicket});
  store.put({...child,id:crypto.randomUUID(),ticket:oldTicket,state:'completed',runs:1,usage:{turns:1,wallMs:1}});
  t.mock.timers.tick(1001);await q.wake();
  assert.equal(attempts,2,'deduped child allocation leaves exactly one parent run');
  const ledger=jobRows(name).find(row=>row.id==='job-budget:'+parent.id);
  assert.equal(ledger.allocated.maxRuns,2);
  assert.equal(ledger.spent.maxRuns,2);
});
