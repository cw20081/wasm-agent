// A narrowly scoped workspace plugin. It never opens the microphone. Only a clip
// explicitly passed by the selected speech provider enters the package worker.
const MAX_SAMPLES = 20 * 16000;
const MAX_B64 = 4 * Math.ceil((MAX_SAMPLES * 2 + 4096) / 3);
let worker, idle, pending;

function languagePack(tag) {
  const locale = new Intl.Locale(tag);
  if (locale.language === 'zh') {
    const script = locale.maximize().script;
    if (script === 'Hans' || script === 'Hant') return ['zh', 'zh-' + script];
  }
  if (['en','es','it','pt'].includes(locale.language)) return ['en-es-it-pt', locale.language];
  throw Error('TinyASR: language is not supported by this package: ' + locale.baseName);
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
  const [pack,lang]=languagePack(language), pcm=pcm16(audioBase64,mimeType);
  clearTimeout(idle);
  worker ??= new Worker('./worker.js',{type:'module'});
  return new Promise((resolve,reject)=>{
    pending=true;
    const finish=(error,result)=>{
      clearTimeout(timer); pending=false;
      if(error) { stop(); reject(error); }
      else { idle=setTimeout(stop,60000); resolve(result); }
    };
    const timer=setTimeout(()=>finish(Error('TinyASR inference timed out.')),90000);
    worker.onerror=e=>finish(Error(e.message || 'TinyASR worker failed.'));
    worker.onmessage=({data})=>data.error ? finish(Error(data.error)) : finish(null,data.result);
    try { worker.postMessage({pcm,pack,lang},[pcm.buffer]); }
    catch(error){ finish(error); }
  });
}
globalThis.tinyasr={transcribe};
