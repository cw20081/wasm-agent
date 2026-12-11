const STORE = 'jobs';
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const POLICY = 'background-policy';
const DAY = 86400000;
// A job payload can carry a provider credential snapshot, sealed with a key
// stored in the same IndexedDB row (so background runs work while the Vault
// is locked). That makes the row itself credential-equivalent for any
// same-origin script, so snapshots get a hard lifetime: 30 days from
// creation, recurring schedules included. Notify-only reminders carry no
// provider snapshot and are exempt (row.snapshot === false); legacy rows
// without the flag are treated as snapshot-bearing.
const MAX_SNAPSHOT_AGE = 30 * DAY;
const snapshotExpired = (row, now) =>
  row.snapshot !== false && row.payload && now - row.created > MAX_SNAPSHOT_AGE;
const status = ({id, state, created, changed, due, source, repeatMs, scheduleId, snapshot}) => (
  {id, state, created, changed, due, source, repeatMs, scheduleId, snapshot: snapshot !== false}
);
const enabled = rows => rows.some(row => row.id === POLICY && row.enabled);

// Both background environments use the same encrypted queue and job lifecycle.
export function createJobQueue({database,owners,loadRuntime,onNotify,onDue,onEnqueue = async () => {}}) {
  let running;
  let runtime;
  let maintenance = false;

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(database, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE, {keyPath:'id'});
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  // Mutations are synchronous within one IDB transaction. A job is claimed once
  // even if activation overlaps a previous worker's message or sync event.
  async function transact(action) {
    const db = await openDatabase();
    try {
      return await new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE, 'readwrite');
        const store = transaction.objectStore(STORE);
        const read = store.getAll();
        let result;
        read.onsuccess = () => {
          try { result = action(store, read.result); }
          catch (error) { reject(error); transaction.abort(); }
        };
        transaction.oncomplete = () => resolve(result);
        transaction.onabort = () => reject(transaction.error ?? Error('BG_STORAGE'));
      });
    } finally { db.close(); }
  }

  async function seal(key, id, kind, value) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode(id + ':' + kind)}, key, encoder.encode(value));
    return {iv, cipher};
  }

  async function open(key, id, kind, {iv,cipher}) {
    const clear = await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:encoder.encode(id + ':' + kind)}, key, cipher);
    return decoder.decode(clear);
  }

  function obsolete(row) {
    return row.payload && (row.source === 'task' || row.source === 'hook' || (row.source === 'resume' && !row.handoff));
  }

  function expire(store, rows) {
    const now = Date.now();
    for (const row of rows) {
      if (row.state === 'scheduled' && snapshotExpired(row, now)) store.delete(row.id);
    }
    const jobs = rows.filter(row => row.id !== POLICY && row.state !== 'scheduled');
    for (const row of jobs) {
      if (obsolete(row)) {
        store.delete(row.id);
        continue;
      }
      const expired = row.payload && (now > row.due + DAY || snapshotExpired(row, now));
      const interrupted = row.state === 'running' && now - row.changed > 120000;
      if (expired || interrupted) {
        row.state = expired ? 'expired' : row.attempts < 2 ? 'queued' : 'interrupted';
        row.changed = now;
        if (expired) {
          delete row.payload;
          delete row.result;
          delete row.key;
        }
        store.put(row);
      }
      if (now - row.changed > 7 * DAY) store.delete(row.id);
    }
    return jobs.filter(row => !obsolete(row) && now - row.changed <= 7 * DAY);
  }

  async function enqueue(job, owner, schedule) {
    // A reminder (notifyOnly) carries no provider snapshot: there is no model
    // turn to run, the notification itself is the work.
    const notifyOnly = job?.notifyOnly === true;
    if (typeof job?.task !== 'string' || !job.task.trim() || encoder.encode(job.task).length > 8192 ||
        (!notifyOnly && (typeof job.provider !== 'string' || !job.provider)) || encoder.encode(JSON.stringify(job)).length > 65536) throw Error('BG_INVALID');
    const created = Date.now();
    const due = job.due ?? created;
    if (!Number.isSafeInteger(due) || due > created + 365 * DAY || (schedule && due <= created)) throw Error('BG_INVALID');
    const id = crypto.randomUUID();
    const key = await crypto.subtle.generateKey({name:'AES-GCM',length:256}, false, ['encrypt','decrypt']);
    const payload = await seal(key,id,'payload',JSON.stringify(job));
    if (!schedule && !owner) throw Error('BG_INVALID');
    const source = schedule ? 'schedule' : 'resume';
    const row = {id,created,changed:created,due,source,state:schedule ? 'scheduled' : owner ? 'held' : 'queued',attempts:0,key,payload,snapshot:!notifyOnly};
    if (owner) Object.assign(row,{owner,handoff:true});
    if (schedule) {
      const {id: scheduleId, repeatMs} = schedule;
      if (typeof scheduleId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(scheduleId) ||
          (repeatMs != null && (!Number.isSafeInteger(repeatMs) || repeatMs < 60000 || repeatMs > 365 * DAY))) throw Error('BG_INVALID');
      Object.assign(row, {scheduleId,repeatMs});
    }
    await transact((store, rows) => {
      if (!enabled(rows)) throw Error('BG_DISABLED');
      const jobs = expire(store,rows);
      const schedules = liveScheduled(rows);
      if (schedule ? schedules.length >= 20 : jobs.filter(item=>['held','queued','running'].includes(item.state)).length >= 20) throw Error('BG_QUEUE_FULL');
      if (schedule && schedules.some(item=>item.scheduleId === row.scheduleId)) throw Error('BG_SCHEDULE_EXISTS');
      store.add(row);
    });
    await onEnqueue();
    return status(row);
  }

  const liveScheduled = rows => {
    const now = Date.now();
    return rows.filter(row => row.state === 'scheduled' && !snapshotExpired(row, now));
  };

  async function next() {
    if (maintenance) return null;
    if (navigator.onLine === false) return null;
    const clients = await owners();
    return transact((store, rows) => {
      if (maintenance || !enabled(rows)) return null;
      const active = expire(store,rows);
      const now = Date.now();
      for (const row of active) {
        if (row.state === 'held' && !clients.has(row.owner)) {
          row.state = 'queued';
          row.changed = now;
          delete row.owner;
          store.put(row);
        }
      }
      if (active.some(row => row.state === 'running')) return null;
      const job = [...active.filter(row=>row.state === 'queued'), ...liveScheduled(rows)]
        .filter(row=>row.due <= now).sort((a,b) => a.due-b.due || a.created-b.created)[0];
      if (!job) return null;
      const claimed = {...job,state:'running',attempts:job.attempts+1,changed:now};
      if (job.state === 'scheduled') {
        // Advance the schedule and claim the occurrence in the same transaction.
        // A late wake executes one occurrence and skips earlier missed intervals.
        const due = job.repeatMs ? job.due + (Math.floor((now-job.due)/job.repeatMs)+1)*job.repeatMs : null;
        if (due == null) store.delete(job.id);
        else store.put({...job,due,changed:now});
        claimed.id = crypto.randomUUID();
        claimed.payloadId = job.id;
        claimed.created = now;
        claimed.due = now;
        delete claimed.repeatMs;
      }
      store.put(claimed);
      return claimed;
    });
  }

  async function runOne() {
    const job = await next();
    if (!job) return false;
    let state = 'completed';
    let result, payload, input = {};
    try {
      payload = await open(job.key,job.payloadId ?? job.id,'payload',job.payload);
      input = payload ? JSON.parse(payload) : {};
      if (input.notifyOnly === true) {
        result = JSON.stringify({output:input.task});
      } else {
        runtime ??= loadRuntime();
        const run = await runtime;
        result = await run(payload);
      }
    } catch (error) {
      runtime = undefined;
      state = 'failed';
      result = JSON.stringify({error:String(error?.message ?? error).match(/BG_(?:LOCAL_TIMEOUT|LOGIN_REQUIRED|PLAN_EXPIRED|EXTENSION_REQUIRED|USERSCRIPT_REQUIRES_PAGE|TOOL_CALLS_UNEXECUTED)/)?.[0] || 'BG_LOCAL_FAILED'});
    }
    const output = {...JSON.parse(result), task:input.task, sessionId:input.sessionId, scheduleId:job.scheduleId};
    const sealed = await seal(job.key,job.id,'result',JSON.stringify(output));
    let finished = false;
    await transact((store, rows) => {
      if (expire(store,rows).some(row => row.id === job.id && row.state === 'running' && row.changed === job.changed)) {
        const row = {...job,state,changed:Date.now(),result:sealed};
        delete row.payload;
        delete row.payloadId;
        store.put(row);
        finished = true;
      }
    });
    if (finished) await notify(job,state,input.notifyOnly === true ? input.task : undefined);
    return true;
  }

  async function notify(job,state,message) {
    const policy = await transact((store,rows)=>rows.find(row=>row.id===POLICY));
    if (policy?.notifications) await onNotify(job,state,policy,message).catch(() => {});
  }

  async function scheduleWake() {
    const nextDue = await transact((store,rows) => {
      if (!enabled(rows)) return null;
      const active = [...expire(store,rows), ...liveScheduled(rows)];
      return active.reduce((earliest,row) => {
        if (row.state === 'held') return Math.min(earliest,Date.now()+30000);
        if (row.state === 'running') return Math.min(earliest,row.changed+121000);
        if (['queued','scheduled'].includes(row.state)) return Math.min(earliest,row.due);
        return earliest;
      },Infinity);
    });
    await onDue(Number.isFinite(nextDue) ? nextDue : null);
  }

  function wake() {
    if (running) return running;
    const drain = async () => {
      const started = Date.now();
      for (let i = 0; i < 4 && Date.now() - started < 5000; i++) {
        if (!await runOne()) break;
      }
      await scheduleWake();
    };
    running = drain().finally(() => { running = undefined; });
    return running;
  }

  async function handle(message, owner, reply) {
    if (maintenance) throw Error('ui.maintenance.running');
    if (['enqueue','hold','schedule-create'].includes(message.action)) {
      const row = await enqueue(message.job, message.action === 'hold' ? owner : null, message.schedule);
      reply(row);
      if (message.action !== 'hold') await wake();
      else await scheduleWake();
    } else if (message.action === 'policy') {
      const result = await transact((store,rows) => {
        const policy = {...rows.find(row=>row.id===POLICY),id:POLICY};
        if (typeof message.enabled === 'boolean') policy.enabled=message.enabled;
        if (typeof message.notifications === 'boolean') policy.notifications=message.notifications;
        if (['en','zh-Hant'].includes(message.locale)) policy.locale=message.locale;
        store.put(policy);
        if (message.enabled === false) {
          for (const row of rows) {
            if (['held','queued','failed','interrupted'].includes(row.state)) store.delete(row.id);
          }
        }
        return {enabled:!!policy.enabled,notifications:!!policy.notifications,locale:policy.locale};
      });
      reply(result);
      if (message.enabled) await wake();
      else if (message.enabled === false) await scheduleWake();
    } else if (message.action === 'finish') {
      await transact((store,rows) => {
        if (rows.some(row=>row.id === message.id && row.owner === owner && row.state === 'held')) store.delete(message.id);
      });
      reply(null);
      await scheduleWake();
    } else if (['list','schedule-list','session-jobs'].includes(message.action)) {
      const result = await transact((store,rows) => {
        const jobs = expire(store,rows);
        if (message.action === 'schedule-list') return liveScheduled(rows).map(status);
        if (message.action === 'session-jobs') return jobs.filter(row=>row.source === 'resume').map(status);
        return [...liveScheduled(rows), ...jobs.filter(row=>row.state !== 'held')]
          .map(status).sort((a,b) => b.created-a.created);
      });
      reply(result);
    } else if (message.action === 'invalidate-snapshots') {
      // Provider/profile/key changed: every queued or scheduled job holding
      // a provider snapshot is stale and credential-bearing, so drop it.
      // Notify-only reminders (no snapshot) survive.
      const removed = await transact((store,rows) => {
        let count = 0;
        for (const row of rows) {
          if (row.id !== POLICY && row.snapshot !== false && row.payload &&
              ['scheduled','queued','held'].includes(row.state)) {
            store.delete(row.id);
            count++;
          }
        }
        return count;
      });
      reply(removed);
      await scheduleWake();
    } else if (message.action === 'schedule-remove') {
      const result = await transact((store,rows) => {
        const schedule = rows.find(row=>row.state === 'scheduled' && row.scheduleId === message.id);
        if (schedule) store.delete(schedule.id);
        return !!schedule;
      });
      reply(result);
      await scheduleWake();
    } else if (message.action === 'release') {
      await transact((store,rows)=>{
        for (const row of rows.filter(row=>row.state==='held' && row.owner===owner)) {
          delete row.owner;
          store.put({...row,state:'queued',changed:Date.now()});
        }
      });
      reply(null);
      await wake();
    } else if (message.action === 'read' || message.action === 'remove') {
      const row = await transact((store,rows) => {
        const row = expire(store,rows).find(item => item.id === message.id);
        if (row && message.action === 'remove' && !['running','held'].includes(row.state)) store.delete(row.id);
        return row;
      });
      if (message.action === 'remove' && row?.state === 'running') throw Error('BG_RUNNING');
      const result = message.action === 'read' && row?.result
        ? JSON.parse(await open(row.key,row.id,'result',row.result)) : null;
      reply(result);
    } else if (message.action === 'wake') {
      reply(null);
      await wake();
    } else throw Error('BG_INVALID');
  }

  async function maintain(message, reply) {
    if(message.action==='resume'){maintenance=false;await scheduleWake();reply(true);return;}
    if(message.action==='backup-export'){
      if(!maintenance)throw Error('BG_DISABLED');
      const rows=await transact((store,rows)=>rows.filter(row=>row.id===POLICY||row.state==='scheduled'));
      const schedules=[];
      for(const row of liveScheduled(rows))schedules.push({id:row.id,created:row.created,changed:row.changed,due:row.due,scheduleId:row.scheduleId,repeatMs:row.repeatMs,job:await open(row.key,row.id,'payload',row.payload)});
      reply({policy:rows.find(row=>row.id===POLICY)||null,schedules});return;
    }
    if(message.action==='backup-import'){
      if(!maintenance)throw Error('BG_DISABLED');
      const data=message.data;if(!data||!Array.isArray(data.schedules)||data.schedules.length>20)throw Error('BG_INVALID');
      const records=[];
      for(const s of data.schedules){
        if(typeof s.id!=='string'||!/^[a-f0-9-]{36}$/i.test(s.id)||typeof s.scheduleId!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(s.scheduleId)||!Number.isSafeInteger(s.due)||!Number.isSafeInteger(s.created)||!Number.isSafeInteger(s.changed)||typeof s.job!=='string'||s.job.length>65536||(s.repeatMs!=null&&(!Number.isSafeInteger(s.repeatMs)||s.repeatMs<60000||s.repeatMs>365*DAY)))throw Error('BG_INVALID');
        const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
        records.push({id:s.id,created:Date.now(),changed:s.changed,due:s.due,source:'schedule',state:'scheduled',attempts:0,scheduleId:s.scheduleId,repeatMs:s.repeatMs,snapshot:true,key,payload:await seal(key,s.id,'payload',s.job)});
      }
      if(data.policy&&(data.policy.id!==POLICY||typeof data.policy.enabled!=='boolean'))throw Error('BG_INVALID');
      await transact((store,rows)=>{if(rows.length)throw Error('ui.backup.not_empty');if(data.policy)store.add({id:POLICY,enabled:data.policy.enabled,notifications:!!data.policy.notifications,locale:data.policy.locale==='zh-Hant'?'zh-Hant':'en'});for(const row of records)store.add(row);});
      reply(true);return;
    }
    if(message.action==='backup-rollback'||message.action==='reset'){
      if(!maintenance)throw Error('BG_DISABLED');
      await transact((store,rows)=>{for(const row of rows)store.delete(row.id);});reply(true);return;
    }
    if(message.action!=='prepare')throw Error('ui.maintenance.check_failed');
    maintenance=true;
    if(running)await Promise.race([running,new Promise(resolve=>setTimeout(resolve,1000))]);
    if(running){maintenance=false;throw Error('ui.maintenance.running');}
    reply(true);
  }

  return {handle,maintain,wake};
}
