// Only engine assets are shared by installation. This pool belongs to one execution scope.
export class ModelError extends Error {
  constructor(status, code, message) { super(message); this.status=status; this.code=code; }
}
export function inferenceError(error) {
  if (error instanceof ModelError) return {status:error.status, code:error.code, message:error.message};
  const raw=String(error?.message||error);
  for(const [pattern,status,code,hint] of [
    [/not approved|approve it in plugin launch settings|no grant|permission|notallowederror/i,403,'file-not-approved','請重新確認此模型的工作區檔案授權。'],
    [/notfounderror|could not be found|not found|missing file/i,404,'model-file-missing','找不到模型檔，請檢查路徑。'],
    [/not a decision model/i,422,'not-decision','所選 GGUF 不支援原生決策；請確認模型與 mode。'],
    [/quota/i,507,'storage-quota','瀏覽器儲存空間不足。'],
    [/out of memory|\boom\b|allocation|abort\(\)/i,503,'out-of-memory','記憶體不足；請減少模型、slots 或 context。'],
    [/context.{0,30}(exceed|overflow|too short)|prompt.{0,30}(too (long|large)|exceed)/i,400,'context-overflow','請縮短輸入或調整 nCtx。'],
    [/unsupported|unknown architecture|not supported/i,422,'unsupported-model','此版本 wllama 不支援該模型或操作。']
  ]) if(pattern.test(raw)) return {status,code,message:hint+' ('+raw+')'};
  return {status:500,code:'local-llm-error',message:raw};
}
function bad(message){throw new ModelError(400,'invalid-config',message);}
function integer(n,defaultValue,min,max,key){
  if(n===undefined)return defaultValue;
  if(!Number.isInteger(n)||n<min||n>max)bad(key+' must be an integer from '+min+' to '+max);
  return n;
}
export function parseConfig(config={}) {
  if(!config||typeof config!=='object'||Array.isArray(config))bad('Expected configuration object');
  const rows=config.models===undefined?[]:config.models, models=new Map();
  if(!Array.isArray(rows)||rows.length>32)bad('models must be an array of up to 32 profiles');
  for(const row of rows){
    if(!row||typeof row!=='object'||Array.isArray(row))bad('Expected model profile object');
    const {id,modelPath,mode='chat'}=row;
    const keys=['id','modelPath','mode','nCtx','n_ctx','nParallel','n_parallel','nThreads','n_threads','pooling','pooling_type'];
    for(const k of Object.keys(row))if(!keys.includes(k))bad('Unknown model setting: '+k);
    const opt=(name,nativeName)=>{
      if(Object.hasOwn(row,name)&&Object.hasOwn(row,nativeName)&&row[name]!==row[nativeName])
        bad('Conflicting model settings: '+name+' and '+nativeName);
      return Object.hasOwn(row,name)?row[name]:row[nativeName];
    };
    if(typeof id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(id)||models.has(id))bad('Each profile needs a unique model ID');
    if(typeof modelPath!=='string'||modelPath.length>1024||!modelPath.startsWith('/workspace/')||!/\.gguf$/i.test(modelPath)
      ||/[\\\x00-\x1f\x7f?#%]/.test(modelPath)||modelPath.slice(1).split('/').some(s=>!s||s.length>255||s.startsWith('.')))
      bad(id+': expected absolute workspace path to a GGUF file');
    if(!['chat','decision','embedding'].includes(mode))bad(id+': unknown model mode');
    const pooling=opt('pooling','pooling_type')??'unspecified';
    if(((row.pooling!==undefined||row.pooling_type!==undefined)&&mode!=='embedding')||!['unspecified','mean','cls','last'].includes(pooling))
      bad(id+': pooling must be unspecified, mean, cls or last for an embedding profile');
    const nParallel=integer(opt('nParallel','n_parallel'),1,1,mode==='chat'?8:1,'nParallel');
    models.set(id,Object.freeze({id,modelPath,mode,pooling,nParallel,nCtx:integer(opt('nCtx','n_ctx'),4096,nParallel*128,131072,'nCtx'),
      nThreads:integer(opt('nThreads','n_threads'),1,1,8,'nThreads')}));
  }
  return {models,maxResidentModels:integer(config.maxResidentModels,2,1,8,'maxResidentModels'),idleSeconds:integer(config.idleSeconds,60,1,3600,'idleSeconds')};
}
export async function loadEngine(model) {
  const api=globalThis.wasmAgentWorkspaceFiles;
  if(!api)throw new ModelError(503,'workspace-unavailable','需要支援工作區唯讀檔案的 host。');
  const file=await api.open(model.modelPath);
  if(!(file instanceof Blob)||await file.slice(0,4).text()!=='GGUF')throw new ModelError(422,'invalid-gguf','檔案不是 GGUF。');
  const {Wllama}=await import('./wllama/index.js');
  const wasm=await fetch('./wllama/wllama.wasm');if(!wasm.ok)throw Error('Missing pinned WASM engine');
  const url=URL.createObjectURL(await wasm.blob()), engine=new Wllama({default:url});
  try{
    const batch=model.mode==='decision'?model.nCtx:Math.min(model.nCtx,2048);
    await engine.loadModel([file],{n_ctx:model.nCtx,n_parallel:model.nParallel,n_threads:model.nThreads,
      ...(model.mode==='chat'?{kv_unified:false}:{}),...(model.mode==='embedding'?{pooling_type:model.pooling}:{}),
      n_batch:batch,n_ubatch:batch,embeddings:model.mode==='embedding'});
    return engine;
  }catch(e){try{await engine.exit();}catch{}throw e;}
  finally{URL.revokeObjectURL(url);}
}
export class EnginePool {
  constructor(config,factory=loadEngine){this.config=parseConfig(config);this.factory=factory;this.entries=new Map();this.waiters=[];this.disposed=false;this.closed=new AbortController();}
  profile(id){
    if(typeof id!=='string'||!id)throw new ModelError(400,'missing-model','請指定 model ID。');
    const p=this.config.models.get(id);if(!p)throw new ModelError(404,'unknown-model','模型未設定：'+id);return p;
  }
  status(){return {state:this.disposed?'closed':'ready',models:[...this.config.models.values()].map(p=>{
    const e=this.entries.get(p.id);return {id:p.id,mode:p.mode,nCtx:p.nCtx,nParallel:p.nParallel,state:e?.state??'unloaded',
      active:e?.active??0,queued:this.waiters.filter(w=>w.p===p).length};
  })};}
  run(p,signal,task){
    if(this.disposed)return Promise.reject(new ModelError(503,'closed','Runtime closed'));
    signal=signal?AbortSignal.any([this.closed.signal,signal]):this.closed.signal;
    if(signal.aborted)return Promise.reject(signal.reason);
    if(this.waiters.length>=64)return Promise.reject(new ModelError(429,'queue-full','模型佇列已滿。'));
    return new Promise((resolve,reject)=>{
      const w={p,signal,task,resolve,reject,abort:()=>{const i=this.waiters.indexOf(w);if(i>=0)this.waiters.splice(i,1);reject(signal.reason);this.drain();}};
      signal?.addEventListener('abort',w.abort,{once:true});this.waiters.push(w);this.drain();
    });
  }
  drain(){
    if(this.disposed)return;
    for(const w of [...this.waiters]){
      let e=this.entries.get(w.p.id);
      if(!e&&this.entries.size>=this.config.maxResidentModels){
        const victims=[...this.entries.values()];
        if(!victims.some(x=>x.state==='closing')){
          const idle=victims.filter(x=>!x.active&&x.state==='ready').sort((a,b)=>a.last-b.last)[0];
          if(idle)this.close(idle);
        }
        continue;
      }
      // A hot model must not perpetually refill its slots while an older request
      // waits for a worker. Let active work drain; never interrupt it.
      if(e && this.entries.size>=this.config.maxResidentModels &&
        this.waiters.slice(0,this.waiters.indexOf(w)).some(earlier=>!this.entries.has(earlier.p.id)))continue;
      if(!e){
        e={p:w.p,active:0,state:'loading',last:0};this.entries.set(w.p.id,e);
        e.ready=Promise.resolve().then(()=>this.factory(e.p)).then(engine=>{e.engine=engine;e.state='ready';return engine;},
          err=>{e.state='failed';throw err;});
      }
      if(e.state==='closing'||e.state==='failed'||e.active>=e.p.nParallel)continue;
      e.active++;clearTimeout(e.timer);this.waiters.splice(this.waiters.indexOf(w),1);
      // Leave the listener until completion so cancellation while loading settles
      // this caller immediately. Its reserved slot isn't recycled until task exit.
      e.ready.then(engine=>{w.signal?.throwIfAborted();return w.task(engine,w.signal);}).then(v=>{w.signal?.throwIfAborted();return v;})
        .then(w.resolve,w.reject).finally(()=>{
          w.signal?.removeEventListener('abort',w.abort);e.last=Date.now();e.active--;
          if(!e.active){
            if(this.disposed||e.state==='failed')this.close(e);
            else{e.timer=setTimeout(()=>this.close(e),this.config.idleSeconds*1000);e.timer.unref?.();}
          }
          this.drain();
        });
    }
  }
  close(e){if(e.active||e.state==='closing')return;e.state='closing';clearTimeout(e.timer);
    Promise.resolve().then(()=>e.engine?.exit()).catch(err=>console.warn('wllama exit:',err)).finally(()=>{this.entries.delete(e.p.id);this.drain();});}
  dispose(){this.disposed=true;this.closed.abort(new ModelError(503,'closed','Runtime closed'));for(const w of this.waiters.splice(0)){w.signal?.removeEventListener('abort',w.abort);w.reject(new ModelError(503,'closed','Runtime closed'));}
    for(const e of this.entries.values())this.close(e);}
}
