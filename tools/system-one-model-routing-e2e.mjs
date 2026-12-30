import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {Worker as NodeWorker} from 'node:worker_threads';
import assert from 'node:assert/strict';
// Runs the compiled browser-client and agent-worker WASM, using Node
// adapters only for browser host APIs (OPFS, localStorage, Web Worker).
// Real loopback HTTP and real provider-specific SSE are used. No extension,
// real provider credentials, model billing or browser UI is required.
const dist=path.resolve(process.env.ROUTE_E2E_DIST||'app');
const out=process.env.ROUTE_E2E_OUTPUT||await fs.mkdtemp(path.join((await import('node:os')).tmpdir(),'model-route-e2e-'));
await fs.mkdir(out,{recursive:true});
const replies={
high:"建議採用有限次數的指數退避與隨機抖動，只重試暫時性錯誤；以冪等鍵、資料庫唯一索引與交易式 Outbox 防止重複處理，並搭配超時與熔斷保護下游服務。",
low:"你好！很高興和你聊天，有什麼想聊的嗎？",
text:"遠端工作省下通勤時間，生活安排較自由，但可能缺少面對面交流；進辦公室有利於即時協作與建立團隊關係，代價是通勤與時間彈性較低。可以依家庭需求、工作型態與個人習慣選擇。",
media:"依照測試圖的內容，白色背景上有一個紅色正方形及一個藍色圓形。",
fallback:"請提供要摘要的文字，我會將重點濃縮成一句話。"
};
let currentCase='setup';
const calls=[];
const sse=o=>'data: '+JSON.stringify(o)+'\n\n';
const ae=(type,o)=>'event: '+type+'\n'+sse({type,...o});
const server=http.createServer(async(req,res)=>{
 const chunks=[];for await(const b of req)chunks.push(b);
 const data=Buffer.concat(chunks).toString();let body;try{body=JSON.parse(data||'{}')}catch{body={}}
 const url=new URL(req.url,'http://localhost');
 const headers={authorization:req.headers.authorization,apiKey:req.headers['x-api-key'],googleKey:req.headers['x-goog-api-key'],anthropicVersion:req.headers['anthropic-version']};
 const model=body.model||url.pathname.match(/models\/([^:]+)/)?.[1]||null;
 const entry={case:currentCase,url:req.url,method:req.method,model,headers,body};calls.push(entry);
 console.log('API',currentCase,req.url,model,JSON.stringify(headers));
 const json=(status,o)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(o));};
 if(req.method==='GET') return json(200,{data:[],models:[]});
 if(url.pathname==='/decide/systemone'){
  // Real decision protocol, synthetic responses: classify the task, not
  // vendor or model names. Broker independently ranks overlapping candidates.
  const fixture={
    high:['coding_complex','quality','none'],low:['general_basic','cost','none'],
    'short-boundary':['general_standard','balanced','none'],text:['general_standard','balanced','none'],
    'short-complex':['coding_complex','quality','none'],media:['general_standard','balanced','vision'],
    'cost-overlap':['general_standard','cost','none'],'speed-overlap':['general_standard','speed','none'],
    fallback:['general_basic','cost','none'],'tool-then-fail':['general_basic','cost','none'],
    'context-filter':['general_basic','cost','none'],tie:['general_basic','cost','none'],
  }[currentCase]||['current','balanced','none'];
  const answers={};for(const [k,q] of Object.entries(body.questions||{})){const names=Object.keys(q.criteria||{});
  let wanted=k==='task_demand'?fixture[0]:k==='priority'?fixture[1]:k==='requirements'?fixture[2]:k==='color'?'blue':k==='fruit'?'banana':'system2';
  if(currentCase==='invalid-decision'&&k==='task_demand'){answers[k]={choice:'unlisted-vendor',probabilities:{'unlisted-vendor':1}};continue;}
  if(currentCase==='decision-error'&&k==='task_demand') return json(503,{error:{message:'fixture unavailable'}});
  if(currentCase==='low-confidence'&&k==='task_demand'){answers[k]={choice:'general_basic',probabilities:Object.fromEntries(names.map(n=>[n,1/names.length]))};continue;}
  const choice=names.includes(wanted)?wanted:names.includes('current')?'current':names.includes('system2')?'system2':names[0];
  answers[k]={choice,probabilities:Object.fromEntries(names.map(name=>[name,name===choice?1:0]))};}
  return json(200,{answers});
 }
 if(model==='unavailable-model'||currentCase==='disabled-fail'||
   (currentCase==='tool-then-fail'&&calls.filter(c=>c.case===currentCase&&c.url!=='/decide/systemone').length>1)) return json(404,{error:{message:'Fixture missing model',type:'invalid_request_error'}});
 if(currentCase==='tool-then-fail'&&url.pathname.includes('/cheap/')){
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end(sse({id:'fixture-call',object:'chat.completion.chunk',model,choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'test-list',type:'function',function:{name:'list_dir',arguments:'{"path":"/workspace"}'}}]},finish_reason:'tool_calls'}]})+'data: [DONE]\n\n');return;
 }
 const text=replies[currentCase]||(currentCase==='short-boundary'?replies.text:currentCase==='short-complex'?replies.high:replies.low);
 res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
 if(url.pathname.includes('/anthropic/')){
  res.end(ae('message_start',{message:{id:'fixture-msg',type:'message',role:'assistant',model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}})+
   ae('content_block_start',{index:0,content_block:{type:'text',text:''}})+ae('content_block_delta',{index:0,delta:{type:'text_delta',text}})+ae('content_block_stop',{index:0})+
   ae('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:10}})+ae('message_stop',{}));
 }else if(url.pathname.includes('/gemini/')){
  res.end(sse({candidates:[{content:{role:'model',parts:[{text}]},index:0,finishReason:'STOP'}],usageMetadata:{promptTokenCount:10,candidatesTokenCount:10,totalTokenCount:20}}));
 }else{
  res.end(sse({id:'fixture-openai',object:'chat.completion.chunk',model,choices:[{index:0,delta:{role:'assistant',content:text},finish_reason:null}]})+sse({id:'fixture-openai',model,choices:[{index:0,delta:{},finish_reason:'stop'}]})+'data: [DONE]\n\n');
 }
});
await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});
const base='http://127.0.0.1:'+server.address().port;
console.log('Fake provider HTTP service',base);
globalThis.window=globalThis;globalThis.self=globalThis;
globalThis.Window=class {static [Symbol.hasInstance](o){return o===globalThis;}};
globalThis.location=new URL(base+'/index.html');
globalThis.document={baseURI:location.href};
globalThis.confirm=()=>false;
const target=new EventTarget();
globalThis.addEventListener=target.addEventListener.bind(target);
globalThis.removeEventListener=target.removeEventListener.bind(target);
globalThis.dispatchEvent=target.dispatchEvent.bind(target);
const local=new Map();
Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:k=>local.get(k)??null,setItem:(k,v)=>local.set(k,String(v)),removeItem:k=>local.delete(k)}});
const missing=()=>new DOMException('not found','NotFoundError');
class Dir {
 constructor(name){this.name=name;this.kind='directory';this.entries=new Map();}
 async getDirectoryHandle(name,opts){let f=this.entries.get(name);if(!f&&opts?.create){f=new Dir(name);this.entries.set(name,f);}if(!f)throw missing();return f;}
 async getFileHandle(name,opts){let f=this.entries.get(name);if(!f&&opts?.create){f=new F(name);this.entries.set(name,f);}if(!f)throw missing();return f;}
 async removeEntry(name){if(!this.entries.delete(name))throw missing();}
 values(){return this.entries.values();}
}
class F {
 constructor(name){this.name=name;this.kind='file';this.data=new Uint8Array();}
 async getFile(){return new File([this.data],this.name);}
 async createWritable(){let buf=this.data;return {write:async val=>{buf=typeof val==='string'?new TextEncoder().encode(val):Uint8Array.from(val);},close:async()=>{this.data=buf;},abort:async()=>{}};}
}
const root=new Dir('');
Object.defineProperty(globalThis.navigator,'storage',{value:{getDirectory:async()=>root,persisted:async()=>true,persist:async()=>true,estimate:async()=>({usage:1234,quota:100000000})}});
class WebWorker extends EventTarget{
 constructor(url){super();this.worker=new NodeWorker(new URL('./system-one-model-routing-worker.mjs',import.meta.url),{workerData:{dist}});this.worker.on('message',data=>this.dispatchEvent(new MessageEvent('message',{data})));this.worker.on('error',error=>{console.error('Worker error',error);this.dispatchEvent(new Event('error'));});}
 postMessage(data){this.worker.postMessage(data);}
 terminate(){this.worker.terminate();}
}
globalThis.Worker=WebWorker;
// No browser extension/tools or external data grants. Only the fixture
// HTTP origin is approved. These are browser-host shims, not route logic.
globalThis.wasmAgentAuthorizeNetwork=async u=>{if(new URL(u).origin!==base)throw Error('Unapproved destination');};
globalThis.wasmAgentAuthorizeBrowserOrigin=async()=>{throw Error('No browser control in fixture')};
globalThis.wasmAgentBrowserOrigins=()=>JSON.stringify({origins:[]});
globalThis.wasmAgentJavaScriptEnabled=()=>false;
globalThis.wasmAgentUiTools=async()=>JSON.stringify([]);
globalThis.wasmAgentBackgroundRequest=async()=>JSON.stringify({jobs:[]});
let c;
const originalFetch=globalThis.fetch;
globalThis.fetch=(input,init)=>{const url=typeof input==='string'?input:input.url||input.href;if(new URL(url).origin!==base)throw Error('External fetch blocked in fixture: '+url);return originalFetch(input,init);};
try{
 const {default:init,AcpClient}=await import(pathToFileURL(path.join(dist,'runtime/browser_client.js')).href);
 await init({module_or_path:await fs.readFile(path.join(dist,'runtime/browser_client_bg.wasm'))});
 console.log('Browser client WASM initialized');
 const config=(kind,endpoint,model)=>JSON.stringify({kind,base_url:base+endpoint,model,requires_auth:true,context_limit:128000,max_tokens:2048});
 const setup=JSON.parse(await AcpClient.setupVault(config('openai','/main/v1','default-model'),'fixture-default-key','Default',true));
 const key=setup.recovery;console.log('Fresh encrypted recovery-only vault created');
 c=await AcpClient.unlockRecoveryLocal(key);console.log('Actual worker connected',JSON.parse(c.state()).active);
 for(const [name,kind,route,model,secret] of [
 ['High','anthropic','/anthropic','high-claude','fixture-anthropic-key'],
 ['Low','openai','/cheap/v1','low-gpt','fixture-openai-key'],
 ['Text','google','/gemini/v1beta','text-gemini','fixture-gemini-key'],
 ['Media','openrouter','/router/v1','media-router','fixture-router-key'],
 ['Fallback','anthropic','/fallback/anthropic','fallback-claude','fixture-fallback-key'],
 ['SystemOne','openai','/decide/systemone','decision-model','fixture-decision-key']
 ]) {c.saveProvider(name,config(kind,route,model),secret,true);await c.close();c=await AcpClient.unlockRecoveryLocal(key);console.log('Saved provider',name);}
 const profiles=JSON.parse(c.profiles());console.log('Profiles',JSON.stringify(profiles));
 const entries=profiles.entries||profiles.profiles||profiles;
 const id=name=>entries.find(x=>x.name===name).id;
 c.selectProfile(id('Default'),true);
 await c.close();c=await AcpClient.unlockRecoveryLocal(key);
 const request=async(method,params={})=>JSON.parse(await c.request(method,JSON.stringify(params)));
 const routeSettings='_wasm_agent/settings/model-routes',sysSettings='_wasm_agent/settings/system-one';
 const cap={toolCalling:true,reasoning:true,contextTokens:128000};
 const candidates=[
  {profile:id('High'),model:'high-override',capabilities:cap,ratings:{general:4,coding:5,reasoning:5,cost:5,latency:4}},
  {profile:id('Low'),model:'low-gpt',capabilities:cap,ratings:{general:2,coding:2,reasoning:1,cost:1,latency:1}},
  {profile:id('Text'),model:'text-gemini',capabilities:cap,ratings:{general:4,coding:3,reasoning:3,cost:3,latency:2}},
  {profile:id('Media'),model:'media-router',capabilities:{...cap,vision:true},ratings:{general:3,coding:2,reasoning:2,cost:3,latency:3}},
  {profile:id('Fallback'),model:'fallback-claude',capabilities:cap,ratings:{general:3,coding:4,reasoning:4,cost:2,latency:3}},
 ];
 let blocked=false;
 try{await request(routeSettings,{action:'save',candidates});}catch(e){blocked=true;console.log('EXPECTED no System 1',String(e));}
 assert.equal(blocked,true,'No automatic routing before System 1 is configured');
 await request(sysSettings,{action:'save',enabled:true,profile:id('SystemOne'),model:'decision-model'});
 await assert.rejects(request(routeSettings,{action:'save',candidates:[{...candidates[1],model:''}]}));
 await assert.rejects(request(routeSettings,{action:'save',candidates:[{...candidates[1],model:'auto'}]}));
 await assert.rejects(request(routeSettings,{action:'save',candidates:[candidates[1],candidates[1]]}));
 const saved=await request(routeSettings,{action:'save',candidates});
 assert.equal(saved.effectiveEnabled,true,'System 1 enables candidates without a separate toggle');
 assert.ok(!Object.hasOwn(saved,'enabled'));
 console.log('Route settings',JSON.stringify(await request(routeSettings,{action:'get'})));
 let events=[];
 c.subscribe(raw=>{const e=JSON.parse(raw);events.push(e);if(e.method==='_wasm_agent/model_route')console.log('ROUTE',JSON.stringify(e.params));});
 const results=[];
 const turn=async(label,text,attachments=false,directImage=false)=>{
  currentCase=label;events=[];const start=calls.length;
  let prompt=[{type:'text',text}];
  if(attachments){const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAHgAAABQCAIAAABd+SbeAAABb0lEQVR4nO3cS47CMBQFUQex/y2HQaTMUORfxbqumoKc9OmHaQj0cZ5nsfl93j6BXRIaSmgooaGEhhIaSmgooaGEhhIaSmgooaGEhhIaSmgooaGEhhIaSmio78Ptx4GcRimlFPzq5b8fbsaJPEEn9jg89x0Giu8FXfv4vO4/hHujPbp5FxyyfW4x0f1S/aOdP9EDn857lgqHHv5HU/OC4dDrlAw96TVA27Kx0FNfaTUsHgu9WpnQwBsHtYfIhF4woaECobE3HKsOFAi9ZkJDCQ0lNJTQUEJDCQ0VCI1dTK86UCD0mgkNlQkN7B61h8iEXrBY6KlD3bB4LHSZZt22bDL0UoVDDx/q5gXDoctQ656ltvjs3QXUc+Wl/7eVP9F3zVhDHhNbTPRd7Wj7QfSubj7yqxWH//eOaaM9+t2EhhIaSmgooaGEhhIaSmgooaGEhhIaSmgooaGEhhIaSmgooaGEhhIaSmgooaGEhhIa6gcrwDinr6ATOAAAAABJRU5ErkJggg==','base64');if(directImage){prompt.push({type:'image',mimeType:'image/png',data:bytes.toString('base64')});}else{const p=await c.uploadFile('fixture.png',bytes);prompt.push({type:'text',text:'/workspace/'+p});}}
  const state=JSON.parse(c.state());console.log('TURN',label,state.active);
  let result;try{result=await request('session/prompt',{sessionId:state.active,prompt,_meta:{wasm_agent:{attachments}}});}catch(e){result={error:String(e)};}
  const selected=events.filter(e=>e.method==='_wasm_agent/model_route').map(e=>e.params);
  const chunks=events.filter(e=>e.method==='session/update'&&e.params?.update?.sessionUpdate==='agent_message_chunk').map(e=>e.params.update.content?.text).join('');
  const api=calls.slice(start).map(({body,...e})=>({...e,wireKeys:Object.keys(body),content:body.messages?.at(-1)?.content??body.contents?.at(-1)?.parts??null}));
  const rec={label,text,attachments,selected,result,chunks,api,activeProfile:JSON.parse(c.profiles()).active};
  results.push(rec);console.log('RESULT',JSON.stringify(rec));return rec;
 };
 await turn('high','分析這個分散式服務的架構，設計重試和冪等策略');
 await turn('low','你好');
 await turn('short-boundary','最近我一直在想遠端工作跟進辦公室的生活方式有什麼不同，也想聽聽一般情況下兩種方式的優缺點，這樣我才好和家人討論未來安排');
 await turn('text','最近我一直在想遠端工作跟進辦公室的生活方式有什麼不同，也想聽聽一般情況下兩種方式的優缺點，這樣我才好和家人討論未來安排，也希望知道要怎麼和同事相處讓彼此都舒服。');
 await turn('short-complex','修好所有 bug');
 await turn('media','請描述這張測試圖片',true);
 await turn('direct-image','請描述這張測試圖片',true,true);
 await turn('cost-overlap','請整理一般會議摘要，優先降低成本');
 await turn('speed-overlap','請快速整理一般會議摘要');
 await request(routeSettings,{action:'save',candidates:candidates.map((c,i)=>i===1?{...c,model:'unavailable-model'}:c)});
 await turn('fallback','請把這段文字摘要成一句話');
 // System 1 errors and abstention must not trigger arbitrary routes.
 await request(routeSettings,{action:'save',candidates});
 await turn('invalid-decision','你好');
 await turn('low-confidence','你好');
 await turn('tool-then-fail','列出工作區檔案');
 await turn('decision-error','你好');
 await turn('abstain','繼續');
 await request(routeSettings,{action:'save',candidates:candidates.map(c=>({...c,capabilities:{toolCalling:false}}))});
 await turn('undeclared','你好');
 await request(routeSettings,{action:'save',candidates:candidates.map((c,i)=>i===1?{...c,capabilities:{...c.capabilities,contextTokens:10}}:c)});
 await turn('context-filter','你好');
 const same={general:3,coding:3,reasoning:3,cost:2,latency:2};
 await request(routeSettings,{action:'save',candidates:[{...candidates[4],ratings:same},{...candidates[2],ratings:same}]});
 await turn('tie','你好');
 await request(routeSettings,{action:'save',candidates});
 // Disable System 1 while preserving the stored auto routes.
 await request(sysSettings,{action:'save',enabled:false,profile:id('SystemOne'),model:'decision-model'});
 assert.equal((await request(routeSettings,{action:'get'})).effectiveEnabled,false);
 await turn('disabled','你好');
 await turn('disabled-fail','你好');
 // Seed only test fixture recipe files (as a user-created workspace file).
 let d=root;for(const name of ['wasm-agent','workspace','.goose','recipes'])d=await d.getDirectoryHandle(name,{create:true});
 for(const [file,profile] of [['route.yaml','High'],['unknown.yaml','Missing Provider']]){
  const f=await d.getFileHandle(file,{create:true});const w=await f.createWritable();
  await w.write('title: Route test\ndescription: Select an explicit model\nprompt: Hello\nsettings:\n  goose_provider: '+profile+'\n  goose_model: recipe-model\n  temperature: 0.25\n');await w.close();
 }
 await turn('recipe','/recipe .goose/recipes/route.yaml');
 await turn('recipe-missing','/recipe .goose/recipes/unknown.yaml');
 // Selection assertions observe the real worker's route notifications,
 // actual HTTP endpoint/headers, and parsed provider replies.
 const by=Object.fromEntries(results.map(r=>[r.label,r]));
 const checks=[];
 const chat=r=>r.api.filter(x=>x.url!=='/decide/systemone');
 const modelCalls=r=>chat(r).map(x=>x.model);
 function check(label,fn){try{fn();checks.push({label,pass:true});}catch(error){checks.push({label,pass:false,error:String(error)});}}
 const verify=(label,category,model,endpoint,key,value)=>check(label,()=>{
  const r=by[label], a=chat(r)[0];assert.equal(r.api[0]?.url,'/decide/systemone');assert.equal(r.selected[0]?.category,category);assert.equal(r.selected[0]?.model,model);assert.equal(a?.url,endpoint);assert.equal(a?.headers[key],value);assert.equal(r.result.stopReason,'end_turn');assert.ok(r.chunks);
 });
 verify('high','coding','high-override','/anthropic/v1/messages','apiKey','fixture-anthropic-key');
 verify('low','general','low-gpt','/cheap/v1/chat/completions','authorization','Bearer fixture-openai-key');
 verify('short-boundary','general','text-gemini','/gemini/v1beta/models/text-gemini:streamGenerateContent?alt=sse','googleKey','fixture-gemini-key');
 verify('text','general','text-gemini','/gemini/v1beta/models/text-gemini:streamGenerateContent?alt=sse','googleKey','fixture-gemini-key');
 verify('short-complex','coding','high-override','/anthropic/v1/messages','apiKey','fixture-anthropic-key');
 verify('media','general','media-router','/router/v1/chat/completions','authorization','Bearer fixture-router-key');
 verify('cost-overlap','general','fallback-claude','/fallback/anthropic/v1/messages','apiKey','fixture-fallback-key');
 verify('speed-overlap','general','text-gemini','/gemini/v1beta/models/text-gemini:streamGenerateContent?alt=sse','googleKey','fixture-gemini-key');
 verify('context-filter','general','fallback-claude','/fallback/anthropic/v1/messages','apiKey','fixture-fallback-key');
 verify('tie','general','fallback-claude','/fallback/anthropic/v1/messages','apiKey','fixture-fallback-key');
 check('cross-vendor fallback',()=>{assert.deepEqual(modelCalls(by.fallback),['unavailable-model','fallback-claude']);assert.equal(chat(by.fallback)[1].headers.apiKey,'fixture-fallback-key');assert.equal(by.fallback.selected[1].source,'fallback');assert.equal(by.fallback.result.stopReason,'end_turn');});
 check('active default persisted',()=>assert.ok(results.every(r=>r.activeProfile===id('Default'))));
 for(const label of ['invalid-decision','low-confidence','decision-error','abstain','undeclared','disabled']){
  check(label+' keeps current model',()=>{assert.deepEqual(modelCalls(by[label]),['default-model']);assert.equal(by[label].selected.length,0);assert.equal(by[label].result.stopReason,'end_turn');});
 }
 check('undeclared candidates excluded before decision',()=>{assert.ok(!calls.some(x=>x.case==='undeclared'&&x.body.questions?.task_demand));});
 check('tool execution prevents fallback',()=>{assert.deepEqual(modelCalls(by['tool-then-fail']),['low-gpt','low-gpt']);assert.ok(by['tool-then-fail'].result.error);assert.ok(calls.some(x=>x.case==='tool-then-fail'&&x.body.messages?.some(m=>m.role==='tool')));});
 check('disabled has no decision API call' ,()=>assert.ok(by.disabled.api.every(a=>a.url!=='/decide/systemone')));
 check('disabled failure cannot invoke fallback',()=>{assert.deepEqual(modelCalls(by['disabled-fail']),['default-model']);assert.ok(by['disabled-fail'].result.error);});
 check('recipe override independent of System 1',()=>{assert.equal(by.recipe.api[0].model,'recipe-model');assert.equal(by.recipe.api[0].headers.apiKey,'fixture-anthropic-key');assert.equal(by.recipe.selected[0].source,'recipe');assert.equal(by.recipe.result.stopReason,'end_turn');});
 check('missing recipe provider fails closed',()=>{assert.equal(by['recipe-missing'].api.length,0);assert.match(by['recipe-missing'].result.error||JSON.stringify(by['recipe-missing'].result),/Missing Provider|missing|找不到/);});
 check('media direct input limitations retained',()=>{assert.ok(by['direct-image'].result.error);assert.ok(String(chat(by.media)[0].content).includes('/workspace/uploads/fixture.png'));});
 const limitations=[
 {name:'media only file path, not image bytes',observed:chat(by.media)[0].content},
 {name:'direct ACP image rejected',observed:by['direct-image'].result}
 ];
 await fs.writeFile(path.join(out,'checks.json'),JSON.stringify({checks,limitations},null,2));console.log('CHECKS',JSON.stringify({checks,limitations}));
 await fs.writeFile(path.join(out,'results.json'),JSON.stringify({results,calls,profiles:JSON.parse(c.profiles())},null,2));
 console.log('TEST COMPLETE',out);if(checks.some(x=>!x.pass))process.exitCode=1;
}catch(e){console.error('FAILED',e);process.exitCode=1;}
finally{try{await c?.close()}catch{}server.close();await fs.writeFile(path.join(out,'calls.json'),JSON.stringify(calls,null,2));setTimeout(()=>process.exit(process.exitCode||0),200).unref();}
