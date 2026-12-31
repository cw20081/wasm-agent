// Functional worker test (native WASM inference, not the browser grant flow).
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const join=n=>path.join(__dirname,n),assets=process.env.TINYASR_ASSETS;
if(!assets) throw Error('Set TINYASR_ASSETS to a directory of pinned assets and Mandarin WAV.');
const entries=['manifest-en.json','manifest-zh.json'].flatMap(n=>JSON.parse(fs.readFileSync(join(n))).workspaceAssets);
function pinned(name,sha){const bytes=fs.readFileSync(path.join(assets,name));
 assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),sha||entries.find(a=>a.path===name).sha256);return bytes;}
const engine=pinned('tinyasr.wasm'),calls=[],self={postMessage(v){self.last=v;}};
vm.runInNewContext(fs.readFileSync(join('worker.js'),'utf8'),{self,Blob,Float32Array,TextEncoder,TextDecoder,performance,DecompressionStream,fetch:async url=>{calls.push(url);assert.equal(url,'./tinyasr.wasm');return new Response(engine);}});
function local(name,b){return {path:'/workspace/models/'+name,file:new File([b],name)};}
const detector=local('activity.onnx.gz',pinned('silero_vad.onnx.gz'));
function ff(args,input){const b=require('node:child_process').execFileSync('ffmpeg',['-nostdin','-threads','1','-loglevel','error',...args,'-ar','16000','-ac','1','-f','f32le','pipe:1'],{input});return new Float32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length));}
const pcm=ff(['-f','lavfi','-i',"flite=text='Please open the window and read the next sentence':voice=slt",'-af','apad=pad_dur=1']);
async function run(pack,lang,pcm){const t=Date.now();await self.onmessage({data:{pack,detector,lang,pcm}});assert.ifError(self.last.error?Error(self.last.error):null);console.log(lang,self.last.result.text,self.last.result.words.length,Date.now()-t+'ms');return self.last.result;}
(async()=>{
 const en=local('arbitrary_name.tzf.gz',pinned('en-es-it-pt.tzf.gz')),first=await run(en,'en',pcm);
 assert.equal(first.text.toLowerCase().replace(/[^a-z ]/g,''),'please open the window and read the next sentence');assert.equal(first.words.length,9);assert.equal((await run(en,'en',pcm)).text,first.text);
 await self.onmessage({data:{pack:en,detector,pcm,lang:'de'}});assert.match(self.last.error,/this model does not have the language given/);assert.match(self.last.error,/en, es, it, pt/);
 const zh=local('not_a_language_tag.tzf',require('node:zlib').gunzipSync(pinned('zh.tzf.gz')));
 const other=await run(zh,'zh-Hant',ff(['-i','pipe:0'],pinned('asr_example_zh.wav','a1bd32dc78493c123f9625a66deee562aed2895f53fbc39f2cca3be7e6f4f20f')));
 assert.match(other.text,/體驗/);assert.match(other.text,/語音識別/);
 const bad=Buffer.alloc(32);bad.writeUInt32LE(193*1024*1024,28);await self.onmessage({data:{lang:'en',pcm,pack:local('invalid.tzf.gz',bad),detector}});
 assert.match(self.last.error,/oversize/);assert.deepEqual(calls,['./tinyasr.wasm']);console.log('PASS workspace files, raw and gzip, VAD, oversize denial, zero network.');
})().catch(e=>{console.error(e);process.exitCode=1;});
