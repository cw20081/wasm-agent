const test=require('node:test');
const assert=require('node:assert/strict');
const esbuild=require('../../app/node_modules/esbuild');
const vm=require('node:vm');
const code=esbuild.buildSync({entryPoints:['app/src-web/workspace-web-graph.js'],bundle:true,format:'cjs',platform:'node',write:false}).outputFiles[0].text;
const context={module:{exports:{}},exports:{},require,Buffer,WebAssembly,TextDecoder,Uint8Array,URL};
context.exports=context.module.exports;
context.DOMParser=class {parseFromString(){return {querySelectorAll(selector){return selector.startsWith('script[src]')?[{tagName:'SCRIPT',hasAttribute:()=>true,getAttribute:name=>name==='src'?'./assets/main.js':'module'}]:[]}}}};
vm.createContext(context);vm.runInContext(code,context);
const {packagePath,inspectWebGraph}=context.module.exports;
const file=(path,text)=>({path,file:{text:async()=>text}});
test('package references stay within the package root',()=>{
 assert.equal(packagePath('assets/a.js','../b.wasm'),'b.wasm');
 assert.equal(packagePath('assets/a.js','/assets/b.js'),'assets/b.js');
 assert.equal(packagePath('index.html','https://example.com/a'),null);
 assert.throws(()=>packagePath('index.html','../outside'),/escapes/);
 assert.throws(()=>packagePath('index.html','%2e%2e/outside'),/escapes/);
});
test('discovers CSS imports, assets, and inline module dependencies',async()=>{
 const element=(tag,attrs,text='')=>({tagName:tag,textContent:text,hasAttribute:name=>name in attrs,getAttribute:name=>attrs[name]??null});
 context.DOMParser=class {parseFromString(){return {querySelectorAll(selector){
  if(selector.startsWith('script[src]')) return [element('LINK',{href:'css/site.css',rel:'stylesheet'}),element('SCRIPT',{src:'legacy.js'})];
  if(selector.startsWith('script:not')) return [element('SCRIPT',{},"import './inline-dep.js'")];
  return [element('STYLE',{},".icon { background: url('img/inline.svg') }")];
 }}}};
 const result=await inspectWebGraph([file('index.html',''),file('legacy.js',''),file('inline-dep.js','export {}'),
  file('css/site.css',"@import './base.css'; .x { background: url('../img/missing.png') }"),
  file('css/base.css',"@import url('site.css');"),file('img/inline.svg','')]);
 assert.deepEqual(Array.from(result.missing),['img/missing.png']);
 assert.equal(result.modules,2);
 assert.match(result.warnings[0],/classic scripts/);
});
test('discovers module dependencies, missing files and dynamic imports',async()=>{
 context.DOMParser=class {parseFromString(){return {querySelectorAll(selector){return selector.startsWith('script[src]')?[{tagName:'SCRIPT',hasAttribute:()=>true,getAttribute:name=>name==='src'?'./assets/main.js':'module'}]:[]}}}};
 const result=await inspectWebGraph([file('index.html',''),file('assets/main.js',`import './present.js'; import './missing.js'; import(getPath());`),file('assets/present.js','export const x=1;')]);
 assert.deepEqual(Array.from(result.entries),['index.html']);
 assert.deepEqual(Array.from(result.missing),['assets/missing.js']);
 assert.deepEqual(Array.from(result.dynamicImports),['assets/main.js']);
 assert.equal(result.modules,2);
});
