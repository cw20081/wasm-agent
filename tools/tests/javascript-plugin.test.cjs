const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function setup(elements = {}) {
  const source = fs.readFileSync('app/js/javascript-plugin.js','utf8')
    .replace("import {connectComponentView, loadComponent} from './wasm-tool-view.js';",'')
    .replace('export function connectJavascriptPlugin','function connectJavascriptPlugin');
  const document = {querySelector(selector) {
    if (selector === '[') throw new Error('bad selector');
    return elements[selector] ?? null;
  }};
  const sandbox = {document,performance, setTimeout,TextEncoder,AbortController,
    loadComponent:async()=>({}),connectComponentView:options=>options};
  vm.createContext(sandbox);
  vm.runInContext(source+'\nglobalThis.connect=connectJavascriptPlugin;',sandbox);
  return sandbox;
}

test('declarative text operation reads rendered content and does not allow arguments',async()=>{
  const s=setup({'#term':{innerText:'shell output'}});
  const plugin=vm.runInContext(`connect({name:'t',version:'1',componentUrl:'x',methods:{js_read:{kind:'text',selector:'#term',arguments:[]}}})`,s);
  await plugin.component;
  assert.equal(await plugin.actions['javascript-call']({operation:'js_read',argumentsJson:'{}'},new AbortController().signal),'shell output');
  assert.throws(()=>vm.runInContext(`connect({methods:{js_read:{kind:'text',selector:'#term',arguments:['x']}}})`,s),/ui.tools.invalid/);
  assert.throws(()=>vm.runInContext(`connect({methods:{js_read:{kind:'text',selector:'[',arguments:[]}}})`,s),/ui.tools.invalid/);
});

test('existing declared method still receives its owner and arguments',async()=>{
  const s=setup();
  const plugin=vm.runInContext(`globalThis.api={value:7,add(x){return this.value+x}};connect({methods:{js_add:{path:['api','add'],arguments:['x']}}})`,s);
  await plugin.component;
  assert.equal(await plugin.actions['javascript-call']({operation:'js_add',argumentsJson:'{"x":5}'},new AbortController().signal),12);
});

test('append adds the declared suffix (Enter) to the single string argument',async()=>{
  const s=setup();
  const plugin=vm.runInContext(`globalThis.received=[];globalThis.terminal={write(text){received.push(text)}};connect({methods:{js_execute:{path:['terminal','write'],arguments:['text'],append:'\\n'},js_write:{path:['terminal','write'],arguments:['text']}}})`,s);
  await plugin.component;
  const signal=new AbortController().signal;
  // Agent submits a bare command line: the host must append Enter so it runs.
  assert.equal(await plugin.actions['javascript-call']({operation:'js_execute',argumentsJson:JSON.stringify({text:'echo hi'})},signal),null);
  // Raw write stays byte-for-byte raw (no implicit Enter).
  assert.equal(await plugin.actions['javascript-call']({operation:'js_write',argumentsJson:JSON.stringify({text:'echo hi'})},signal),null);
  assert.deepEqual([...vm.runInContext('received',s)],['echo hi\n','echo hi']);
  await assert.rejects(
    plugin.actions['javascript-call']({operation:'js_execute',argumentsJson:JSON.stringify({text:42})},signal),
    /ui\.tools\.invalid/);
});

test('canvasSelector adds canvas operations alongside js methods',async()=>{
  const s=setup();
  const plugin=vm.runInContext(`globalThis.api={add(x){return x+1}};
    connect({name:'t',version:'1',componentUrl:'x',canvasSelector:'#c',
      methods:{js_add:{path:['api','add'],arguments:['x']}}})`,s);
  assert.deepEqual([...plugin.operations],
    ['js_add','canvas_snapshot','canvas_click','canvas_drag','canvas_scroll','canvas_type']);
  for(const tag of ['canvas-snapshot','canvas-click','canvas-drag','canvas-scroll','canvas-type'])
    assert.equal(typeof plugin.actions[tag],'function',tag);
  assert.throws(()=>vm.runInContext(
    `connect({canvasSelector:'[',methods:{js_add:{path:['api','add'],arguments:['x']}}})`,s),
    /ui\.tools\.invalid/);
  const plain=vm.runInContext(
    `connect({methods:{js_add:{path:['api','add'],arguments:['x']}}})`,s);
  assert.deepEqual([...plain.operations],['js_add']);
});
