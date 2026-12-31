// Real release PWA + WASM + tool approvals + OPFS. The LLM is a scripted
// loopback fixture; no model-quality result is implied.
const assert=require('node:assert/strict'),fs=require('node:fs'),http=require('node:http'),path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
const output=path.resolve(process.env.OUTPUT||'../designer-partial-e2e'),dist=path.resolve(process.env.DIST||'app/dist-release');
const types={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.wasm':'application/wasm','.json':'application/json','.svg':'image/svg+xml','.png':'image/png'};
const firstPrompt='建立多益與雅思英語跟讀應用',editPrompt='加上新的跟讀提示';
const v1='跟讀第一版',v2='跟讀第二版',partial='<html><body><h1>尚未完成</h1></body></html>',css='body{font:20px system-ui;background:#deedf9;color:#163754;padding:28px}';
const flow=title=>['# '+title,'- [ ] 練習三個單字','~~~flow',JSON.stringify([{kind:'ui',label:'選單字'},{kind:'script',label:'再次跟讀'},{kind:'result',label:'顯示進度'}]),'~~~'].join('\n');
const manifest=title=>flow(title)+'\n{{include index.html}}\n{{include theme.css}}';
const html=title=>'<html><body><h1>'+title+'</h1><button onclick="document.querySelector(\'output\').textContent=\'完成\'">練習</button><output>未練習</output></body></html>';
let mode,cursor=0,requests=0,summaries=0,approvals=0,turns=[],checks=[],faults=[];
const check=(label,ok=true)=>{assert.ok(ok,label);checks.push(label);console.log('PASS',label)};
async function serve(req,res){
 const u=new URL(req.url,'http://localhost');
 if(u.pathname==='/v1/models')return res.writeHead(200,{'Content-Type':'application/json'}).end('{"data":[{"id":"partial-replay"}]}');
 if(req.method==='POST'){
  assert.equal(u.pathname,'/v1/chat/completions');const chunks=[];for await(const c of req)chunks.push(c);
  const body=JSON.parse(Buffer.concat(chunks));requests++;assert.equal(body.model,'partial-replay');
  // Internal history compaction uses the same selected provider, but its
  // user message is a summarization instruction, not a Designer request.
  // Handle it explicitly rather than matching a historic destination or
  // inducing HTTP 500 retries.
  if(body.messages.some(m=>m.role==='user'&&JSON.stringify(m.content).includes('Please summarize the conversation history provided in the system prompt.'))){
   summaries++; console.log('SUMMARY',summaries);
   const event={choices:[{index:0,delta:{role:'assistant',content:'Test fixture history compacted. Continue the user’s app request, preserve the finalized preview, and use the current destination.'},finish_reason:'stop'}]};
   return res.writeHead(200,{'Content-Type':'text/event-stream'}).end('data: '+JSON.stringify(event)+'\n\ndata: [DONE]\n\n');
  }
  if(!cursor){
   // Use latest user instruction, not stale destinations/sidecars in tool
   // results or app index attached to historic messages.
   const text=JSON.stringify(body.messages.filter(m=>m.role==='user').at(-1));
   const dest=text.match(/Destination: (app\/[a-f0-9-]+\/APP\.md)/)?.[1];
   const draft=text.match(/app\/[a-f0-9-]+\/DESIGN-[a-f0-9-]+\.md/)?.[0];
   assert(dest && draft?.startsWith(dest.slice(0,-6)),'actual fresh user instruction contains design destination');
   assert(!turns.some(t=>t.draft===draft),'draft plan must belong to this turn');
   const base=dest.slice(0,-6);
   const files=mode==='partial'?[[draft,flow('不完整的設計')],[base+'index.html',partial],[base+'theme.css',css]]:
    mode==='first'?[[dest,manifest(v1)],[base+'index.html',html(v1)]]:
    mode==='reference'?[[draft,flow('未驗證的更新')],[base+'index.html',partial],[dest,manifest('未驗證的修改')+'\n{{include main.js}}']]:
    mode==='malformed'?[[draft,flow('未驗證的流程')],[dest,'# 非法流程\n~~~flow\n[{bad json}]\n~~~\n{{include index.html}}']]:
    [[draft,flow(v2)],[base+'index.html',html(v2)],[dest,manifest(v2)]];
   const actions=files.map(([path,content])=>({name:'write_file',arguments:{path,content}}));
   if(mode==='partial')actions.unshift({name:'task_plan',arguments:{action:'create',title:'建立教學平台',items:['設計教材','建立應用','驗證錄音','驗證對話'].map((goal,i)=>({id:'step-'+i,goal,accept:goal+'實測',execution:'lead'}))}});
   turns.push({mode,dest,draft,base,files,actions});console.log('TURN',mode,dest);
  }
  const action=turns.at(-1).actions[cursor++];
  const delta=action?{role:'assistant',tool_calls:[{index:0,id:'mock-'+requests,type:'function',function:{name:action.name,arguments:JSON.stringify(action.arguments)}}]}:{role:'assistant',content:'已完成這次練習修改。'};
  const event={choices:[{index:0,delta,finish_reason:action?'tool_calls':'stop'}]};
  return res.writeHead(200,{'Content-Type':'text/event-stream'}).end('data: '+JSON.stringify(event)+'\n\ndata: [DONE]\n\n');
 }
 const file=path.resolve(dist,'.'+(u.pathname==='/'?'/index.html':decodeURIComponent(u.pathname)));
 if(!file.startsWith(dist+path.sep)||!fs.statSync(file,{throwIfNoEntry:false})?.isFile())return res.writeHead(404).end();
 res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream','Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Resource-Policy':'same-origin'});fs.createReadStream(file).pipe(res);
}
const server=http.createServer((req,res)=>serve(req,res).catch(e=>{faults.push(e.message);console.error(e.message);res.writeHead(500).end()}));
async function readFiles(paths){return Promise.all(paths.map(async name=>{
 let dir=await navigator.storage.getDirectory();
 try{const parts=['wasm-agent','workspace',...name.split('/')];for(const p of parts.slice(0,-1))dir=await dir.getDirectoryHandle(p);return await (await(await dir.getFileHandle(parts.at(-1))).getFile()).text()}
 catch(e){if(e.name==='NotFoundError')return null;throw e}
}))}
async function diagnostics(){
 let dir=await navigator.storage.getDirectory();
 try{for(const p of ['wasm-agent','workspace','.wasm-agent-debug'])dir=await dir.getDirectoryHandle(p);
  const rows=[];for await(const [name,h] of dir.entries())if(/^events-[0-3]\.jsonl$/.test(name))rows.push(...(await(await h.getFile()).text()).split('\n').filter(Boolean).map(JSON.parse));return rows;
 }catch(e){if(e.name==='NotFoundError')return [];throw e}
}
let browser,ctx,page;
(async()=>{
 fs.mkdirSync(output,{recursive:true});await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE});
 ctx=await browser.newContext({locale:'zh-TW',viewport:{width:1440,height:940},recordVideo:process.env.VIDEO?{dir:output,size:{width:1440,height:940}}:undefined});
 page=await ctx.newPage();page.setDefaultTimeout(45000);page.on('dialog',d=>d.accept());
 await page.addInitScript(()=>addEventListener('DOMContentLoaded',()=>{const style=document.createElement('style');style.textContent='#new-recovery{visibility:hidden!important}#key{-webkit-text-security:disc!important}';document.head.append(style)},{once:true}));
 const input=page.locator('#prompt:visible'),launch=page.locator('.design-launch'),issue=page.locator('.design-log [role=alert]');
 const preview=page.frameLocator('.design-canvas iframe').frameLocator('iframe[data-preview-guest]');
 const shot=async name=>{await page.screenshot({path:path.join(output,name+'.png')});if(process.env.VIDEO)await page.waitForTimeout(4000)};
 async function build(next,text,expectedError){
  const prior=turns.length,replies=await page.locator('.design-reply').count();mode=next;cursor=0;
  if(text!==undefined)await input.fill(text);
  await page.click('#send');
  const deadline=Date.now()+90000;
  while(Date.now()<deadline){
   const allow=page.locator('#permissions button[data-kind=allow_once]');if(await allow.isVisible()){await allow.click();approvals++}
   if(turns.length===prior+1 && cursor===turns.at(-1).actions.length+1 && await input.isEnabled() &&
     (expectedError?await issue.isVisible():await launch.isEnabled()))break;
   await page.waitForTimeout(150);
  }
  assert.equal(turns.length,prior+1);assert.equal(cursor,turns.at(-1).actions.length+1);
  assert.equal(await page.locator('.design-reply').count(),replies+(expectedError?0:1),'no successful reply for invalid manifest');
  if(expectedError){await issue.waitFor();assert.match(await issue.innerText(),expectedError)}else await page.locator('.design-launch:enabled').waitFor();
  return turns.at(-1);
 }
 await page.goto(origin);await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
 await page.click('#create-vault');await page.click('#private-inference');await page.fill('#provider-url',origin+'/v1');await page.fill('#provider-model','partial-replay');
 await page.fill('#provider-max','8192');await page.fill('#provider-context-limit','24576');await page.check('#vault-key-only');
 await page.click('#provider-form button[type=submit]');await page.click('#close-recovery');await page.waitForSelector('#mode:enabled');
 await page.click('#settings-toggle');await page.getByRole('tab',{name:'應用程式',exact:true}).click();await page.locator('label[for=debug-enabled]').click();
 await page.waitForFunction(()=>document.querySelector('#debug-enabled').checked);await page.click('#debug-level');await page.getByRole('option',{name:/Trace/}).click();
 await page.waitForFunction(()=>document.querySelector('#debug-level').value.includes('Trace'));await page.click('#settings-close');
 const fail=await build('partial','/skill mini-app '+firstPrompt,/缺少.*APP\.md/);
 check('initial partial: draft preserved, no valid preview or launch',await launch.isDisabled()&&(await input.inputValue()).includes(firstPrompt)&&await page.locator('.design-canvas iframe').count()===0);
 check('task_plan stays 0/4 until real verification',/0\/4/.test(await page.locator('.task-plan summary').innerText()));
 await page.click('.design-flow');check('partial plan not treated as validated',await page.locator('.design-map:visible .workflow-map').count()===0);await page.click('.design-preview');await shot('01-partial');
 assert.deepEqual(await page.evaluate(readFiles,[...fail.files.map(f=>f[0]),fail.dest]),[...fail.files.map(f=>f[1]),null]);check('partial OPFS files intact, no APP.md');
 const first=await build('first',undefined);assert.equal(first.dest,fail.dest);
 assert.deepEqual(await page.evaluate(readFiles,[fail.draft,fail.base+'theme.css',first.dest]),[fail.files[0][1],css,manifest(v1)]);
 await preview.getByRole('heading',{name:v1}).waitFor();check('retry same destination and real preview');await shot('02-first-preview');
 const ref=await build('reference',editPrompt,/缺少 APP\.md 引用的檔案：main\.js/);
 check('missing reference preserves prior preview and request',(await input.inputValue())===editPrompt&&await preview.getByRole('heading',{name:v1}).isVisible());
 assert.deepEqual(await page.evaluate(readFiles,[ref.dest,ref.base+'index.html',ref.base+'main.js']),[ref.files.at(-1)[1],partial,null]);await shot('03-missing-reference');
 // Explicitly submit a distinct request. Ensures a genuinely fresh revision
 // rather than accidentally continuing a stale model subturn/history message.
 const malformed=await build('malformed','請修正引用和流程',/APP\.md 格式未通過驗證/);
 assert.deepEqual(await page.evaluate(readFiles,[malformed.dest]),[malformed.files.at(-1)[1]]);
 check('malformed flow retains last valid preview',await preview.getByRole('heading',{name:v1}).isVisible());await page.click('.design-flow');
 assert.equal(await page.locator('.design-map:visible .workflow-map li').count(),3);assert.doesNotMatch(await page.locator('.design-map:visible').innerText(),/非法流程|未驗證的流程/);await page.click('.design-preview');await shot('04-invalid-flow');
 await build('final',undefined);await preview.getByRole('heading',{name:v2}).waitFor();await launch.click();
 const run=page.frameLocator('.app-run iframe').frameLocator('iframe[data-preview-guest]');await run.getByRole('heading',{name:v2}).waitFor();
 await run.getByRole('button',{name:'練習'}).click();assert.equal(await run.locator('output').innerText(),'完成');check('retry launches and works');await shot('05-launch');
 const deadline=Date.now()+4000;let rows=[];
 const reasons=['missing_manifest','missing_include','invalid_manifest'];
 do{rows=await page.evaluate(diagnostics);if(reasons.every(reason=>rows.some(r=>r.component==='designer'&&r.operation==='validate'&&r.status==='failed'&&r.reason===reason)))break;await page.waitForTimeout(200)}while(Date.now()<deadline);
 for(const reason of reasons)assert(rows.some(r=>r.component==='designer'&&r.operation==='validate'&&r.status==='failed'&&r.reason===reason),reason);
 const raw=JSON.stringify(rows);for(const text of ['APP.md','main.js','已完成這次練習修改。',firstPrompt,editPrompt,...turns.map(t=>t.dest)])assert(!raw.includes(text));
 check('Trace validation reasons present; no prompts, response or workspace paths');fs.writeFileSync(path.join(output,'diagnostics.json'),JSON.stringify(rows.filter(r=>r.component==='designer'&&r.operation==='validate'),null,2));assert.equal(faults.length,0);
})().catch(async e=>{console.error(e.message);process.exitCode=1;if(page)await page.screenshot({path:path.join(output,'failure.png')}).catch(()=>{})})
.finally(async()=>{await ctx?.close();await browser?.close();fs.writeFileSync(path.join(output,'result.json'),JSON.stringify({checks,requests,summaries,approvals,turns:turns.map(({mode,dest,draft})=>({mode,dest,draft})),faults},null,2));server.close();server.closeAllConnections()});
