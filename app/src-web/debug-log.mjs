import {approvalChild} from './review.mjs';

// Only constants and locally generated IDs reach disk. No general-purpose
// message, fields, exception, path, payload or caller-supplied ID parameter.
export const levels = ['trace', 'debug', 'info', 'warn', 'error'];
const components = new Set(['diagnostics','agent','session','broker','provider','route','system1','fallback',
  'tool','permission','subagent','recipe','skill','file','mcp','acp','plugin','background',
  'designer','runtime','stt','tts','extension','userscript']);
const statuses = new Set(['started','connected','ready','completed','cancelled','failed','timeout','syntax','runtime']);
// Only enumerated operation/reason names are persisted. They make the log
// useful without exporting model names, tool arguments, URLs or user text.
const operations = new Set(['turn','model-open','model-route','model-decision','entry_server','entry_tool','loop_decision','local_answer','llm','tool',
  'permission','file','subagent','plugin','mcp','acp','session','provider','route','fallback','background',
  'recipe','skill','designer','runtime','stt','tts','settings','workspace','thought','message',
  'identity-check','browser-dispatch','oauth-dispatch','job-dispatch','http-dispatch','http-response',
  'allow','deny','request','sync','queue','bridge-http','bridge-login','bridge-browser','bridge-probe','bridge-background-job','browser-target-opened','browser-target-ready','browser-target-timeout','validate']);
const reasons = new Set(['length','max_tokens','max_turns','cancelled','refusal','error','denied','unavailable','abstained',
  'content_filter','no_output','quota','timeout','failed','unknown','missing_manifest','missing_include','invalid_manifest','unreadable']);
const limit = 65536;
const signature = '{"schema":"wasm-agent.debug.1",';
const noop = () => {};
// Host-only association. Entries are never serialized, sent to guest code,
// or inferred from a visible conversation.
const signalScopes=new WeakMap();
export function bindTraceSignal(signal,handle){if(signal && handle!==undefined)signalScopes.set(signal,handle);return signal;}
export function traceSignal(signal){return signalScopes.get(signal);}
export function inheritTraceSignal(signal,source){return bindTraceSignal(signal,traceSignal(source));}
const uid = () => crypto.randomUUID();

// Serialize across tabs as well as within one UI. Never enumerate or delete
// unrelated files, including those already present in a user-selected folder.
export async function appendBatch(root, lines, current) {
  if (!root || !current()) return;
  const dir = await root.getDirectoryHandle('.wasm-agent-debug',{create:true});
  const slots = [];
  for (let i=0;i<4;i++) {
    const name = 'events-'+i+'.jsonl';
    let handle;
    try { handle = await dir.getFileHandle(name); }
    catch (e) { if (e.name !== 'NotFoundError') throw e; }
    const file = await handle?.getFile();
    if (file?.size && !(await file.slice(0,signature.length).text()).startsWith(signature))
      throw Error('Occupied log slot');
    slots.push({name, handle, size:file?.size || 0, time:file?.lastModified || 0});
  }
  slots.sort((a,b)=>b.time-a.time);
  // Every serialized field is ASCII. A bounded batch fits one empty slot.
  if (!lines.startsWith(signature) || lines.length>limit) throw Error('Invalid log batch');
  const rotate = slots[0].size+lines.length>limit;
  const slot = rotate ? slots.at(-1) : slots[0];
  if (!current()) return;
  const handle = slot.handle || await dir.getFileHandle(slot.name,{create:true});
  const writer = await handle.createWritable({keepExistingData:!rotate});
  try {
    if (!rotate) await writer.seek(slot.size);
    await writer.write(lines);
    if (!current()) return await writer.abort();
    await writer.close();
  } catch (error) {
    try { await writer.abort(); } catch {}
    throw error;
  }
}

export function createDebugLog() {
  let owner, threshold, scheduled = false, dropped=0, droppedPriority=0;
  const pending = [], sessions = new Map(), jobs = new Map(), turns = new Map(), recentTurns = new Map(), tools = new Map(), scopes = new Map();
  function alias(ids, id) {
    if (typeof id !== 'string' || !id || id.length>512) return;
    if (!ids.has(id)) {
      if (ids.size>=256) ids.delete(ids.keys().next().value);
      ids.set(id, uid());
    }
    return ids.get(id);
  }
  function detach() {
    owner = null;
    pending.length = 0; dropped=0; droppedPriority=0;
    sessions.clear(); jobs.clear(); turns.clear(); recentTurns.clear(); tools.clear(); scopes.clear();
  }
  function attach(resolve, notify, level) {
    detach();
    owner = {resolve, notify};
    setLevel(level);
    event('diagnostics','started','info');
    return detach;
  }
  function setLevel(level) {
    const next=levels.includes(level) ? levels.indexOf(level) : 2;
    if(next===threshold)return;
    threshold=next;
    if (owner) owner.version = (owner.version || 0)+1;
    pending.length = 0; dropped=0; droppedPriority=0;
  }
  async function drain() {
    const scope=owner, version=scope?.version;
    const current=()=>!!scope && scope===owner && version===scope.version;
    let lines=pending.splice(0,96).map(entry=>entry.line).join('');
    if (scope && dropped) {
      const level=droppedPriority>=levels.indexOf('error')?'error':'warn';
      if(levels.indexOf(level)>=threshold)
        lines+=JSON.stringify({schema:'wasm-agent.debug.1',time:new Date().toISOString(),
          level,component:'diagnostics',status:'failed',operation:'queue',reason:'dropped',count:dropped,
          correlation:uid(),elapsedMs:0})+'\n';
      dropped=0; droppedPriority=0;
    }
    try {
      if (!lines || !scope) return;
      await navigator.locks.request('wasm-agent/debug-log',async()=>{
        if (!current()) return;
        const root=await scope.resolve();
        if (!root) throw Error('No workspace');
        await appendBatch(root,lines,current);
      });
      if (current()) scope.notify(false);
    } catch {
      if (current()) scope.notify(true);
    } finally {
      scheduled=false;
      if (pending.length) schedule();
    }
  }
  function schedule() {
    if (!scheduled) { scheduled=true; setTimeout(drain,30); }
  }
  function record(ctx,component,status,level,operation,reason) {
    const priority=levels.indexOf(level);
    if (!owner || ctx.owner!==owner || !components.has(component) || !statuses.has(status) ||
        priority<0 || priority<threshold) return;
    if(pending.length>=256) {
      // Never let a burst of trace/debug events conceal a subsequent error.
      const lower=pending.findIndex(entry=>entry.priority<priority);
      const lost=lower<0?priority:pending.splice(lower,1)[0].priority;
      dropped=Math.min(Number.MAX_SAFE_INTEGER,dropped+1);
      droppedPriority=Math.max(droppedPriority,lost);
      if(lower<0){schedule();return;}
    }
    pending.push({priority,line:JSON.stringify({schema:'wasm-agent.debug.1',time:new Date().toISOString(),
      level,component,status,session:ctx.session,job:ctx.job,correlation:ctx.correlation,
      elapsedMs:Math.max(0,Math.round(performance.now()-ctx.start)),
      ...(operations.has(operation)?{operation}:{}),...(reasons.has(reason)?{reason}:{}),
      ...(ctx.span?{span:ctx.span}:{})})+'\n'});
    schedule();
  }
  function context(session,job) {
    return {owner,session:alias(sessions,session),job:alias(jobs,job),correlation:uid(),start:performance.now(),seen:new Set()};
  }
  function event(component,status,level,session,job,operation,reason) {
    if (!owner || levels.indexOf(level)<threshold) return;
    const recent=operation==='validate'?recentTurns.get(session):undefined;
    const turn=turns.get(session)||(recent&&performance.now()-recent.finished<60000?recent.ctx:undefined);
    const ctx=turn?{...turn,job:alias(jobs,job)||turn.job}:context(session,job);
    record(ctx,component,status,level,operation,reason);
  }
  function start(component,session,job,turn=false) {
    if (!owner) return noop;
    const ctx=context(session,job);
    if (turn && ctx.session) { ctx.handle=uid(); recentTurns.delete(session); turns.set(session,ctx); }
    else if (turns.has(session)) ctx.correlation=turns.get(session).correlation;
    record(ctx,component,'started','debug',turn?'turn':component);
    let done=false;
    return (status='completed',reason)=>{
      if (done) return;
      done=true;
      if (turn && turns.get(session)===ctx) {
        turns.delete(session);
        if(recentTurns.size>=64)recentTurns.delete(recentTurns.keys().next().value);
        recentTurns.set(session,{ctx,finished:performance.now()});
        for (const [key,value] of tools) if(value.sessionKey===session) tools.delete(key);
      }
      record(ctx,component,status,status==='failed'?'error':status==='cancelled'?'warn':'info',turn?'turn':component,reason);
    };
  }
  async function run(component,session,job,fn,turn=false) {
    if (!owner) return fn();
    const end=start(component,session,job,turn);
    try {
      const result=await fn();
      // Only session/prompt returns a decoded ACP turn outcome. Tool
      // results are opaque, including strings that happen to contain JSON.
      const stop=turn===true ? result?.stopReason : undefined;
      if(stop==='cancelled') end('cancelled','cancelled');
      else if(stop && stop!=='end_turn' && stop!=='stop') {
        end('failed',reasons.has(stop)?stop:'unknown');
      } else end('completed');
      return result;
    } catch(e) {
      const message=typeof e==='string'?e:typeof e?.message==='string'?e.message:'';
      const reason=message.includes('WASM_AGENT_MODEL_OUTPUT_LIMIT')?'length':
        e?.name==='AbortError'||(component==='plugin'&&message==='ui.tools.cancelled')?'cancelled':
        e?.name==='TimeoutError'||(component==='plugin'&&message==='ui.tools.timeout')?'timeout':
        e?.name==='QuotaExceededError'?'quota':'error';
      end(reason==='cancelled'?'cancelled':'failed',reason);
      throw e;
    }
  }
  function frame({method,params}) {
    if (!owner) return;
    const id=params?.sessionId, u=params?.update;
    if (method==='_wasm_agent/model_route') {
      const source=params?.source;
      event(source==='fallback'?'fallback':'route','ready',source==='fallback'?'warn':'info',id,null,source==='fallback'?'fallback':'route');
    } else if (method==='session/request_permission') event('permission','started','debug',id,approvalChild(params));
    else if (method==='session/update') {
      switch (u?.sessionUpdate) {
        case '_wasm_agent_turn_start': event('provider','started','debug',id,null,'turn'); break;
        case '_wasm_agent_route': {
          const {phase,outcome}=u.step || {};
          const component=['entry_server','entry_tool','loop_decision'].includes(phase)?'system1':
            phase==='llm'?'provider':phase==='tool'?'tool':'route';
          if (outcome==='failed') event(component,'failed','error',id,null,phase,'failed');
          else if (['denied','unavailable','abstained'].includes(outcome)) event(component,'cancelled','warn',id,null,phase,outcome);
          else event(component,outcome==='completed'?'completed':outcome==='requested'?'started':'ready','trace',id,null,phase);
          break;
        }
        case '_wasm_agent_task_plan': event('agent','ready','trace',id); break;
        case 'agent_thought_chunk':
        case 'agent_message_chunk': {
          // A stream of thousands of tokens is one diagnostic phase, not
          // thousands of log lines. Do not copy any model text to the log.
          const ctx=turns.get(id);
          const operation=u.sessionUpdate==='agent_thought_chunk'?'thought':'message';
          if(ctx&&!ctx.seen.has(operation)){
            ctx.seen.add(operation);
            record(ctx,'provider','ready','trace',operation);
          }
          break;
        }
        case 'tool_call': {
          const name=u.title;
          const kind=name==='delegate'?'subagent':typeof name==='string' && name.startsWith('wasm_')?'plugin':
            typeof name==='string' && name.startsWith('mcp_')?'mcp':['write_file','read_file','str_replace'].includes(name)?'file':'tool';
          const ctx=context(id,undefined);
          if (turns.has(id)) ctx.correlation=turns.get(id).correlation;
          ctx.span=uid();
          const key=typeof id==='string'&&id.length<=512&&typeof u.toolCallId==='string'&&u.toolCallId.length<=512
            ?JSON.stringify([id,u.toolCallId]):null;
          if(key){if(tools.size>=256)tools.delete(tools.keys().next().value);tools.set(key,{ctx,kind,sessionKey:id});}
          record(ctx,kind,'started','debug',kind); break;
        }
        case 'tool_call_update':
          if (u.status==='failed' || u.status==='completed') {
            const key=typeof id==='string'&&id.length<=512&&typeof u.toolCallId==='string'&&u.toolCallId.length<=512
              ?JSON.stringify([id,u.toolCallId]):null;
            const tracked=key&&tools.get(key);
            if(tracked) {
              tools.delete(key);
              record(tracked.ctx,tracked.kind,u.status,u.status==='failed'?'error':'info',tracked.kind);
            } else event('tool',u.status,u.status==='failed'?'error':'info',id,null,'tool');
          }
          break;
      }
    }
  }
  // The bridge supplies only transport lifecycle enums from its private
  // MessagePort. Never accept window messages as diagnostic events.
  // The handle never goes on the companion wire. Only active turns of
  // this attached workspace can resolve it. Never guess the visible tab.
  function capture(session) { return turns.get(session)?.handle || ''; }
  function resolve(handle) {
    if(owner && handle) {if(scopes.has(handle))return scopes.get(handle);for(const turn of turns.values()) if(turn.handle===handle)return turn;}
  }
  function hostScope(component,handle,job,signal) {
    if(!owner){bindTraceSignal(signal,'');return noop;}
    const turn=resolve(handle);
    if(handle!==undefined && !turn){bindTraceSignal(signal,'');return noop;}
    const ctx=turn?{...turn,start:performance.now(),job:alias(jobs,job)||turn.job}:context(job,job);
    ctx.span=uid();
    const token=uid();
    if(scopes.size>=256)scopes.delete(scopes.keys().next().value);
    scopes.set(token,ctx);bindTraceSignal(signal,token);
    record(ctx,component,'started','debug',component);
    let done=false;
    return (status='completed',reason)=>{
      if(done)return;done=true;scopes.delete(token);
      record(ctx,component,status,status==='failed'?'error':status==='cancelled'?'warn':'info',component,reason);
    };
  }
  async function hostRun(component,handle,job,signal,work){
    const end=hostScope(component,handle,job,signal);
    try{const result=await work();end();return result;}
    catch(e){const message=String(e?.message||'');const cancelled=e?.name==='AbortError'||message==='ui.tools.cancelled';
      end(cancelled?'cancelled':'failed',cancelled?'cancelled':message==='ui.tools.timeout'?'timeout':'error');throw e;}
  }
  function rpc(handle,operation) {
    const turn=resolve(handle);
    if(!turn || !['model-open','model-route','model-decision'].includes(operation))return noop;
    const ctx={...turn,start:performance.now(),span:uid()};
    record(ctx,'broker','started','debug',operation);
    let done=false;
    return status=>{
      if(done || !['completed','failed','cancelled'].includes(status))return;
      done=true;
      record(ctx,'broker',status,status==='completed'?'info':status==='cancelled'?'warn':'error',operation);
    };
  }
  function bridge(kind,operation,handle) {
    const stages={probe:['identity-check'],http:['http-dispatch','http-response'],
      browser:['browser-dispatch','browser-target-opened','browser-target-ready','browser-target-timeout'],login:['oauth-dispatch'],'background-job':['job-dispatch']};
    if (!owner || !['extension','userscript'].includes(kind) || !Object.hasOwn(stages,operation)) return noop;
    const turn=resolve(handle);
    // undefined is a standalone call. Explicit empty or expired means
    // collection was off at dispatch, or the originating scope is gone.
    if(handle!==undefined && !turn)return noop;
    const ctx=turn?{...turn,start:performance.now()}:context(), seen=new Set();
    ctx.span=uid();
    const op='bridge-'+operation;
    const emit=(status,reason)=>{
      if (!['connected','ready','completed','failed','cancelled','timeout'].includes(status)) return;
      record(ctx,kind,status,status==='failed'||status==='timeout'?'error':status==='cancelled'?'warn':'debug',op,
        ['timeout','unavailable','cancelled','error'].includes(reason)?reason:undefined);
    };
    emit.bindIds=(session,job)=>{
      if (!owner || owner!==ctx.owner) return;
      if (operation==='browser' && typeof session==='string') {
        // Delayed browser handshakes must not adopt a newer turn.
        if (!turn) ctx.session=alias(sessions,session);
      }
      if (operation==='background-job') ctx.job=alias(jobs,job);
    };
    emit.traceEnabled=()=>!!owner && ctx.owner===owner && threshold===levels.indexOf('trace');
    emit.step=stage=>{
      if (!emit.traceEnabled() || !stages[operation].includes(stage) || seen.has(stage)) return;
      seen.add(stage);
      record(ctx,kind,'ready','trace',stage);
    };
    record(ctx,kind,'started','trace',op);
    return emit;
  }
  return {attach,detach,setLevel,event,start,run,frame,bridge,capture,rpc,hostScope,hostRun};
}
export const debugLog = createDebugLog();
