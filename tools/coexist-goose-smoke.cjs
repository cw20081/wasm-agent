// Real, unmodified Goose CLI + serve. Fake model only. All data is isolated in /tmp.
// The buffering proxy deliberately withholds SSE headers until a data event arrives.
const fs=require('fs'),os=require('os'),path=require('path'),http=require('http'),cp=require('child_process'),assert=require('assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
const root=path.resolve(__dirname,'..');
const delayedDelimiter=process.env.GOOSE_TEST_SSE_NO_DELIMITER==='1';
const dropList=process.env.GOOSE_TEST_DROP_LIST==='1';
const stallBytes=Number(process.env.GOOSE_TEST_STALL_BYTES||0);
const holdNewHttp=process.env.GOOSE_TEST_HOLD_NEW_HTTP==='1';
const switchStress=process.env.GOOSE_TEST_SWITCH_STRESS==='1';
const binary=process.env.GOOSE_TEST_BINARY||'goose';
const listen=server=>new Promise(r=>server.listen(0,'127.0.0.1',()=>r(server.address().port)));
const stop=server=>new Promise(r=>{server.closeAllConnections();server.close(r);});
const fixtureDir=fs.mkdtempSync(path.join(os.tmpdir(),'goose-coexist-'));
const workspace=path.join(fixtureDir,'original-project');fs.mkdirSync(workspace);
const streams=new Set();
const noisyFonts=[],protocolJs=[];
const secret='coexist-fake-secret',requests=[],frames=[],deletes=[],traces=[];let native,browser,page,model,proxy,site,releaseHeld,firstInitialize=true,nativeLog='';
function completion(res,text){res.setHeader('content-type','text/event-stream');for(const c of [{delta:{role:'assistant',content:text},finish_reason:null},{delta:{},finish_reason:'stop'}])res.write('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',choices:[{index:0,...c}],usage:{prompt_tokens:10,completion_tokens:3,total_tokens:13}})+'\n\n');res.end('data: [DONE]\n\n');}
(async()=>{try{
 model=http.createServer((req,res)=>{res.setHeader('Access-Control-Allow-Origin','*');res.setHeader('Access-Control-Allow-Headers','authorization,content-type');if(req.method==='OPTIONS'){res.end();return;}if(req.method==='GET'){res.setHeader('content-type','application/json');res.end(JSON.stringify({data:[{id:'fixture',object:'model'}]}));return;}let raw='';req.on('data',d=>raw+=d);req.on('end',()=>{const b=JSON.parse(raw);requests.push(b);const last=b.messages.at(-1),text=typeof last.content==='string'?last.content:JSON.stringify(last.content);if(text==='HOLD_LOCAL'){releaseHeld=()=>completion(res,'LOCAL_BACKGROUND_DONE');return;}completion(res,'REPLY '+b.model);});});
 const modelPort=await listen(model);
 const env={...process.env,XDG_CONFIG_HOME:path.join(fixtureDir,'config'),XDG_DATA_HOME:path.join(fixtureDir,'data'),XDG_STATE_HOME:path.join(fixtureDir,'state'),GOOSE_PROVIDER:'openai',GOOSE_MODEL:'server-fixture',OPENAI_HOST:`http://127.0.0.1:${modelPort}`,OPENAI_API_KEY:'fake-native-key',GOOSE_SERVER__SECRET_KEY:secret};
 const now=new Date().toISOString(),message={id:'cli-msg',role:'user',created:Math.floor(Date.now()/1000),content:[{type:'text',text:'PREEXISTING_CLI_HISTORY'}],metadata:{userVisible:true,agentVisible:true}};
 const historyCount=Number(process.env.GOOSE_TEST_HISTORY_COUNT||1);
 const history=historyCount>1?Array.from({length:historyCount},(_,i)=>({...message,id:'history-'+i,role:i%2?'assistant':'user',content:[{type:'text',text:(i===0?'PREEXISTING_CLI_HISTORY ':'')+'HISTORY_'+i+' 知識 ✓ ∑ ─ ☐ ↔'}]})):[message];
 const seed={id:'cli-source',name:'PREEXISTING_CLI_SESSION',user_set_name:true,session_type:'user',working_dir:workspace,created_at:now,updated_at:now,extension_data:{},message_count:history.length,conversation:history,goose_mode:'approve'};
 const seedFile=path.join(fixtureDir,'cli-session.json');fs.writeFileSync(seedFile,JSON.stringify(seed));
 cp.execFileSync(binary,['session','import',seedFile],{env,cwd:workspace,encoding:'utf8',timeout:20000});
 const seedCount=Number(process.env.GOOSE_TEST_SEED_COUNT||1);
 if(process.env.GOOSE_TEST_BULK_SEED==='1'){
   // Scale-only fixture rows in an isolated DB, after the original CLI import.
   // No production database or stock Goose source is changed.
   cp.execFileSync('python3',['-c',`
import pathlib,sqlite3,sys,tempfile
root=pathlib.Path(sys.argv[1]).resolve()
assert root.is_relative_to(pathlib.Path(tempfile.gettempdir()).resolve()) and root.name.startswith('goose-coexist-')
paths=list(root.rglob('sessions.db'));assert len(paths)==1
c=sqlite3.connect(paths[0]);c.row_factory=sqlite3.Row
source=dict(c.execute('select * from sessions').fetchone());columns=list(source)
query='insert into sessions ('+','.join(columns)+') values ('+','.join('?' for _ in columns)+')'
message_columns=[r[1] for r in c.execute('pragma table_info(messages)') if r[1]!='id']
messages=c.execute('select '+','.join(message_columns)+' from messages where session_id=?',(source['id'],)).fetchall()
message_query='insert into messages ('+','.join(message_columns)+') values ('+','.join('?' for _ in message_columns)+')'
for i in range(1,int(sys.argv[2])):
 row=dict(source);row['id']='fixture-archive-%05d'%i;row['name']='ARCHIVE_%s_某個正體中文對話'%i
 c.execute(query,[row[k] for k in columns])
 for message in messages:
  item=dict(zip(message_columns,message));item['session_id']=row['id'];c.execute(message_query,[item[k] for k in message_columns])
c.commit();c.close()
`,fixtureDir,String(seedCount)],{encoding:'utf8'});
 }else for(let index=1;index<seedCount;index++){
   const extra={...seed,name:'ARCHIVE_'+index+'_'+('English Tutor 正體中文 — 訂位任務 '.repeat(6))};
   fs.writeFileSync(seedFile,JSON.stringify(extra));cp.execFileSync(binary,['session','import',seedFile],{env,cwd:workspace,encoding:'utf8',timeout:20000});
 }

 const reserve=http.createServer();const nativePort=await listen(reserve);await stop(reserve);
 native=cp.spawn(binary,['serve','--port',String(nativePort),'--with-builtin','developer'],{env,cwd:workspace,stdio:['ignore','ignore','pipe']});native.stderr.on('data',d=>nativeLog+=d);
 for(let n=0;;n++){try{const r=await fetch(`http://127.0.0.1:${nativePort}/status`,{headers:{'X-Secret-Key':secret}});if(r.ok)break;}catch{}if(n>150)throw new Error('Stock Goose did not start: '+nativeLog);await new Promise(r=>setTimeout(r,100));}
 proxy=http.createServer((req,res)=>{
   if(req.method==='DELETE')deletes.push(req.url);
   let raw='';req.on('data',d=>raw+=d);req.on('end',()=>{
     if(req.method==='POST')frames.push(JSON.parse(raw));
     if(holdNewHttp&&req.method==='POST'&&JSON.parse(raw).method==='session/new')return;
     const upstream=http.request({hostname:'127.0.0.1',port:nativePort,path:req.url,method:req.method,headers:req.headers},reply=>{
       if(req.method==='GET'&&reply.headers['content-type']?.startsWith('text/event-stream')){
         streams.add(res);res.on('close',()=>streams.delete(res));let buffer='',flushed=false,wire='';const decoder=new(require('string_decoder').StringDecoder)('utf8');
         const output=data=>{if(!flushed){buffer+=data;if(buffer.includes('data:')){res.writeHead(reply.statusCode,reply.headers);res.write(buffer);buffer='';flushed=true;}}else res.write(data);};
         if(stallBytes){let initial=Buffer.alloc(0);reply.on('data',data=>{if(flushed)return;initial=Buffer.concat([initial,data]);if(initial.length>=stallBytes){res.writeHead(reply.statusCode,reply.headers);res.write(initial.subarray(0,stallBytes));flushed=true;initial=Buffer.alloc(0);}});reply.on('end',()=>res.end());res.on('close',()=>upstream.destroy());return;}
         reply.on('data',data=>{if(!delayedDelimiter&&!dropList){output(decoder.write(data));return;}wire+=decoder.write(data);let end;while((end=wire.indexOf('\n\n'))>=0){const event=wire.slice(0,end);wire=wire.slice(end+2);if(dropList&&event.split('\n').some(line=>{if(!line.startsWith('data:'))return false;try{return Array.isArray(JSON.parse(line.slice(5)).result?.sessions);}catch{return false;}}))continue;output(event+(delayedDelimiter?'\n':'\n\n'));}});
         reply.on('end',()=>res.end());res.on('close',()=>upstream.destroy());
       }else if(req.method==='POST'&&JSON.parse(raw).method==='initialize'&&firstInitialize){firstInitialize=false;setTimeout(()=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);},800);}else{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);}
     });upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});upstream.end(raw);
   });
 });
 const proxyPort=await listen(proxy),endpoint=`http://127.0.0.1:${proxyPort}/acp`;
 site=http.createServer((req,res)=>{const p=new URL(req.url,'http://local').pathname;const file=path.resolve(root,'app/dist','.'+(p==='/'?'/index.html':p));if(!file.startsWith(path.join(root,'app/dist')+'/')){res.writeHead(403).end();return;}res.setHeader('Cross-Origin-Opener-Policy','same-origin');res.setHeader('Cross-Origin-Embedder-Policy','require-corp');res.setHeader('content-type',file.endsWith('.wasm')?'application/wasm':file.endsWith('.js')?'text/javascript':file.endsWith('.json')?'application/json':file.endsWith('.css')?'text/css':'text/html');fs.createReadStream(file).on('error',()=>res.writeHead(404).end()).pipe(res);});
 const sitePort=await listen(site),origin=`http://127.0.0.1:${sitePort}`;
 const fixture=JSON.parse(cp.execFileSync('cargo',['run','--offline','--quiet','-p','broker','--example','ui_fixture','--',`http://127.0.0.1:${modelPort}/v1`],{cwd:root,encoding:'utf8'}));
 browser=await chromium.launch({headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--use-angle=swiftshader','--enable-unsafe-swiftshader']});
 const context=await browser.newContext({viewport:{width:1280,height:1000}});
 await context.addInitScript(v=>{Object.defineProperty(Navigator.prototype,'gpu',{get:()=>undefined,configurable:true});if(!localStorage.getItem('wasm-agent/vault/v1'))localStorage.setItem('wasm-agent/vault/v1',v);},fixture.vault);
 page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.text().startsWith('[ACP]'))traces.push(m.text());if(m.text().includes('[DEBUG] cosmic_text::font::fallback'))noisyFonts.push(m.text());});page.on('request',r=>{if(r.url().includes('goose-http.js'))protocolJs.push(r.url());});page.setDefaultTimeout(30000);
 await page.goto(origin+'/?ui=html');await page.waitForSelector('html[data-client-ready=true]');await page.fill('#key',fixture.recovery);await page.click('#recovery');await page.waitForFunction(()=>!document.querySelector('#send').disabled);
 async function send(text){await page.fill('#prompt',text);await page.click('#send');await page.waitForFunction(()=>!document.querySelector('#send').disabled);}
 await send('LOCAL_ORIGINAL');
 const localTitle=await page.locator('#sessions [aria-current=true]').textContent();
 await page.click('#settings-toggle');if(await page.isHidden('#settings'))await page.click('#settings-toggle');await page.selectOption('#backend','goose');await page.fill('#remote-url',endpoint);await page.fill('#remote-cwd','');await page.fill('#remote-secret',secret);await page.click('#save-remote');assert(await page.isEnabled('#send'),'connecting to server must not disable the local composer');
 if(dropList||stallBytes){
   await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('session/list: timed out'),{},{timeout:40000});
   assert(await page.isEnabled('#save-remote'),'failed connection can be retried');
   assert(traces.some(t=>t==='[ACP] session/list timeout'));assert(!frames.some(f=>f.method==='_wasm_agent/rpc/cancel'),'private cancellation never reaches stock Goose');
   if(stallBytes){assert((await page.textContent('#status')).includes(`${stallBytes} bytes, 1 chunks, 0 frames`),'UI identifies bytes received without a complete frame');assert(traces.some(t=>t.includes('receive state')&&t.includes(`${stallBytes} bytes`)));}
   await send('LOCAL_AFTER_REMOTE_TIMEOUT');assert.equal(requests.at(-1).model,'p5-main');assert.equal(deletes.length,0);assert.deepEqual(errors,[]);
   assert(!traces.some(t=>t.includes(secret)||t.includes('PREEXISTING_CLI_SESSION')||t.includes('fake-native-key')));
   assert(!traces.some(t=>t.includes(secret)||t.includes('PREEXISTING_CLI_HISTORY')));console.log(JSON.stringify({status:'PASS',stockGoose:true,missingListResponse:true,stalledBytes:stallBytes,boundedWait:true,localRemainsAvailable:true,noAutomaticDelete:true,safeDiagnostics:true}));return;
 }
 await page.waitForFunction(()=>document.querySelector('#remote-session-items').children.length>0);
 assert.equal(frames.filter(f=>f.method==='session/list').length,1,'initial catalog loads only one page');
 assert(await page.locator('#remote-session-items button').count()<=50,'catalog is genuinely paged');
 while(!(await page.textContent('#remote-session-items')).includes('PREEXISTING_CLI_SESSION')){
   assert(await page.isVisible('#more-sessions'),'remaining sessions have a continuation');
   await page.click('#more-sessions');await page.waitForFunction(()=>!document.querySelector('#more-sessions').disabled);
 }
 assert.equal(await page.textContent('#remote-title'),'Remote');assert.equal(await page.textContent('#local-title'),'Local');assert((await page.textContent('#local-session-items')).includes(localTitle));assert((await page.textContent('#remote-session-items')).includes('PREEXISTING_CLI_SESSION'));
 if(seedCount>50)assert(frames.filter(f=>f.method==='session/list').length>=2,'large fixture must fetch more than one page');
 assert(traces.some(t=>t==='[ACP] response ui-2 matched'),'SSE response matches pending list request');
 assert(traces.some(t=>t==='[ACP] session/list resolved'),'SSE response resumes Rust RPC future');
 assert((await page.textContent('#sessions')).includes(localTitle),'local and remote coexist');assert.equal(await page.inputValue('#executor'),'local','connecting a server never changes executor');assert(!frames.some(f=>f.method==='session/new'),'connect does not create a remote session');
 assert(!(await page.evaluate(()=>localStorage.getItem('wasm-agent/vault/v1'))).includes(secret));
 if(holdNewHttp){
   await page.click('#new-server-session');
   await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('Remote timeout: ACP POST'),{},{timeout:40000});
   assert(await page.isEnabled('#send'),'HTTP timeout releases HTML busy state');assert.equal(frames.filter(f=>f.method==='session/new').length,1,'new is never automatically retried');
   assert(traces.some(t=>t.startsWith('[ACP] transport error')));await send('LOCAL_AFTER_NEW_HTTP_TIMEOUT');assert.equal(requests.at(-1).model,'p5-main');
   // Exercise the same timeout through GPUI, where the user observed a stuck UI.
   await Promise.all([page.waitForEvent('load'),page.click('#lock')]);await page.waitForSelector('html[data-client-ready=true]');await page.goto(origin);await page.waitForSelector('textarea',{state:'attached'});await page.waitForTimeout(4000);
   await page.mouse.click(500,163);await page.keyboard.insertText(fixture.recovery);await page.waitForTimeout(200);await page.mouse.click(450,281);await page.waitForTimeout(2500);
   const before=frames.filter(f=>f.method==='session/new').length,beforeErrors=traces.filter(t=>t.startsWith('[ACP] transport error')).length;
   await page.mouse.click(195,100);
   for(let n=0;n<100&&frames.filter(f=>f.method==='session/new').length===before;n++)await page.waitForTimeout(100);
   assert.equal(frames.filter(f=>f.method==='session/new').length,before+1,'GPUI starts Remote new');
   for(let n=0;n<400&&traces.filter(t=>t.startsWith('[ACP] transport error')).length===beforeErrors;n++)await page.waitForTimeout(100);
   assert(traces.filter(t=>t.startsWith('[ACP] transport error')).length>beforeErrors,'GPUI gets HTTP timeout');
   await page.waitForTimeout(250);await page.keyboard.press('Control+k');await page.keyboard.type('GPUI_AFTER_NEW_TIMEOUT',{delay:20});await page.keyboard.press('Enter');
   for(let n=0;n<100&&!requests.some(b=>b.model==='p5-main'&&JSON.stringify(b.messages.at(-1).content).includes('GPUI_AFTER_NEW_TIMEOUT'));n++)await page.waitForTimeout(100);
   assert(requests.some(b=>b.model==='p5-main'&&JSON.stringify(b.messages.at(-1).content).includes('GPUI_AFTER_NEW_TIMEOUT')),'GPUI releases busy state and Local still works');
   assert.equal(deletes.length,0);assert.deepEqual(errors,[]);console.log(JSON.stringify({status:'PASS',stockGoose:true,pendingNewHttp:true,htmlBusyReleased:true,gpuiBusyReleased:true,noAutomaticRetry:true,noDelete:true}));return;
 }
 if(historyCount>1){
   await page.locator('#remote-session-items button').filter({hasText:'PREEXISTING_CLI_SESSION'}).click();await page.waitForFunction(()=>!document.querySelector('#send').disabled&&document.querySelector('#history').textContent.includes('HISTORY_119'));
   assert(!(await page.textContent('#history')).includes('PREEXISTING_CLI_HISTORY'),'initial replay is bounded');
   assert.equal(frames.find(f=>f.method==='session/load').params._meta.replayTail,40);
   await page.click('#older-history');await page.waitForFunction(()=>!document.querySelector('#send').disabled&&document.querySelector('#history').textContent.includes('HISTORY_40'));
   assert(!(await page.textContent('#history')).includes('PREEXISTING_CLI_HISTORY'));
   await page.click('#older-history');await page.waitForFunction(()=>!document.querySelector('#send').disabled&&document.querySelector('#history').textContent.includes('PREEXISTING_CLI_HISTORY'));
   assert(await page.isHidden('#older-history'));assert((await page.textContent('#history')).includes('知識 ✓ ∑ ─ ☐ ↔'));
   await send('CHECK_FULL_HISTORY');assert(JSON.stringify(requests.at(-1).messages).includes('PREEXISTING_CLI_HISTORY'),'agent retains its full server history');
   assert.equal(deletes.length,0);assert.deepEqual(errors,[]);console.log(JSON.stringify({status:'PASS',stockGoose:true,lazyHistory:true,replayTails:frames.filter(f=>f.method==='session/load').map(f=>f.params._meta.replayTail),fullAgentContext:true,unicodePreserved:true}));return;
 }
 await page.locator('#sessions button').filter({hasText:'PREEXISTING_CLI_SESSION'}).click();await page.waitForFunction(()=>document.querySelector('#history').textContent.includes('PREEXISTING_CLI_HISTORY'));
 const load=frames.find(f=>f.method==='session/load');assert.equal(load.params.cwd,workspace,'existing session cwd must be retained');
 if(switchStress){
   const archives=await page.locator('#remote-session-items button').filter({hasText:'ARCHIVE_'}).allTextContents();assert(archives.length>=8,'stress fixture needs eight distinct sessions');
   for(const title of archives){await page.locator('#remote-session-items button').filter({hasText:title}).click();await page.waitForFunction(()=>!document.querySelector('#send').disabled);await page.waitForTimeout(100);assert(streams.size<=2,'old session GETs must detach without exhausting HTTP/1.1 connections');}
   await page.locator('#remote-session-items button').filter({hasText:'PREEXISTING_CLI_SESSION'}).click();await page.waitForFunction(()=>!document.querySelector('#send').disabled);
 }
 await send('SERVER_EXISTING_CONTINUE');assert.equal(requests.at(-1).model,'server-fixture');
 // Same logical server conversation moves to local and then back to server.
 page.once('dialog',d=>d.accept());await page.selectOption('#executor','local');await page.waitForFunction(()=>!document.querySelector('#send').disabled&&document.querySelector('#executor').value==='local');
 assert((await page.textContent('#history')).includes('SERVER_EXISTING_CONTINUE'));await send('LOCAL_CONTINUATION_OF_SERVER');assert.equal(requests.at(-1).model,'p5-main');
 // Explicit Remote selection reconnects even when automatic connection is disabled.
 if(await page.isHidden('#settings'))await page.click('#settings-toggle');await page.selectOption('#backend','local');await page.click('#save-remote');await page.waitForFunction(()=>!document.querySelector('#save-remote').disabled);
 const beforeMetadata=traces.filter(t=>t.includes('page received:')).length;
 await Promise.all([page.waitForEvent('load'),page.click('#lock')]);await page.waitForSelector('html[data-client-ready=true]');await page.fill('#key',fixture.recovery);await page.click('#recovery');await page.waitForFunction(()=>!document.querySelector('#send').disabled);
 for(let n=0;n<100&&traces.filter(t=>t.includes('page received:')).length===beforeMetadata;n++)await page.waitForTimeout(100);
 assert(traces.filter(t=>t.includes('page received:')).length>beforeMetadata,'catalog metadata loads on unlock without pressing new');
 const beforeDemand=frames.filter(f=>f.method==='initialize').length;
 page.once('dialog',d=>d.accept());await page.selectOption('#executor','goose');await page.waitForFunction(()=>!document.querySelector('#send').disabled&&document.querySelector('#executor').value==='goose');
 assert.equal(frames.filter(f=>f.method==='initialize').length,beforeDemand,'Remote selection reuses the metadata connection');assert.equal(await page.textContent('#backend-status'),'Remote');
 assert((await page.textContent('#history')).includes('LOCAL_CONTINUATION_OF_SERVER'));await send('ROUNDTRIP_SERVER');assert.equal(requests.at(-1).model,'server-fixture');
 if(await page.isHidden('#settings'))await page.click('#settings-toggle');await page.selectOption('#backend','goose');await page.click('#save-remote');await page.waitForFunction(()=>!document.querySelector('#save-remote').disabled);
 // Reopening restores the same logical session and its executor after a round trip.
 await Promise.all([page.waitForEvent('load'),page.click('#lock')]);await page.waitForSelector('html[data-client-ready=true]');await page.fill('#key',fixture.recovery);await page.click('#recovery');await page.waitForFunction(()=>document.querySelector('#history').textContent.includes('ROUNDTRIP_SERVER'));assert.equal(await page.inputValue('#executor'),'goose');
 // A Remote action joins an automatic handshake instead of opening another connection.
 await page.locator('#local-session-items button').filter({hasText:localTitle}).click();await page.waitForFunction(()=>!document.querySelector('#send').disabled);
 await Promise.all([page.waitForEvent('load'),page.click('#lock')]);firstInitialize=true;const beforeJoin=frames.filter(f=>f.method==='initialize').length;
 await page.waitForSelector('html[data-client-ready=true]');await page.fill('#key',fixture.recovery);await page.click('#recovery');await page.waitForFunction(()=>!document.querySelector('#send').disabled);
 await page.click('#new-server-session');await page.waitForFunction(()=>!document.querySelector('#send').disabled&&document.querySelector('#backend-status').textContent==='Remote');assert.equal(frames.filter(f=>f.method==='initialize').length,beforeJoin+1,'concurrent callers share one connection attempt');
 // A local turn can run while another server session is selected and prompted.
 await page.locator('#sessions button').filter({hasText:localTitle}).click();await page.waitForFunction(()=>!document.querySelector('#send').disabled);await page.fill('#prompt','HOLD_LOCAL');await page.click('#send');
 for(let n=0;!releaseHeld&&n<100;n++)await page.waitForTimeout(50);assert(releaseHeld);
 await page.locator('#sessions button').filter({hasText:'PREEXISTING_CLI_SESSION'}).click();await page.waitForFunction(()=>!document.querySelector('#send').disabled);await send('SERVER_WHILE_LOCAL_RUNNING');
 releaseHeld();await page.waitForTimeout(300);await page.locator('#sessions button').filter({hasText:localTitle}).click();await page.waitForFunction(()=>document.querySelector('#history').textContent.includes('LOCAL_BACKGROUND_DONE'));
 // An expired transport is reconnected before an existing Remote session loads.
 for(const stream of [...streams])stream.destroy();await page.waitForTimeout(150);const beforeReconnect=frames.filter(f=>f.method==='initialize').length;
 await page.locator('#remote-session-items button').filter({hasText:'PREEXISTING_CLI_SESSION'}).click();await page.waitForFunction(()=>!document.querySelector('#send').disabled&&document.querySelector('#backend-status').textContent==='Remote');await send('AFTER_STREAM_DISCONNECT');assert.equal(requests.at(-1).model,'server-fixture');assert.equal(frames.filter(f=>f.method==='initialize').length,beforeReconnect+1,'closed peer is reconnected before loading');
 // Return to Local before the GPUI unlock check.
 await page.locator('#local-session-items button').filter({hasText:localTitle}).click();await page.waitForFunction(()=>!document.querySelector('#send').disabled);
 assert.equal(deletes.length,0,'connect, switch, import and task completion never DELETE the connection');
 await Promise.all([page.waitForEvent('load'),page.click('#lock')]);assert.equal(deletes.length,0,'lock detaches without disposing remote connection');
 await page.screenshot({path:'/tmp/goose-coexist-html.png'});
 await page.waitForSelector('html[data-client-ready=true]');await page.goto(origin);await page.waitForSelector('textarea',{state:'attached'});await page.waitForTimeout(4000);await page.mouse.click(500,163);await page.waitForTimeout(150);await page.keyboard.insertText(fixture.recovery);await page.waitForTimeout(200);await page.mouse.click(450,281);await page.waitForTimeout(2500);
 await page.keyboard.press('Control+k');await page.keyboard.insertText('GPUI_LOCAL_COEXIST');await page.keyboard.press('Enter');
 for(let n=0;n<80&&!requests.some(b=>b.model==='p5-main'&&JSON.stringify(b.messages.at(-1).content).includes('GPUI_LOCAL_COEXIST'));n++)await page.waitForTimeout(100);
 assert(requests.some(b=>b.model==='p5-main'&&JSON.stringify(b.messages.at(-1).content).includes('GPUI_LOCAL_COEXIST')),'GPUI local executor works with server connected');
 await page.waitForTimeout(700);const beforeLoad=frames.filter(f=>f.method==='session/load').length,beforeResolved=traces.filter(t=>t==='[ACP] session/load resolved').length;
 await page.evaluate(()=>{globalThis.__acpHeartbeat={last:performance.now(),max:0};setInterval(()=>{const h=globalThis.__acpHeartbeat,now=performance.now();h.max=Math.max(h.max,now-h.last);h.last=now;},100);});
 for(const y of [135,148,160,172,184,196,208,220,232,244]){await page.mouse.click(110,y);await page.waitForTimeout(350);if(frames.filter(f=>f.method==='session/load').length>beforeLoad)break;}
 if(frames.filter(f=>f.method==='session/load').length>beforeLoad){for(let n=0;n<100&&traces.filter(t=>t==='[ACP] session/load resolved').length===beforeResolved;n++)await page.waitForTimeout(100);assert(traces.filter(t=>t==='[ACP] session/load resolved').length>beforeResolved,'GPUI selection finishes loading');}
 // Final provider assertion below verifies selection even when a session was already loaded.
 await page.waitForTimeout(500);await page.keyboard.press('Control+k');await page.keyboard.type('GPUI_SERVER_COEXIST',{delay:20});await page.waitForTimeout(250);await page.keyboard.press('Enter');
 for(let n=0;n<80&&!requests.some(b=>b.model==='server-fixture'&&JSON.stringify(b.messages.at(-1).content).includes('GPUI_SERVER_COEXIST'));n++)await page.waitForTimeout(100);
 await page.screenshot({path:'/tmp/goose-coexist-gpui.png'});assert(requests.some(b=>b.model==='server-fixture'&&JSON.stringify(b.messages.at(-1).content).includes('GPUI_SERVER_COEXIST')),'GPUI remote executor routes to stock Goose');
 if(seedCount>=800){
   const beforeScroll=frames.filter(f=>f.method==='session/list').length;
   await page.mouse.move(230,140);await page.mouse.down();await page.mouse.move(230,600,{steps:12});await page.mouse.up();
   for(let n=0;n<100&&frames.filter(f=>f.method==='session/list').length===beforeScroll;n++)await page.waitForTimeout(100);
   assert(frames.filter(f=>f.method==='session/list').length>beforeScroll,'dragging the visible scrollbar lazily loads the next page');
   await page.waitForTimeout(500);
   const beforeNew=frames.filter(f=>f.method==='session/new').length,beforeDone=traces.filter(t=>t==='[ACP] session/new resolved').length,beforeCatalog=frames.filter(f=>f.method==='session/list').length;
   await page.mouse.click(195,100);
   for(let n=0;n<200&&traces.filter(t=>t==='[ACP] session/new resolved').length===beforeDone;n++)await page.waitForTimeout(100);
   assert.equal(frames.filter(f=>f.method==='session/new').length,beforeNew+1);assert.equal(frames.filter(f=>f.method==='session/list').length,beforeCatalog,'new must not reload the catalog');assert(traces.filter(t=>t==='[ACP] session/new resolved').length>beforeDone,'GPUI can create after 18-page listing');
   await page.waitForTimeout(1000);await page.keyboard.press('Control+k');await page.keyboard.type('GPUI_LARGE_NEW',{delay:20});await page.keyboard.press('Enter');
   for(let n=0;n<150&&!requests.some(b=>b.model==='server-fixture'&&JSON.stringify(b.messages.at(-1).content).includes('GPUI_LARGE_NEW'));n++)await page.waitForTimeout(100);
   assert(requests.some(b=>b.model==='server-fixture'&&JSON.stringify(b.messages.at(-1).content).includes('GPUI_LARGE_NEW')),'new Remote conversation can infer with 877 sessions');
 }
 const heartbeat=await page.evaluate(()=>globalThis.__acpHeartbeat.max);assert(heartbeat<5000,'GPUI must keep event loop responsive');

 assert.deepEqual(noisyFonts,[]);assert.deepEqual(protocolJs,[]);assert.deepEqual(errors,[]);console.log(JSON.stringify({status:'PASS',wasmAcp:true,lazyCatalog:true,quietFontFallback:true,stockGoose:true,largeSessionCount:seedCount,gpuiMaxHeartbeatGapMs:Math.round(heartbeat),delayedDelimiter,cliExistingSession:true,originalCwd:true,bufferedSse:true,coexist:true,groupedSessions:true,onDemandConnection:true,coalescedConnection:true,closedPeerRecovery:true,roundtrip:true,concurrentLocalServer:true,noAutomaticDelete:true,encryptedCredentials:true,restoreExecutor:true,gpui:true,fixtureDir}));
 }catch(e){console.error('ACP_TRACE',traces.slice(-30));console.error('ACP_METHODS',frames.map(f=>({id:f.id,method:f.method})));console.error('FIXTURE_GOOSE_LOG',nativeLog.slice(-5000));if(page){console.error('UI_STATUS',await page.textContent('#status').catch(()=>''));console.error('INPUT_STATE',await page.evaluate(()=>({active:document.activeElement?.tagName,inputs:[...document.querySelectorAll('textarea')].map(t=>({length:t.value.length,rect:t.getBoundingClientRect().toJSON()}))})).catch(()=>({})));await page.screenshot({path:'/tmp/goose-coexist-failure.png'}).catch(()=>{});}throw e;}
 finally{if(browser)await browser.close();if(native)native.kill('SIGTERM');for(const s of [proxy,site,model])if(s)await stop(s);}
})().catch(e=>{console.error(e);process.exitCode=1});
