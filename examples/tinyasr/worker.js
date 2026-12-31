// Runs only the pinned, single-threaded upstream WASM with one clock import.
// Relative fetches read SHA-256-verified package assets, not remote hosts.
const MIB=1024*1024;
let x, active, model;
const memory=()=>new Uint8Array(x.memory.buffer);
const put=b=>{ const p=x.tinyasr_alloc(b.byteLength); memory().set(b,p); return [p,b.byteLength]; };
const free=a=>x.tinyasr_dealloc(...a);
const str=p=>{ const m=memory(), e=m.indexOf(0,p); if(!p||e<0) throw Error('Invalid TinyASR result.');
  return new TextDecoder().decode(m.subarray(p,e)); };

// The native ABI needs a single destination allocation. Read bounded gzip
// ISIZE, then verify the true length while copying directly to WASM memory.
async function loadBytes(spec,cap) {
  let blob=spec.file;
  if(!blob){
    if(spec.path.startsWith('/')||spec.path.includes(':'))throw Error('Invalid package asset.');
    const r=await fetch('./'+spec.path);if(!r.ok)throw Error('TinyASR asset not installed: '+spec.path);
    blob=await r.blob();
  }
  if(!(blob instanceof Blob)||!blob.size||blob.size>cap)throw Error('Invalid/oversize TinyASR file.');
  const gz=spec.path.endsWith('.gz');
  if(gz&&blob.size<18)throw Error('Invalid gzip file.');
  const n=gz?new DataView(await blob.slice(-4).arrayBuffer()).getUint32(0,true):blob.size;
  if(!n||n>cap)throw Error('Invalid/oversize TinyASR decoded length.');
  const src=blob.stream(),reader=(gz?src.pipeThrough(new DecompressionStream('gzip')):src).getReader();
  const dst=[x.tinyasr_alloc(n),n]; let len=0;
  try {
    for (;;) {
      const {value,done}=await reader.read(); if(done) break;
      if(value.byteLength>n-len) throw Error('Invalid inflated TinyASR asset length.');
      memory().set(value,dst[0]+len); len+=value.byteLength;
    }
    if(len!==n) throw Error('Incomplete TinyASR asset.');
    return dst;
  } catch(error){ free(dst); await reader.cancel().catch(()=>{}); throw error; }
  finally { reader.releaseLock(); }
}

async function load(pack,detector) {
  const key=JSON.stringify([pack,detector].map(s=>[s.path,s.file?.size,s.file?.lastModified]));
  if(active===key&&model)return;
  if(!x) {
    const r=await fetch('./tinyasr.wasm'); if(!r.ok) throw Error('TinyASR WASM is not installed.');
    const {instance}=await WebAssembly.instantiate(await r.arrayBuffer(),{env:{now:()=>performance.now()/1000}});
    x=instance.exports;
  }
  if(model){ x.tinyasr_free(model); model=0; active=null; }
  let a,v; const err=[x.tinyasr_alloc(512),512]; memory()[err[0]]=0;
  try {
    a=await loadBytes(pack,192*MIB); v=await loadBytes(detector,16*MIB);
    model=x.tinyasr_load(...a,...v,...err); if(!model) throw Error(str(err[0]) || 'TinyASR model failed to load.');
    active=key;
  } finally { if(a)free(a); if(v)free(v); free(err); }
}

async function transcribe({pcm,pack,detector,lang}) {
  if(!(pcm instanceof Float32Array) || !pcm.length || pcm.length>320000) throw Error('Invalid TinyASR PCM.');
  await load(pack,detector);
  const l=put(new TextEncoder().encode(lang+'\0')), err=[x.tinyasr_alloc(512),512];
  memory()[err[0]]=0;
  let f=0; const words=[];
  try {
    f=x.tinyasr_file_new(model,l[0],1,...err); if(!f) throw Error(str(err[0]) || 'Unsupported TinyASR locale.');
    const drain=()=>{ let p; while((p=x.tinyasr_file_next(f))) words.push(...JSON.parse(str(p))); };
    for(let off=0;off<pcm.length;off+=80000){
      const chunk=pcm.subarray(off,off+80000), p=put(new Uint8Array(chunk.buffer,chunk.byteOffset,chunk.byteLength));
      try { x.tinyasr_file_push(f,p[0],chunk.length); } finally { free(p); }
      drain();
    }
    x.tinyasr_file_finish(f); drain();
    // Respect upstream token joining (e.g. Chinese characters) while keeping
    // only the public timing fields in the strict plugin output schema.
    let text='';
    for(const w of words){
      if(typeof w.text!=='string')throw Error('Invalid TinyASR word.');
      if(w.text==='\n'||w.text==='\n\n'){text+=w.text;continue;}
      text+=(text && !w.join && !text.endsWith('\n')?' ':'')+w.text;
    }
    return {text:text.trim(),language:lang,words:words.filter(w=>Number.isFinite(w.start)&&Number.isFinite(w.end))
      .map(({text,start,end})=>({text,start,end}))};
  } finally { if(f)x.tinyasr_file_free(f); free(l); free(err); }
}
self.onmessage=async ({data})=>{
  try { self.postMessage({result:await transcribe(data)}); }
  catch(error){ self.postMessage({error:String(error?.message || error)}); }
};
