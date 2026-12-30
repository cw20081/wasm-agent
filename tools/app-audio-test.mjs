import assert from 'node:assert/strict';
import { audioRequest, audioScript, MAX_SECONDS, MAX_BYTES, validDuration, recordAudio } from '../app/src-web/app-audio.mjs';
import {PREVIEW_SANDBOX,PREVIEW_CSP,previewDocument} from '../app/src-web/preview.mjs';

assert.equal(PREVIEW_SANDBOX,'allow-scripts');
assert.match(PREVIEW_CSP,/connect-src 'none'/);
assert.match(previewDocument('<html></html>',audioScript('test')),/window, 'wasmAgentAudio'/);
assert.equal(MAX_SECONDS,30);
for(const bad of [0,31,-1,0.3,'2',null,Infinity,NaN]) assert(!validDuration(bad));
assert(validDuration(1));assert(validDuration(30));
const frame={contentWindow:{}};
const event={source:frame.contentWindow,origin:'null',ports:[{}],data:{type:'app-audio-record-v1',token:'private',seconds:1}};
assert(audioRequest(event,frame,'private'));
assert(!audioRequest({...event,origin:'https://host.test'},frame,'private'));
assert(!audioRequest({...event,source:{}},frame,'private'));
assert(!audioRequest({...event,ports:[]},frame,'private'));
assert(!audioRequest(event,frame,'wrong'));

let stops=0,calls=0,size=2,deny=false,held;
const stream={getTracks:()=>[{stop:()=>stops++}]};
Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:async constraints=>{
  calls++;assert.deepEqual(constraints,{audio:true,video:false});if(deny)throw Error('denied');
  if(held)await held;
  return stream;
}}}});
globalThis.MediaRecorder=class {
  state='inactive';mimeType='audio/webm';
  start(){this.state='recording';queueMicrotask(()=>this.ondataavailable({data:new Blob([new Uint8Array(size)],{type:this.mimeType})}));}
  stop(){this.state='inactive';queueMicrotask(()=>this.onstop());}
};
const sig=()=>new AbortController().signal;
await assert.rejects(recordAudio(31,{signal:sig()}),/unavailable/);
assert.equal(calls,0);
const data=await recordAudio(1,{signal:sig()});
assert.equal(data.size,2);assert.equal(data.type,'audio/webm');
assert(stops>0);
size=MAX_BYTES+1;
const before=stops;
await assert.rejects(recordAudio(1,{signal:sig()}),/too large/);assert(stops>before);
deny=true;await assert.rejects(recordAudio(1,{signal:sig()}),/denied/);deny=false;
const pending=new AbortController();let release;held=new Promise(ok=>release=ok);
const b=stops;const task=recordAudio(1,{signal:pending.signal});pending.abort();release();
await assert.rejects(task,/cancelled/);assert(stops>b);
held=null;size=2;
const active=new AbortController();const c=stops;
const activeTask=recordAudio(30,{signal:active.signal});await Promise.resolve();active.abort();
await assert.rejects(activeTask,/cancelled/);assert(stops>c);
console.log('PASS: app audio source/origin/token/port, opaque sandbox and CSP, bounds, media type, refusal and track cleanup');
