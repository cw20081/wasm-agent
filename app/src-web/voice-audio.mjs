// Microphone input is ephemeral. MediaRecorder captures the browser's native
// format; decoding before dispatch gives every custom backend the same WAV.
const RATE=16000, SECONDS=20, MAX_CAPTURE=4*1024*1024;
const fail=key=>Error('ui.voice.'+key);
const abortError=()=>new DOMException('Cancelled','AbortError');
export function recordSupported(s) {
  return !!(s.navigator?.mediaDevices?.getUserMedia && s.MediaRecorder &&
    (s.OfflineAudioContext || s.webkitOfflineAudioContext));
}
export function pcmWav(buffer) {
  if(buffer.sampleRate!==RATE || !buffer.length || buffer.length>RATE*(SECONDS+2) ||
      buffer.numberOfChannels<1 || buffer.numberOfChannels>8)throw fail('audio_invalid');
  const frames=Math.min(buffer.length,RATE*SECONDS); // discard encoder tail at capture limit
  const size=frames*2, bytes=new Uint8Array(44+size), v=new DataView(bytes.buffer);
  for(const [pos,str] of [[0,'RIFF'],[8,'WAVEfmt '],[36,'data']])
    for(let i=0;i<str.length;i++)bytes[pos+i]=str.charCodeAt(i);
  v.setUint32(4,36+size,true);v.setUint32(16,16,true);v.setUint16(20,1,true);
  v.setUint16(22,1,true);v.setUint32(24,RATE,true);v.setUint32(28,RATE*2,true);
  v.setUint16(32,2,true);v.setUint16(34,16,true);v.setUint32(40,size,true);
  const channels=Array.from({length:buffer.numberOfChannels},(_,i)=>buffer.getChannelData(i));
  for(let i=0;i<frames;i++){
    const sample=Math.max(-1,Math.min(1,channels.reduce((n,ch)=>n+ch[i],0)/channels.length));
    v.setInt16(44+i*2,Math.round(sample*(sample<0?32768:32767)),true);
  }
  return new Blob([bytes],{type:'audio/wav'});
}
export function recordWav(s,signal) {
  let stream,recorder,timer,stopRequested=false,settled=false,finish,parts=[],size=0;
  const tracks=()=>stream?.getTracks().forEach(track=>track.stop());
  const cleanup=()=>{clearTimeout(timer);signal.removeEventListener('abort',abort);tracks();};
  const result=new Promise((resolve,reject)=>{finish=(error,value)=>{
    if(settled)return;settled=true;cleanup();parts=[];error?reject(error):resolve(value);
  };});
  const stop=()=>{stopRequested=true;if(!recorder)finish(abortError());else if(recorder.state==='recording')recorder.stop();};
  const abort=()=>{finish(abortError());try{stop();}catch{}};
  if(signal.aborted){abort();return {result,stop};}
  signal.addEventListener('abort',abort,{once:true});
  (async()=>{
    stream=await s.navigator.mediaDevices.getUserMedia({audio:{channelCount:1},video:false});
    if(settled||signal.aborted||stopRequested){tracks();finish(abortError());return;}
    const mime=['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus']
      .find(type=>s.MediaRecorder.isTypeSupported?.(type));
    recorder=new s.MediaRecorder(stream,mime?{mimeType:mime}:undefined);
    recorder.ondataavailable=e=>{
      if(settled || !e.data?.size)return;
      size+=e.data.size;
      if(size>MAX_CAPTURE){finish(fail('audio_limit'));try{stop();}catch{}}
      else parts.push(e.data);
    };
    recorder.onerror=()=>finish(fail('audio_invalid'));
    recorder.onstop=async()=>{
      tracks();clearTimeout(timer);if(settled)return;
      try {
        if(!size)throw fail('audio_empty');
        const file=new Blob(parts,{type:recorder.mimeType});parts=[];
        const ctx=new (s.OfflineAudioContext||s.webkitOfflineAudioContext)(1,1,RATE);
        const data=await ctx.decodeAudioData(await file.arrayBuffer());
        signal.throwIfAborted();finish(null,pcmWav(data));
      } catch(e){finish(e);}
    };
    recorder.start(250);
    timer=setTimeout(stop,SECONDS*1000);
  })().catch(e=>finish(e));
  return {result,stop};
}

export async function boundedBytes(response,max,signal) {
  if(!response?.ok || !response.body){await response?.body?.cancel().catch(()=>{});throw fail('provider_failed');}
  if(Number(response.headers.get('Content-Length'))>max){await response.body.cancel().catch(()=>{});throw fail('audio_limit');}
  const reader=response.body.getReader(),chunks=[];let n=0,done=false;
  try {
    for(;;){signal.throwIfAborted();const r=await reader.read();if(r.done){done=true;break;}
      n+=r.value.byteLength;if(n>max)throw fail('audio_limit');chunks.push(r.value);}
  }finally{if(!done)await reader.cancel().catch(()=>{});reader.releaseLock();}
  if(!n)throw fail('audio_empty');
  const all=new Uint8Array(n);let at=0;for(const ch of chunks){all.set(ch,at);at+=ch.length;}
  return all;
}
export function toBase64(bytes) {
  if(bytes.toBase64)return bytes.toBase64();
  let s='';for(let i=0;i<bytes.length;i+=8192)s+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(s);
}
export function audioMime(mime) {
  return /^audio\/(?:mpeg|mp3|mp4|aac|wav|wave|x-wav|ogg|opus|webm|flac)(?:\s*;|$)/i.test(mime||'');
}
export function fromAudioResult(result) {
  if(!audioMime(result?.mimeType)||typeof result.audioBase64!=='string'||
      !result.audioBase64.length||result.audioBase64.length>8*1024*1024)throw fail('audio_invalid');
  try{return Uint8Array.from(atob(result.audioBase64),c=>c.charCodeAt(0));}
  catch{throw fail('audio_invalid');}
}
// Use the browser's streaming media decoder, not decodeAudioData on arbitrary
// compressed output. Enforce both byte and playback budgets. A very short
// silent PCM data URI primes the *same* element during the initiating click.
export async function playCustom(s,signal,getBlob) {
  if(typeof s.Audio!=='function')throw fail('unavailable');
  const player=new s.Audio();player.preload='auto';
  let url,cleanupPlayback=()=>{};
  const halt=()=>{player.pause();player.removeAttribute('src');player.load();
    if(url){s.URL.revokeObjectURL(url);url=null;}};
  signal.addEventListener('abort',halt,{once:true});
  try{
    signal.throwIfAborted();
    player.src='data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQIAAAAAAA==';
    await player.play();player.pause();signal.throwIfAborted();
    const blob=await getBlob();signal.throwIfAborted();
    url=s.URL.createObjectURL(blob);player.src=url;
    await new Promise((resolve,reject)=>{
      const finish=e=>{cleanupPlayback();e?reject(e):resolve();};
      const metadata=()=>{if(Number.isFinite(player.duration)&&player.duration>150)finish(fail('audio_limit'));};
      const failed=()=>finish(fail('play_failed')),ended=()=>finish(),aborted=()=>finish(abortError());
      const timer=setTimeout(()=>finish(fail('timeout')),150000);
      cleanupPlayback=()=>{clearTimeout(timer);player.removeEventListener('loadedmetadata',metadata);
        player.removeEventListener('durationchange',metadata);player.removeEventListener('error',failed);
        player.removeEventListener('ended',ended);signal.removeEventListener('abort',aborted);};
      player.addEventListener('loadedmetadata',metadata);player.addEventListener('durationchange',metadata);
      player.addEventListener('error',failed);player.addEventListener('ended',ended);
      signal.addEventListener('abort',aborted,{once:true});player.play().catch(failed);
    });signal.throwIfAborted();
  }finally{signal.removeEventListener('abort',halt);cleanupPlayback();halt();}
}
