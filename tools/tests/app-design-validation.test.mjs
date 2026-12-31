import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {startupProbe, startupResult} from '../../app/src-web/design-validation.mjs';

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

function runProbe(failures) {
  const probe = startupProbe('');
  let observer, ready, result;
  class ErrorEvent {}
  const window = {
    addEventListener(name, handler) { assert.equal(name,'error'); observer=handler; },
    removeEventListener(name, handler) { assert.equal(handler,observer); observer=null; },
  };
  const document = {
    addEventListener(name, handler) { assert.equal(name,'DOMContentLoaded'); ready=handler; },
  };
  const parent = {parent:{postMessage(data){result=structuredClone(data);}}};
  vm.runInNewContext(probe.script.slice(8,-9),{window,document,parent,ErrorEvent,SyntaxError});
  for (const entry of failures)
    observer(Object.assign(new ErrorEvent(),{isTrusted:true,lineno:42},entry));
  assert.equal(result,undefined);
  ready();
  assert.equal(observer,null);
  assert.equal(result.id,probe.id);
  assert.deepEqual(Object.keys(result).sort(),['id','kind','line','type']);
  return result.kind;
}
test('only native startup errors count and a syntax failure cannot be masked by another error',()=>{
  assert.equal(runProbe([]),'ready');
  assert.equal(runProbe([{isTrusted:false,error:new SyntaxError()}]),'ready');
  assert.equal(runProbe([{error:new TypeError('private')}]),'runtime');
  assert.equal(runProbe([{error:Error()},{error:new SyntaxError('private')},{error:Error()}]),'syntax');
});
