import { cloudHead } from '../../app/src-web/cloud-head.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { b64, newKey, synchronize } from '../../app/src-web/sync-store.mjs';

function storage(emptyDrive = false) {
  const objects = new Map();
  if (emptyDrive) objects.set('head', { tag: '"empty"', data: new Uint8Array(), empty: true });
  return async (name, data, tag) => {
    const current = objects.get(name);
    if (!data) return current;
    if (current?.tag !== tag) throw Error('stale');
    // Identical bytes give the same ETag, exposing ABA bugs in release logic.
    objects.set(name, { tag: '"' + b64(data) + '"', data });
  };
}

const acquire = (head, recover) => head.open(crypto.randomUUID(), { acquire: true, recover });
const files = new Map([['workspace/test', btoa('saved')]]);
const sync = (store, key, previous) => synchronize(store, key, files, previous, () => true);

for (const drive of [false, true]) {
  test(
    (drive ? 'empty Drive' : 'missing S3') + ' grants one contender over 20 handoffs',
    async () => {
      const head = await cloudHead(storage(drive), newKey());
      for (let i = 0; i < 20; i++) {
        const results = await Promise.allSettled(Array.from({ length: 8 }, () => acquire(head)));
        const winners = results.filter((r) => r.status === 'fulfilled');
        assert.equal(winners.length, 1);
        await winners[0].value.release();
      }
    },
  );
}

test('encrypted migration preserves the checkpoint and rejects legacy and wrong-key writes', async () => {
  const store = storage(),
    key = newKey();
  const { checkpoint } = await sync(store, key);
  await assert.rejects(acquire(await cloudHead(store, newKey())));
  const head = await cloudHead(store, key);
  const a = await acquire(head);
  await assert.rejects(sync(store, key));
  await a.release();
  const b = await acquire(head);
  assert.deepEqual((await sync(b.store, key, checkpoint)).result, files);
  await b.release();
});

test('a suspended session never expires and explicit recovery fences delayed writes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const key = newKey(),
    head = await cloudHead(storage(), key);
  const a = await acquire(head);
  t.mock.timers.tick(86400000);
  await assert.rejects(
    acquire(head, async () => false),
    /in use/,
  );
  await a.check();
  const b = await acquire(head, async () => true);
  await assert.rejects(a.check(), /changed/);
  await assert.rejects(sync(a.store, key), /stale/);
  await assert.rejects(a.release(), /stale/);
  await b.check();
  await b.release();
});

test('confirmation is limited to the observed owner and stale free tags cannot be reused', async () => {
  const store = storage(),
    head = await cloudHead(store, newKey());
  const a = await acquire(head);
  await assert.rejects(
    acquire(head, async () => {
      await a.release();
      return true;
    }),
    /stale/,
  );
  const free = await store('head');
  await (await acquire(head)).release();
  await assert.rejects(store('head', free.data, free.tag), /stale/);
});

test('lost responses reconcile, failed flush and release keep ownership until retry', async () => {
  const key = newKey(),
    store = storage();
  let offline = false;
  const head = await cloudHead(async (...args) => {
    if (offline && args[1]) throw Error('offline');
    const result = await store(...args);
    if (args[0] === 'head' && args[1]) throw Error('lost response');
    return result;
  }, key);
  const a = await acquire(head);
  offline = true;
  await assert.rejects(sync(a.store, key), /offline/);
  await assert.rejects(a.release(), /offline/);
  await assert.rejects(acquire(head), /in use/);
  offline = false;
  await sync(a.store, key);
  await a.release();
  assert.equal((await head.read()).owner, null);
});

test('weak or absent validators never permit a write', async () => {
  for (const tag of [undefined, 'W/"1"', '*']) {
    let writes = 0;
    const head = await cloudHead(async (name, data) => {
      if (data) writes++;
      return { empty: true, tag };
    }, newKey());
    await assert.rejects(acquire(head), /ETag/);
    assert.equal(writes, 0);
  }
});

test('a rolled back or missing index is rejected before taking ownership', async () => {
  const store = storage(),
    key = newKey();
  const first = await sync(store, key);
  const old = await store('head');
  const { checkpoint } = await sync(store, key, first.checkpoint);
  for (const value of [old, undefined]) {
    let writes = 0;
    const head = await cloudHead(
      async (name, data) => {
        if (data) writes++;
        return value;
      },
      key,
      checkpoint,
    );
    await assert.rejects(acquire(head), /rollback|Missing/);
    assert.equal(writes, 0);
  }
});

test('handoff waits for busy queues and prepares both workers again after restart', async (t) => {
  const { withMaintenance } = await import('../../app/src-web/maintenance.js');
  const events = [];
  const prepared = new Set();
  let running = true;
  function handle(worker, action, data) {
    events.push([worker, action, data]);
    if (action === 'prepare') {
      if (running) {
        running = false;
        throw Error('ui.maintenance.running');
      }
      prepared.add(worker);
    }
    if (action === 'cloud-pause') assert(prepared.has(worker));
    if (action === 'resume') prepared.delete(worker);
    return true;
  }
  const active = {
    postMessage({ action, data }, [port]) {
      try {
        port.postMessage({ result: handle('local', action, data) });
      } catch (error) {
        port.postMessage({ error: error.message });
      } finally {
        port.close();
      }
    },
  };
  const url = new URL('https://agent.example/');
  const globals = {
    location: url,
    document: { baseURI: url.href },
    navigator: {
      locks: { request: (name, options, run) => run({ name }) },
      serviceWorker: { getRegistration: async () => ({ active }) },
    },
    wasmAgentBackgroundExtension: {
      used: () => true,
      request: async ({ action, data }) => handle('extension', action, data),
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  await withMaintenance(async (worker) => {
    await worker('cloud-pause', true);
    prepared.clear();
    await worker('cloud-pause', false);
  }, { drain: true });
  assert.equal(prepared.size, 0);
  assert.deepEqual(events.filter(([,action]) => action === 'cloud-pause'), [
    ['local', 'cloud-pause', true],
    ['extension', 'cloud-pause', true],
    ['extension', 'cloud-pause', false],
    ['local', 'cloud-pause', false],
  ]);
});

test('blocked companion unpause does not enable the local queue', async t => {
  const {withMaintenance}=await import('../../app/src-web/maintenance.js');
  const local=[],remote=[];
  const url=new URL('https://agent.example/');
  const globals={
    location:url, document:{baseURI:url.href},
    navigator:{locks:{request:(_name,_options,run)=>run({})},
      serviceWorker:{getRegistration:async()=>({active:{postMessage({action,data},[port]){
        local.push([action,data]);port.postMessage({result:true});port.close();
      }}})}},
    wasmAgentBackgroundExtension:{
      used:()=>true,
      request:async({action,data})=>{
        remote.push([action,data]);
        if(action==='cloud-pause' && data===false)throw Error('BG_EXTENSION_UPDATE');
        return true;
      }
    }
  };
  for(const [key,value] of Object.entries(globals)){
    const previous=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>{if(previous)Object.defineProperty(globalThis,key,previous);else delete globalThis[key];});
  }
  await assert.rejects(withMaintenance(worker=>worker('cloud-pause', false)),/BG_EXTENSION_UPDATE/);
  assert.deepEqual(local.filter(([action])=>action==='cloud-pause'),[]);
  assert.deepEqual(remote.filter(([action])=>action==='cloud-pause'),[['cloud-pause', false]]);
  assert.equal(local.at(-1)[0],'resume','safe maintenance cleanup remains available');
  assert.equal(remote.at(-1)[0],'resume');
});
