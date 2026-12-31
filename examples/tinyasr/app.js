// A narrowly scoped workspace plugin. It never opens the microphone. Only a clip
// explicitly passed by the selected speech provider enters the package worker.
const MAX_SAMPLES = 20 * 16000;
const MAX_B64 = 4 * Math.ceil((MAX_SAMPLES * 2 + 4096) / 3);
let worker, idle, pending;

// A path comes only from owner launch config, never from per-invocation arguments.
function assetSpec(path,ext) {
  if(typeof path!=='string'||!path||path.length>1024||/[\\?#%:\u0000-\u001f]/u.test(path)||!(path.endsWith(ext)||path.endsWith(ext+'.gz')))throw Error('TinyASR: expected a local '+ext+' or '+ext+'.gz path.');
  const workspace=path.startsWith('/workspace/');
  if((workspace?path.slice(11):path).split('/').some(p=>!p||p==='.'||p==='..'))throw Error('TinyASR: invalid asset path.');
  return {workspace,path};
}
function selection(tag,cfg=globalThis.wasmAgentLaunchConfig||{}) {
  const locale=new Intl.Locale(tag),script=locale.maximize().script;
  const lang=locale.language==='zh'&&['Hans','Hant'].includes(script)?'zh-'+script:locale.language;
  const map=cfg.languageModels??{};
  if(typeof map!=='object'||Array.isArray(map))throw Error('TinyASR: invalid languageModels.');
  const key=[locale.baseName,lang,locale.language].find(k=>Object.hasOwn(map,k)),path=key?map[key]:cfg.modelPath;
  if(!path)throw Error('TinyASR: set modelPath or a languageModels entry for '+locale.baseName+' in plugin launch settings.');
  return {lang,acoustic:assetSpec(path,'.tzf'),vad:assetSpec(cfg.vadPath||'silero_vad.onnx.gz','.onnx')};
}
async function snapshot(spec) {
  if(!spec.workspace)return {path:spec.path};
  const api=globalThis.wasmAgentWorkspaceFiles;
  if(typeof api?.open!=='function')throw Error('TinyASR: host cannot open the selected workspace file.');
  const file=await api.open(spec.path);
  if(!(file instanceof Blob))throw Error('TinyASR: workspace file is unavailable.');
  return {path:spec.path,file};
}

function pcm16(base64, type) {
  if (type !== 'audio/wav' || typeof base64 !== 'string' || !base64.length || base64.length > MAX_B64)
    throw Error('TinyASR expects a short PCM WAV recording (20 seconds maximum).');
  const s=atob(base64);
  const b=Uint8Array.from(s,c=>c.charCodeAt(0)), d=new DataView(b.buffer);
  const tag=i=>String.fromCharCode(...b.subarray(i,i+4));
  if(b.length<44 || tag(0)!=='RIFF' || tag(8)!=='WAVE' || d.getUint32(4,true)!==b.length-8)
    throw Error('Invalid RIFF/WAVE.');
  let fmt=false, data;
  for(let p=12;p<b.length;) {
    if(p+8>b.length) throw Error('Invalid WAV chunk header.');
    const id=tag(p), n=d.getUint32(p+4,true), off=p+8;
    if(n>b.length-off) throw Error('Invalid WAV chunk size.');
    if(id==='fmt ') {
      if(fmt || n<16 || d.getUint16(off,true)!==1 || d.getUint16(off+2,true)!==1 ||
        d.getUint32(off+4,true)!==16000 || d.getUint32(off+8,true)!==32000 ||
        d.getUint16(off+12,true)!==2 || d.getUint16(off+14,true)!==16)
        throw Error('Expected mono PCM16 WAV at 16 kHz.');
      fmt=true;
    }
    if(id==='data') {
      if(data || !n || n%2 || n/2>MAX_SAMPLES) throw Error('Invalid or oversized WAV data.');
      data=[off,n/2];
    }
    p=off+n+(n%2);
    if(p>b.length) throw Error('Invalid WAV padding.');
  }
  if(!fmt || !data) throw Error('Missing WAV format or samples.');
  const out=new Float32Array(data[1]);
  for(let i=0;i<out.length;i++) out[i]=d.getInt16(data[0]+i*2,true)/32768;
  return out;
}

function stop() {
  clearTimeout(idle);
  worker?.terminate(); worker=undefined;
}

async function transcribe(audioBase64,mimeType,language) {
  if(pending) throw Error('TinyASR is busy.');
  const {lang,acoustic,vad}=selection(language),pcm=pcm16(audioBase64,mimeType);
  pending=true; clearTimeout(idle);
  try {
    const [pack,detector]=await Promise.all([snapshot(acoustic),snapshot(vad)]);
    worker??=new Worker('./worker.js',{type:'module'});
    const result=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('TinyASR inference timed out.')),90000);
      worker.onerror=e=>{clearTimeout(timer);reject(Error(e.message||'TinyASR worker failed.'));};
      worker.onmessage=({data})=>{clearTimeout(timer);data.error?reject(Error(data.error)):resolve(data.result);};
      try {worker.postMessage({pcm,pack,detector,lang},[pcm.buffer]);}
      catch(error){clearTimeout(timer);reject(error);}
    });
    idle=setTimeout(stop,60000);return result;
  }catch(error){stop();throw error;}
  finally{pending=false;}
}
globalThis.tinyasr={transcribe};
