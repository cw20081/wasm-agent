import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {startupProbe, startupResult, startupLaunchAllowed} from '../../app/src-web/design-validation.mjs';

test('startup report is scoped to one opaque guest and carries no guest strings', t => {
  const previous = globalThis.location;
  globalThis.location = {origin:'https://app.test'};
  t.after(() => {
    if (previous === undefined) delete globalThis.location;
    else globalThis.location = previous;
  });
  const probe = startupProbe('one\ntwo');
  const guest = {};
  const frame = {contentDocument:{querySelector:()=>({contentWindow:guest})}};
  const data = {type:'design-startup', id:probe.id, kind:'syntax', line:probe.extraLines+12, message:'ignored'};
  const event = {source:guest, origin:'null', data};
  assert.deepEqual(startupResult(event,frame,probe), {kind:'syntax',line:12});
  for (const bad of [{source:{}}, {origin:'https://app.test'}, {data:null}])
    assert.equal(startupResult({...event,...bad},frame,probe),null);
  for (const bad of [{type:'app-action-v1'}, {id:startupProbe('').id}, {kind:'launch'},
                     {line:-1}, {line:'12'}, {line:Infinity}, {line:3_000_001}])
    assert.equal(startupResult({...event,data:{...data,...bad}},frame,probe),null);
});

function runProbe(failures, rejections = []) {
  const probe = startupProbe('', true);
  let ready, timer, result;
  class ErrorEvent {}
  class PromiseRejectionEvent {}
  const handlers = new Map();
  const window = {
    addEventListener(name, handler) { handlers.set(name,handler); },
    removeEventListener(name, handler) { assert.equal(handler,handlers.get(name)); handlers.delete(name); },
    setTimeout(cb, ms) { assert.equal(ms,500); timer=cb; },
  };
  const document = {
    addEventListener(name, handler) { assert.equal(name,'DOMContentLoaded'); ready=handler; },
  };
  const parent = {parent:{postMessage(data){result=structuredClone(data);}}};
  vm.runInNewContext(probe.script.slice(8,-9),{window,document,parent,ErrorEvent,SyntaxError,PromiseRejectionEvent});
  const mark = window.__wasmAgentPreviewUnavailable;
  delete window.__wasmAgentPreviewUnavailable;
  for (const entry of failures)
    handlers.get('error')(Object.assign(new ErrorEvent(),{isTrusted:true,lineno:42},entry));
  assert.equal(result,undefined);
  ready();
  for (const entry of rejections) {
    if (entry.mark) mark(entry.reason);
    handlers.get('unhandledrejection')(Object.assign(new PromiseRejectionEvent(),{isTrusted:true},entry));
  }
  assert.equal(result,undefined);
  timer();
  assert.equal(handlers.size,0);
  assert.equal(result.id,probe.id);
  assert.deepEqual(Object.keys(result).sort(),['id','kind','line','type']);
  return result.kind;
}
test('startup captures only native failures and syntax takes precedence',()=>{
  assert.equal(runProbe([]),'ready');
  assert.equal(runProbe([{isTrusted:false,error:new SyntaxError()}]),'ready');
  assert.equal(runProbe([{error:new TypeError('private')}]),'runtime');
  assert.equal(runProbe([{error:Error()},{error:new SyntaxError('private')},{error:Error()}]),'syntax');
  assert.equal(runProbe([],[{reason:Error('private')}]),'runtime');
  assert.equal(runProbe([],[{isTrusted:false,reason:Error('private')}]),'ready');
  assert.equal(runProbe([],[{reason:Error('host only'),mark:true}]),'unavailable');
  assert.equal(runProbe([{error:Error('real')}],[{reason:Error('host only'),mark:true}]),'runtime');
});
test('launch rules distinguish genuine startup failure, preview limitation and failed Test', ()=>{
  const verdict = kind => ({kind});
  for (const kind of ['syntax','timeout']) {
    assert.equal(startupLaunchAllowed(verdict(kind),verdict('ready'),true),false);
  }
  assert.equal(startupLaunchAllowed(verdict('runtime'),null,true),false);
  assert.equal(startupLaunchAllowed(verdict('runtime'),verdict('ready')),true);
  assert.equal(startupLaunchAllowed(verdict('unavailable'),null,false),false);
  assert.equal(startupLaunchAllowed(verdict('unavailable'),null,true),true);
  for (const kind of ['ready','runtime','unavailable'])
    assert.equal(startupLaunchAllowed(verdict(kind),{failed:true,kind:'ready'},true),false);
  assert.equal(startupLaunchAllowed(verdict('ready'),null),true);
});
