// Unit tests exercise the same foreground router used by the real composer
// and App bridge. No microphone, provider account, plugin installation, or
// system speech engine is required here; the browser suite covers that entry.
import test from 'node:test';
import assert from 'node:assert/strict';
import {bindVoiceCatalog,createVoiceController,stripMarkdown,voicePluginOptions} from '../../app/src-web/voice-controller.mjs';
import {audioMime,boundedBytes,pcmWav,recordWav} from '../../app/src-web/voice-audio.mjs';
const lane=(kind='browser',key='unchanged',more={})=>({kind,key,...more});
const client=(stt=lane(),tts=lane())=>({stt,tts,calls:0,voiceSettings(k){return JSON.stringify(this[k]);},
  voiceRequest(){this.calls++;throw Error('unexpected provider call');}});
const tick=()=>new Promise(r=>setImmediate(r));
test('no platform voice is reported as unsupported; no silent fallback',async()=>{
  assert.equal(stripMarkdown('# 標題\n\n**重點** [連結](https://x) `code`\n- 項目一'),'標題 重點 連結 code 項目一');
  const c=client(),api=createVoiceController(c,{});
  assert.equal(api.available('stt'),false);assert.equal(api.available('tts'),false);
  await assert.rejects(api.listen().result,/unavailable/);await assert.rejects(api.speak({text:'x'}),/unavailable/);
  assert.equal(c.calls,0);
});
test('browser default: one slot shared across controller instances; incremental final speech results only',async()=>{
  let rec;class SpeechRecognition{constructor(){rec=this;}start(){}stop(){this.onend();}}
  const c=client(),scope={SpeechRecognition},a=createVoiceController(c,scope),b=createVoiceController(c,scope);
  const task=a.listen({lang:'zh-TW'});assert.equal(rec.lang,'zh-TW');
  await assert.rejects(b.speak({text:'hello'}),/busy/);
  const r1=Object.assign([{transcript:'你好'}],{isFinal:true}),r2=Object.assign([{transcript:'世界'}],{isFinal:true});
  rec.onresult({results:[r1],resultIndex:0});rec.onresult({results:[r1,r2],resultIndex:1});task.stop();
  assert.equal(await task.result,'你好 世界');assert.equal(c.calls,0);
  const old=b.listen();old.cancel();await assert.rejects(old.result,{name:'AbortError'});assert.equal(rec.onresult,null);
});
test('browser synthesis gives real success/error callbacks and treats cancel as abort',async()=>{
  let utter;const scope={SpeechSynthesisUtterance:class{constructor(text){this.text=text;}},
    speechSynthesis:{speak(u){utter=u;},cancel(){},getVoices:()=>[{lang:'zh-TW'}]}};
  const c=client(),api=createVoiceController(c,scope),a=new AbortController();
  const p=api.speak({text:'第一句。第二句！',lang:'zh-TW'});assert.equal(utter.voice.lang,'zh-TW');
  assert.equal(utter.text,'第一句。');utter.onend();assert.equal(utter.text,'第二句！');utter.onend();await p;
  const bad=api.speak({text:'x'});utter.onerror();await assert.rejects(bad,/play_failed/);
  const stop=api.speak({text:'x',signal:a.signal});a.abort();await assert.rejects(stop,{name:'AbortError'});assert.equal(c.calls,0);
});
test('microphone cancel and early stop discard late user permission (no recording/upload)',async()=>{
  for(const action of ['abort','stop']){
    let resolveStream,stopped=0;
    const s={navigator:{mediaDevices:{getUserMedia(){return new Promise(r=>{resolveStream=r;});}}},MediaRecorder:class{constructor(){throw Error('must not start');}}};
    const ac=new AbortController(),task=recordWav(s,ac.signal);
    if(action==='abort')ac.abort();else task.stop();
    await assert.rejects(task.result,{name:'AbortError'});
    resolveStream({getTracks:()=>[{stop(){stopped++;}}]});await tick();assert.equal(stopped,1);
  }
});
test('PCM WAV is little-endian signed 16kHz mono; final encoder frame trimmed to exactly 20s',async()=>{
 const frames=320001,pcm=new Float32Array(frames);pcm[0]=1;pcm[1]=-1;
 const b=pcmWav({sampleRate:16000,length:frames,numberOfChannels:1,getChannelData:()=>pcm});
 const v=new DataView(await b.arrayBuffer());assert.equal(b.type,'audio/wav');assert.equal(v.byteLength,640044);
 assert.equal(v.getUint32(24,true),16000);assert.equal(v.getUint16(32,true),2);assert.equal(v.getUint16(34,true),16);
 assert.equal(v.getInt16(44,true),32767);assert.equal(v.getInt16(46,true),-32768);
});
test('remote/plugin routes fail closed on stale settings and disabled or updated plugins',async()=>{
 const entry={id:'speech',headless:true,enabled:true,revision:'v1',name:'Test',tools:[{name:'js_transcribe'}]};
 let rows=[entry];bindVoiceCatalog(()=>rows);
 const c=client(lane('plugin','s1',{plugin:'speech',operation:'js_transcribe',revision:'v1'}));
 const scope={navigator:{mediaDevices:{getUserMedia(){throw Error('must not capture');}}},OfflineAudioContext:class{},MediaRecorder:class{}};
 const api=createVoiceController(c,scope);assert.equal(api.available('stt'),true);assert.equal(api.route('stt').key,'s1');
 assert.throws(()=>api.listen({expectedRouteKey:'s0'}),/route_changed/);
 for(const row of [{...entry,revision:'v2'},{...entry,enabled:false}]){rows=[row];assert.equal(api.available('stt'),false);assert.throws(()=>api.listen(),/plugin_missing/);}
 assert.equal(voicePluginOptions([entry],'tts').length,0);assert.equal(c.calls,0);
});
test('bounded response consumes streams up to limit, cancels errors, never returns HTTP error body',async()=>{
 let cancels=0;const r=()=>new ReadableStream({start(c){c.enqueue(new Uint8Array(10));},cancel(){cancels++;}});
 for(const [opts,error] of [[{status:403},'provider_failed'],[{headers:{'Content-Length':'1000'}},'audio_limit'],[{},'audio_limit']])
   await assert.rejects(boundedBytes(new Response(r(),opts),5,new AbortController().signal),new RegExp(error));
 assert.equal(cancels,3);assert.equal(audioMime('text/html'),false);assert.equal(audioMime('audio/wav'),true);
 assert.deepEqual(await boundedBytes(new Response('ok'),2,new AbortController().signal),new Uint8Array([111,107]));
});
test('explicit lesson language overrides the configured voice default; chat can use English in a Chinese UI',async()=>{
  const langs=[];
  class Rec { start(){langs.push(this.lang);const r=Object.assign([{transcript:'hi'}],{isFinal:true});this.onresult({results:[r]});this.onend();} }
  const c=client(lane('browser','s',{language:'en-US'}),lane('browser','t',{language:'en-US'}));
  let synthesized;
  const scope={SpeechRecognition:Rec,SpeechSynthesisUtterance:class{},
    speechSynthesis:{speak(u){synthesized=u.lang;u.onend();},cancel(){}},
    document:{documentElement:{lang:'zh-Hant'}}};
  const api=createVoiceController(c,scope);
  await api.listen({fallbackLang:'zh-TW'}).result;
  await api.listen({lang:'es-ES'}).result;
  c.stt=lane();await api.listen({fallbackLang:'zh-TW'}).result;
  assert.deepEqual(langs,['en-US','es-ES','zh-TW']);
  await api.speak({text:'hello',fallbackLang:'zh-TW'});assert.equal(synthesized,'en-US');
  await api.speak({text:'hola',lang:'es-ES'});assert.equal(synthesized,'es-ES');
});
test('explicit companion routing requires guest binary support and native identity, even on localhost',()=>{
  const cfg=lane('remote','r',{transport:'extension',endpoint:'http://localhost/stt',model:'speech'});
  const c=client(cfg),scope={OfflineAudioContext:class{},MediaRecorder:class{},
    navigator:{mediaDevices:{getUserMedia(){}}},wasmAgentCompanions:{extensionGuestHttp:true,extensionStatus:'outdated'}};
  const api=createVoiceController(c,scope);
  assert.equal(api.available('stt'),false);
  scope.wasmAgentCompanions.extensionStatus='native';assert.equal(api.available('stt'),true);
  scope.wasmAgentCompanions.extensionGuestHttp=false;assert.equal(api.available('stt'),false);
  assert.equal(c.calls,0);
});
