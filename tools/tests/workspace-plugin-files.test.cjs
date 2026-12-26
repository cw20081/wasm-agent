const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
function file(size){return {kind:'file',getFile:async()=>({size})};}
function dir(entries){return {kind:'directory',async getDirectoryHandle(name){if(entries[name]?.kind!=='directory')throw Error('missing');return entries[name];},async getFileHandle(name){if(entries[name]?.kind!=='file')throw Error('missing');return entries[name];},async *entries(){yield* Object.entries(entries);}};}
function setup(root){
  const source=fs.readFileSync('app/src-web/plugin-inspect.js','utf8').replace(/^import .*;\n/gm,'').replace(/export /g,'');
  const sandbox={maxBytes:512*1024*1024,maxWorkspaceBytes:2*1024*1024*1024,inspectWebGraph:async()=>({entries:[]}),navigator:{storage:{getDirectory:async()=>dir({'wasm-agent':dir({workspace:root})})}},indexedDB:{open(){const req={};queueMicrotask(()=>{req.result={transaction(){return {objectStore(){return {get(){const get={};queueMicrotask(()=>get.onsuccess());return get;}}}}},close(){}};req.onsuccess();});return req;}},queueMicrotask,URL,TextDecoder,Uint8Array,WebAssembly,crypto:globalThis.crypto};
  vm.createContext(sandbox);vm.runInContext(source+'\nglobalThis.list=workspacePackageFiles;globalThis.get=workspaceFile;globalThis.inspect=inspectPlugin;',sandbox);return sandbox;
}
test('enumerates only the selected package, sorted with unchanged relative paths',async()=>{
 const s=setup(dir({outside:file(1),pkg:dir({'index.html':file(3),assets:dir({'x.wasm':file(4)})})}));
 const rows=await s.list('/workspace/pkg');assert.deepEqual(Array.from(rows,r=>[r.path,r.file.size]),[['assets/x.wasm',4],['index.html',3]]);
 assert.equal((await s.get('/workspace/pkg/index.html')).size,3);
 const inspection=await s.inspect('/workspace/pkg/',null,()=>{});
 assert.equal(inspection.kind,'workspace-directory');
 assert.equal(inspection.fileCount,2);
 assert.deepEqual(Array.from(inspection.evidence),['assets/x.wasm','index.html']);
 await assert.rejects(()=>s.list('/workspace/pkg/..'),/Invalid workspace path/);
 await assert.rejects(()=>s.get('pkg/index.html'),/Invalid workspace path/);
});
test('allows model assets above 512 MiB and rejects packages above 2 GiB',async()=>{
 const miB=1024*1024;
 const s=setup(dir({valid:dir({'distro.erofs':file(133*miB)}),oversize:dir({'large.wasm':file(2048*miB+1)})}));
 assert.equal((await s.list('/workspace/valid'))[0].file.size,133*miB);
 const model=setup(dir({pkg:dir({'model.gguf':file(986*miB)})}));
 assert.equal((await model.list('/workspace/pkg'))[0].file.size,986*miB);
 await assert.rejects(()=>s.list('/workspace/oversize'),/2 GiB/);
});
