import {debugLog} from './debug-log.mjs';
// Shared, trusted foreground host only. Guests get operations, never this
// controller, the BrowserClient, a URL, or a general-purpose plugin call.
import {recognitionCtor,synthesisSupported,stripMarkdown} from './voice.js';
import {audioMime,boundedBytes,fromAudioResult,playCustom,recordSupported,recordWav,toBase64} from './voice-audio.mjs';

const sessions=new WeakMap(),lanes=new Set(['stt','tts']);
let installed=()=>[];
export function bindVoiceCatalog(provider){installed=provider;}
const fail=k=>Error('ui.voice.'+k);
const abortErr=()=>new DOMException('Cancelled','AbortError');
const checkLang=s=>{
  if(typeof s!=='string' || s.length>48)throw fail('invalid');
  try{return Intl.getCanonicalLocales(s)[0] || 'en-US';}catch{throw fail('invalid');}
};
export function voiceTransportAvailable(transport,state){
  return !transport || transport==='direct' ||
    (['extension','userscript'].includes(transport) && state?.[transport+'Status']==='native' && !!state[transport+'GuestHttp']);
}
export function voicePluginOptions(rows,lane) {
  const name=lane==='stt'?'transcribe':'synthesize';
  return rows.filter(p=>p.enabled && !p.builtin && (p.headless || p.interface?.profile==='pointer-length'))
    .flatMap(p=>(p.tools||[]).filter(t=>t.name===name||t.name==='js_'+name).map(t=>({
      plugin:p.id,revision:p.revision,operation:t.name,pointer:p.interface?.profile==='pointer-length',
      label:p.name+' · '+t.name,
    })));
}
function selected(config,lane){
  const entry=voicePluginOptions(installed(),lane).find(p=>p.plugin===config.plugin&&
    p.operation===config.operation && p.revision===config.revision);
  if(!entry)throw fail('plugin_missing');return entry;
}
function settings(client,lane){
  if(!client||!lanes.has(lane))throw fail('unavailable');
  const cfg=JSON.parse(client.voiceSettings(lane));
  if(!['browser','remote','plugin'].includes(cfg.kind)||!cfg.key)throw fail('invalid');
  return cfg;
}
function checkRoute(client,lane,expected){
  const cfg=settings(client,lane);if(expected!=null && cfg.key!==expected)throw fail('route_changed');
  if(cfg.kind==='plugin')selected(cfg,lane);return cfg;
}
function describe(cfg){
  return {kind:cfg.kind,key:cfg.key,label:cfg.kind==='remote'?
    new URL(cfg.endpoint).origin+' · '+cfg.model+' · '+(cfg.transport||'direct'):
    cfg.kind==='plugin'?cfg.plugin+' · '+cfg.operation:'Browser API'};
}
// Concurrent chat/App actions never cancel or hijack each other's turn.
function reserve(client,external) {
  external?.throwIfAborted();
  if(sessions.has(client))throw fail('busy');
  const controller=new AbortController(),signal=controller.signal;
  const abort=()=>controller.abort(abortErr());
  sessions.set(client,controller);external?.addEventListener('abort',abort,{once:true});
  const timer=setTimeout(()=>controller.abort(fail('timeout')),180000);
  function release(){clearTimeout(timer);external?.removeEventListener('abort',abort);
    if(sessions.get(client)===controller)sessions.delete(client);}
  return {signal,abort,run(work){
    // Permission may remain pending indefinitely. Reject promptly even if an
    // underlying platform promise ignores abort. Its late stream is discarded.
    let listener;
    const aborted=new Promise((_,reject)=>{listener=()=>reject(signal.reason||abortErr());
      signal.addEventListener('abort',listener,{once:true});if(signal.aborted)listener();});
    let p;try{p=Promise.resolve(work());}catch(e){p=Promise.reject(e);}
    return Promise.race([p,aborted]).finally(()=>{signal.removeEventListener('abort',listener);release();});
  }};
}

function nativeListen(scope,lang,signal){
  const Ctor=recognitionCtor(scope);if(!Ctor)throw fail('unavailable');
  const r=new Ctor();r.lang=lang;r.continuous=false;r.interimResults=false;
  const pieces=[];let settled=false;
  let done;
  const result=new Promise((resolve,reject)=>{done=(e,text)=>{
    if(settled)return;settled=true;signal.removeEventListener('abort',cancel);
    r.onresult=r.onerror=r.onend=null;e?reject(e):resolve(text);
  };});
  const cancel=()=>{done(abortErr());try{r.abort?r.abort():r.stop();}catch{}};
  signal.addEventListener('abort',cancel,{once:true});
  r.onresult=e=>{for(let i=e.resultIndex??0;i<e.results.length;i++){
    if(e.results[i].isFinal){const v=String(e.results[i][0]?.transcript||'');
      if(v.length>32768 || pieces.join('').length+v.length>32768){done(fail('audio_limit'));try{r.abort();}catch{};return;}
      pieces.push(v);}
  }};
  r.onerror=e=>done(fail(e.error==='not-allowed'?'mic_denied':e.error==='no-speech'?'audio_empty':'recognition_error'));
  r.onend=()=>{const text=pieces.join(' ').trim();done(text?null:fail('audio_empty'),text);};
  try{r.start();}catch(e){done(e);}
  return {result,stop(){try{if(!settled)r.stop();}catch{}}};
}
function nativeSpeak(scope,text,lang,signal){
  if(!synthesisSupported(scope))throw fail('unavailable');
  return new Promise((resolve,reject)=>{
    let pos=0,settled=false;
    const pieces=text.match(/[^。！？.!?\n]{1,180}[。！？.!?]?|[。！？.!?]+/gu)||[text];
    const synth=scope.speechSynthesis;
    const finish=e=>{if(settled)return;settled=true;signal.removeEventListener('abort',cancel);
      e?reject(e):resolve();};
    const cancel=()=>{finish(abortErr());synth.cancel();};
    const next=()=>{
      if(settled||signal.aborted)return;
      if(pos>=pieces.length){finish();return;}
      try{const utterance=new scope.SpeechSynthesisUtterance(pieces[pos++]);utterance.lang=lang;
        const v=synth.getVoices?.().find(x=>x.lang?.toLowerCase()===lang.toLowerCase());
        if(v)utterance.voice=v;utterance.onend=next;utterance.onerror=()=>finish(fail('play_failed'));
        synth.speak(utterance);
      }catch{finish(fail('play_failed'));}
    };
    signal.addEventListener('abort',cancel,{once:true});next();
  });
}
async function pluginCall(scope,cfg,lane,input,signal){
  const p=selected(cfg,lane);signal.throwIfAborted();
  const name='wasm_ui_'+p.plugin+'__'+p.operation;
  const raw=await scope.wasmAgentUiTools(JSON.stringify({action:'call',name,revision:p.revision,
    arguments:p.pointer?{input:JSON.stringify(input)}:input}),signal);
  signal.throwIfAborted();
  const decoded=JSON.parse(raw);
  return p.pointer?JSON.parse(decoded):decoded;
}
export function createVoiceController(client,scope=globalThis) {
  const defaultLang=scope.document?.documentElement?.lang||scope.navigator?.language||'en-US';
  return {
    route(lane){return describe(settings(client,lane));},
    available(lane){try{
      const cfg=checkRoute(client,lane);
      if(cfg.kind==='remote'&&!voiceTransportAvailable(cfg.transport,scope.wasmAgentCompanions))return false;
      return cfg.kind==='browser'?(lane==='stt'?!!recognitionCtor(scope):synthesisSupported(scope)):
        lane==='stt'?recordSupported(scope):typeof scope.Audio==='function';
    }catch{return false;}},
    listen({lang,fallbackLang=defaultLang,signal,expectedRouteKey,onProcessing}={}){
      const cfg=checkRoute(client,'stt',expectedRouteKey);lang=checkLang(lang || cfg.language || fallbackLang);
      const slot=reserve(client,signal);
      let session;
      const finish=debugLog.hostScope('stt',undefined,null,slot.signal);
      const result=slot.run(async()=>{
        session=cfg.kind==='browser'?nativeListen(scope,lang,slot.signal):recordWav(scope,slot.signal);
        const value=await session.result;slot.signal.throwIfAborted();
        checkRoute(client,'stt',cfg.key);
        if(cfg.kind==='browser')return value;
        onProcessing?.();let output;
        if(cfg.kind==='remote'){
          const res=await client.voiceRequest('stt',cfg.key,value,lang,slot.signal);
          const bytes=await boundedBytes(res,128*1024,slot.signal);output=JSON.parse(new TextDecoder().decode(bytes));
        }else{
          const audioBase64=toBase64(new Uint8Array(await value.arrayBuffer()));
          slot.signal.throwIfAborted();checkRoute(client,'stt',cfg.key);
          output=await pluginCall(scope,cfg,'stt',{audioBase64,mimeType:'audio/wav',language:lang},slot.signal);
        }
        slot.signal.throwIfAborted();checkRoute(client,'stt',cfg.key);
        if(typeof output?.text!=='string'||!output.text.trim()||output.text.length>32768)throw fail('invalid_result');
        return output.text.trim();
      }).then(value=>{finish();return value;},error=>{finish(error?.name==='AbortError'?'cancelled':'failed');throw error;});
      return {result,stop:()=>session?.stop(),cancel:slot.abort};
    },
    async speak({text,lang,fallbackLang=defaultLang,signal,expectedRouteKey}={}){
      const cfg=checkRoute(client,'tts',expectedRouteKey);lang=checkLang(lang || cfg.language || fallbackLang);
      if(typeof text!=='string'||!text.trim()||text.length>(cfg.kind==='browser'?32768:4096))throw fail('text_limit');
      const slot=reserve(client,signal);
      const finish=debugLog.hostScope('tts',undefined,null,slot.signal);
      await slot.run(()=>cfg.kind==='browser'?nativeSpeak(scope,text,lang,slot.signal):
        playCustom(scope,slot.signal,async()=>{
          checkRoute(client,'tts',cfg.key);
          let bytes,mime;
          if(cfg.kind==='remote'){
            const res=await client.voiceRequest('tts',cfg.key,text,lang,slot.signal);
            if(!res.ok||!audioMime(res.headers.get('Content-Type'))){await res.body?.cancel().catch(()=>{});throw fail('provider_failed');}
            mime=res.headers.get('Content-Type');bytes=await boundedBytes(res,8*1024*1024,slot.signal);
          }else{const output=await pluginCall(scope,cfg,'tts',{text,language:lang},slot.signal);bytes=fromAudioResult(output);mime=output.mimeType;}
          slot.signal.throwIfAborted();checkRoute(client,'tts',cfg.key);return new Blob([bytes],{type:mime});
        })).then(()=>finish(),error=>{finish(error?.name==='AbortError'?'cancelled':'failed');throw error;});
    },
  };
}
export {stripMarkdown};
