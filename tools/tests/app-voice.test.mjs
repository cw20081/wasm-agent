import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {once} from 'node:events';
import {MessageChannel} from 'node:worker_threads';
import {appVoiceScript,voiceRequest} from '../../app/src-web/app-voice.mjs';
const token='unique-frame-id';
const data={type:'app-voice-v1',token,op:'stt',lang:'en-US'};
test('host accepts only the current binding and supported inputs (no provider options)',()=>{
  assert.deepEqual(voiceRequest(data,token),{op:'stt',lang:'en-US',text:undefined});
  for (const extra of [{token:'old-frame'},{op:'record'},{lang:42},{lang:'en US'},{url:'https://invalid.example'},{provider:'custom'},{audio:'abc'},{text:'stt ignores no alternate data'}])
    assert.equal(voiceRequest({...data,...extra},token),null);
  assert.equal(voiceRequest({...data,op:'tts',text:'x'.repeat(4097)},token),null);
  assert.equal(voiceRequest({...data,op:'tts',text:'  '},token),null);
  assert.equal(voiceRequest({...data,op:'tts',text:'Hello there!'},token).text,'Hello there!');
});
function harness(wrapped){
  let calls=[], pagehide;
  const makeHost=tag=>({postMessage:(data,origin,[port])=>calls.push({tag,data,origin,port})});
  const parent={...makeHost('parent'),parent:makeHost('grandparent')};
  const window={addEventListener:(kind,fn)=>{if(kind==='pagehide')pagehide=fn;}};
  const js=appVoiceScript(wrapped,token).slice('<script>'.length,-'</script>'.length);
  vm.runInNewContext(js,{window,parent,MessageChannel,DOMException,setTimeout,clearTimeout});
  return {api:window.wasmAgentVoice,calls,pagehide};
}
for(const wrapped of [false,true]){
  test('serialized App SDK routes operations and finishes capture (wrapped='+wrapped+')',async()=>{
    const {api,calls}=harness(wrapped);
    const capture=api.listen({lang:'en-US'});
    const {tag,port,data:sent}=calls[0];
    assert.deepEqual(JSON.parse(JSON.stringify(sent)),data);assert.equal(tag,wrapped?'grandparent':'parent');
    await assert.rejects(api.speak('busy'),{name:'InvalidStateError'});
    const finished=once(port,'message');api.stopListening();assert.deepEqual(await finished,['finish']);
    port.postMessage({text:'hello'});assert.equal(await capture,'hello');port.close();
    const playback=api.speak('great',{lang:'en-US',endpoint:'ignored'});
    assert.deepEqual(Object.keys(calls[1].data).sort(),['lang','op','text','token','type']);
    calls[1].port.postMessage({});assert.equal(await playback,undefined);calls[1].port.close();
  });
}
test('AbortSignal/pagehide discard an in-flight operation, host denial propagates',async()=>{
  const {api,calls,pagehide}=harness(true);const abort=new AbortController();
  const pending=api.listen({signal:abort.signal}), cancel=once(calls[0].port,'message');
  abort.abort();
  await assert.rejects(pending,{name:'AbortError'});assert.deepEqual(await cancel,['cancel']);calls[0].port.close();
  const denied=api.speak('test');calls[1].port.postMessage({error:'NotAllowedError'});await assert.rejects(denied,{name:'NotAllowedError'});calls[1].port.close();
  const pending2=api.listen();pagehide();await assert.rejects(pending2,{name:'AbortError'});calls[2].port.close();
});
test('session playback is bound to the unlocked client, pinned run and route, and can be revoked',async()=>{
  const {playbackGrant}=await import('../../app/src-web/app-voice.mjs');
  const client={},scope='pinned-v1/run-A';
  assert.equal(playbackGrant(client,null,'route',true,'allow'),false);
  assert.equal(playbackGrant(client,scope,'route',true,'allow'),true);
  assert.equal(playbackGrant({},scope,'route',true),false);
  assert.equal(playbackGrant(client,'pinned-v1/run-B','route',true),false);
  assert.equal(playbackGrant(client,scope,'route',true),true);
  assert.equal(playbackGrant(client,scope,'new-route',true),false);
  assert.equal(playbackGrant(client,scope,'route',true),false);
  playbackGrant(client,scope,'route',true,'allow');
  assert.equal(playbackGrant(client,scope,'route',false),false);
  playbackGrant(client,scope,'route',true,'allow');
  assert.equal(playbackGrant(client,scope,'route',true,'revoke'),false);
  assert.equal(playbackGrant(client,scope,'route',true),false);
});
