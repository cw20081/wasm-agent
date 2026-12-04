const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const source=fs.readFileSync('app/js/renderer.js','utf8');
function harness({gpu=false,gl=false,rejectDevice=false,saved=null}={}){
 const context={document:{createElement:()=>({getContext:()=>gl?{getExtension:()=>null}:null})},localStorage:{getItem:()=>saved},navigator:{gpu:gpu?{requestAdapter:async()=>({requestDevice:async()=>{if(rejectDevice)throw Error('unavailable');return {destroy(){}};}})}:undefined},setTimeout};
 context.globalThis=context;vm.runInNewContext(source,context);return context;
}
test('no usable backend produces no renderer options',async()=>assert.deepEqual(Array.from(await harness().wasmAgentRendererChoices()),[]));
test('only usable WebGL2 is offered',async()=>assert.deepEqual(Array.from(await harness({gl:true}).wasmAgentRendererChoices()),['auto','webgl']));
test('WebGPU requires adapter and device success',async()=>{assert.deepEqual(Array.from(await harness({gpu:true}).wasmAgentRendererChoices()),['auto','webgpu']);assert.deepEqual(Array.from(await harness({gpu:true,rejectDevice:true}).wasmAgentRendererChoices()),[]);});
test('an unavailable saved renderer falls back to auto without a UI switch',async()=>{const c=harness({gl:true,saved:'webgpu'});assert.equal(await c.wasmAgentResolveRenderer(),'auto');assert.equal(typeof c.wasmAgentChooseRenderer,'undefined');});
