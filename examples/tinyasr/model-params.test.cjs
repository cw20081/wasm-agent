const fs=require('node:fs'),assert=require('node:assert/strict'),vm=require('node:vm'),test=require('node:test'),path=require('node:path'),crypto=require('node:crypto');
const src=n=>fs.readFileSync(path.join(__dirname,n),'utf8');
function adapter(extra){const ctx=vm.createContext({Blob,...extra});return vm.runInContext(src('app.js')+';({selection,snapshot})',ctx);}
test('one engine accepts any supported language and custom filename',()=>{
 const {selection}=adapter();const s=selection('de-DE',{modelPath:'/workspace/asr/arbitrary.tzf'});assert.equal(s.lang,'de');assert.equal(s.acoustic.workspace,true);assert.equal(s.vad.path,'silero_vad.onnx.gz');
});
test('locale > script > base language > default',()=>{
 const {selection}=adapter(),cfg={modelPath:'fallback.tzf',languageModels:{zh:'primary.tzf','zh-Hant':'script.tzf','zh-TW':'exact.tzf'}};
 for(const [lang,path] of [['zh-TW','exact.tzf'],['zh-HK','script.tzf'],['zh-CN','primary.tzf'],['en','fallback.tzf']])assert.equal(selection(lang,cfg).acoustic.path,path);
});
test('deny URL, traversal, missing exact-file grant and unknown default; never try network',async()=>{
 const {selection,snapshot}=adapter({wasmAgentWorkspaceFiles:{open(){throw Error('unapproved');}},fetch(){assert.fail('unexpected network');}});
 for(const path of ['https://x/m.tzf','../m.tzf','/etc/test.tzf','/workspace/foo%2fm.tzf','x.gguf'])assert.throws(()=>selection('en',{modelPath:path}));
 assert.throws(()=>selection('en',{}));await assert.rejects(()=>snapshot(selection('en',{modelPath:'/workspace/model.tzf'}).acoustic),/unapproved/);
});
test('manifest contains no hardcoded engine model catalogue; legacy presets stay integrity pinned',()=>{
 for(const name of ['manifest','manifest-en','manifest-zh']){
 const m=JSON.parse(src(name+'.json'));assert.equal(m.workspaceReadOnlyFiles,true);assert.equal(m.workspaceAssets.filter(a=>a.path.endsWith('.tzf.gz')).length,name==='manifest'?0:1);
 for(const a of m.workspaceAssets)if(!a.url.startsWith('https:'))assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname,a.path))).digest('hex'),a.sha256);}
});
