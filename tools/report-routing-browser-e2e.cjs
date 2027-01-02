// Chromium release + real WASM, broker, OPFS and consent UI. Scripted
// System 1 decisions and provider HTTP/SSE. No remote model credentials.
// After a Trunk release build, run from the repository root:
// DIST=app/dist OUTPUT=$(mktemp -d) node tools/report-routing-browser-e2e.cjs
// Optionally set REPORT_SUMMARIZER to a trusted local module exporting a
// default function that takes the synthetic rates and returns one sentence.
// This only supplies the report text. All tool choices remain scripted.
// REPORT_429=1 tests a rate limit after an approved write, then manual recovery.
// REPORT_STREAM_DROP=1 cuts a live SSE response after the same write. Recovery
// reads the original file and explicitly invokes a provider/model-pinned recipe.
// REPORT_COMPANION=userscript (GM shim) or extension (EXTENSION_PATH) uses
// loopback port 8080. Set REPORT_CANCEL=1 to cancel a pending model open.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
const {snapshotDebugOpfs,debugRows,waitForDebugSnapshot,assertDebugSnapshotStable}=require('./debug-opfs-snapshot.cjs');
const dist=path.resolve(process.env.DIST||'app/dist');
const out=path.resolve(process.env.OUTPUT||fs.mkdtempSync(path.join(require('node:os').tmpdir(),'report-route-')));
fs.mkdirSync(out,{recursive:true});
const log=(...items)=>console.log(...items);
const errors=[], calls=[];
const routeCancel=process.env.REPORT_ROUTE_CANCEL==='1';
const companion=process.env.REPORT_COMPANION;
const dropStream=process.env.REPORT_STREAM_DROP==='1';
const partial='正在核對退貨率資料…';
let pendingStream;
if(companion)assert(['extension','userscript'].includes(companion));
let phase='setup',step=0,notifyOpen;
const rates='April 5%, May 3%';
const sse=data=>'data: '+JSON.stringify(data)+'\n\n';
async function provider(url,body,res) {
  const json=data=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(data));
  const model=body.model;
  const record={phase,url,model};
  calls.push(record);
  log('request',JSON.stringify(record));
  if(url==='/router/systemone') {
    assert.equal(model,'classify');
    if(phase==='cancel-route'){
      const timer=setTimeout(()=>res.writeHead(504).end(),15000);
      res.on('close',()=>{clearTimeout(timer);record.closed=true});
      notifyOpen();
      return;
    }
    const answers={};
    const high=phase==='report';
    const choices={task_demand:high?'reasoning_complex':'general_basic',priority:high?'quality':'cost',
      requirements:'none',color:'blue',fruit:'banana'};
    for(const [key,q] of Object.entries(body.questions)){
      const names=Object.keys(q.criteria);
      const choice=choices[key]||'system2';
      assert(names.includes(choice),key+' '+names);
      answers[key]={choice,probabilities:Object.fromEntries(names.map(k=>[k,Number(k===choice)]))};
    }
    record.demand=answers.task_demand?.choice;
    return json({answers});
  }
  if(phase==='cancel'){
    assert.equal(model,'brief-lite');
    notifyOpen();
    // Hold headers until the UI cancels. Keep the fixture bounded on failure.
    const timer=setTimeout(()=>res.writeHead(504).end(),15000);
    res.on('close',()=>{clearTimeout(timer);record.closed=true});
    return;
  }
  const stream=text=>res.writeHead(200,{'content-type':'text/event-stream'}).end(text);
  const history=JSON.stringify(body.messages);
  const last=body.messages.at(-1);
  if(url==='/analysis/v1/messages') {
    assert.equal(model,'analysis-pro');
    assert.equal(phase,'report');
    const values=history.match(/April 5%, May 3%/)?.[0];
    assert.equal(values,rates);
    const text=process.env.REPORT_SUMMARIZER
      ?await (await import(path.resolve(process.env.REPORT_SUMMARIZER))).default(values)
      :'Returns fell from 5% in April to 3% in May.';
    assert(text.includes('5%')&&text.includes('3%'));
    const event=(type,data)=>'event: '+type+'\n'+sse({type,...data});
    return stream(event('message_start',{message:{id:'analysis',type:'message',role:'assistant',model,content:[],stop_reason:null,usage:{input_tokens:32,output_tokens:0}}})+
      event('content_block_start',{index:0,content_block:{type:'text',text:''}})+
      event('content_block_delta',{index:0,delta:{type:'text_delta',text}})+event('content_block_stop',{index:0})+
      event('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:20}})+event('message_stop',{}));
  }
  assert.equal(url,'/quick/v1/chat/completions');
  assert.equal(model,'brief-lite');
  if(phase==='independent')assert(!history.includes(rates),'Previous report leaked into the new conversation');
  const n=step++;
  const tool=(name,args)=>{
    assert(body.tools.some(t=>t.function.name===name));
    record.tool=name;
    log('tool',phase,name);
    return {tool_calls:[{index:0,id:phase+'-'+n,type:'function',function:{name,arguments:JSON.stringify(args)}}]};
  };
  let delta;
  if(phase==='limited'||phase==='resume'){
    const writing=phase==='limited';
    if(n===0){
      delta=writing?tool('write_file',{path:'rates.txt',content:rates}):tool('read_file',{path:'rates.txt'});
    }else{
      assert.equal(n,1,'unexpected replay');
      assert.equal(last.role,'tool');
      assert.equal(last.tool_call_id,phase+'-0');
      if(writing){
        if(dropStream){
          // Keep the connection open until Chromium renders this exact chunk.
          // No finish_reason or [DONE] is sent before the socket is destroyed.
          pendingStream=res;
          record.status=200;
          res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'});
          res.write(sse({choices:[{index:0,delta:{role:'assistant',content:partial},finish_reason:null}]}));
          return;
        }
        // Over the broker's 120 s threshold. No same-provider retry is due,
        // and dispatching a tool already closed the route fallback window.
        record.status=429;
        log('429 after write_file result, Retry-After 1800');
        return res.writeHead(429,{'retry-after':'1800','content-type':'application/json'})
          .end(JSON.stringify({error:{type:'rate_limit_error',message:'Report quota exceeded'}}));
      }
      assert(JSON.stringify(last).includes(rates),'read_file did not recover the saved data');
      delta={content:'已從 rates.txt 讀回 '+rates};
    }
  }else if(n===0)delta=tool('load_skill',{name:'returns-review',arguments:phase});
  else {
    assert.equal(last.role,'tool');
    if(n===1) {
      assert(JSON.stringify(last).includes('RATES_POLICY'));
      delta=tool('write_file',{path:phase+'.md',content:phase==='independent'?'independent':rates});
    } else {
      assert.equal(n,2);
      const denied=JSON.stringify(last).includes('The user denied this action');
      assert.equal(denied,phase==='independent');
      delta={content:denied?'已拒絕寫入，不再重試。':'已處理 '+phase};
    }
  }
  return stream(sse({choices:[{index:0,delta:{role:'assistant',...delta},finish_reason:delta.tool_calls?'tool_calls':'stop'}]})+'data: [DONE]\n\n');
}
const server=http.createServer(async(req,res)=>{
  try {
    const url=new URL(req.url,'http://localhost').pathname;
    if(req.method==='POST'){
      const chunks=[];
      for await(const part of req)chunks.push(part);
      const source=Buffer.concat(chunks).toString();
      assert(!/hostTrace|traceHandle|traceparent/i.test(source+JSON.stringify(req.headers)));
      return await provider(url,JSON.parse(source),res);
    }
    const file=path.resolve(dist,'.'+(url==='/'?'/index.html':url));
    if(!file.startsWith(dist+path.sep)||!fs.statSync(file,{throwIfNoEntry:false})?.isFile())return res.writeHead(404).end();
    const types={'.wasm':'application/wasm','.html':'text/html','.css':'text/css','.js':'text/javascript','.json':'application/json','.svg':'image/svg+xml'};
    res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream',
      'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Resource-Policy':'same-origin'});
    fs.createReadStream(file).pipe(res);
  }catch(e){errors.push(e);console.error(e.message);res.writeHead(400).end('{}')}
});
async function setup({lane,dropStream}) {
  const {AcpClient}=await import('/runtime/browser_client.js');
  const cfg=(kind,route,model)=>JSON.stringify({kind,model,base_url:location.origin+route,requires_auth:true,extension_proxy:!!lane,userscript_proxy:lane==='userscript',extension_id:'auto',context_limit:128000,max_tokens:2048});
  const {recovery}=JSON.parse(await AcpClient.setupVault(cfg('openai','/default/v1','default-model'),'fixture','Default',true));
  const open=()=>AcpClient.unlockRecoveryLocal(recovery);
  let client=await open();
  for(const [name,kind,route,model] of [['Quick','openai','/quick/v1','brief-lite'],['Analysis','anthropic','/analysis','analysis-pro'],['Router','openai','/router/systemone','classify']]){
    client.saveProvider(name,cfg(kind,route,model),'fixture',true);
    await client.close();
    client=await open();
  }
  const profiles=JSON.parse(client.profiles());
  const id=name=>(profiles.entries||profiles.profiles||profiles).find(p=>p.name===name).id;
  client.selectProfile(id('Default'),true);
  await client.close();
  client=await open();
  const save=async(name,params)=>JSON.parse(await client.request('_wasm_agent/settings/'+name,JSON.stringify({action:'save',...params})));
  const capabilities={toolCalling:true,reasoning:true,contextTokens:128000};
  const candidates=[
    {profile:id('Quick'),model:'brief-lite',capabilities,ratings:{general:2,coding:2,reasoning:1,cost:1,latency:1}},
    {profile:id('Analysis'),model:'analysis-pro',capabilities,ratings:{general:5,coding:5,reasoning:5,cost:5,latency:4}},
  ];
  const blocked=async entries=>{try{await save('model-routes',{candidates:entries});return false}catch{return true}};
  if(!await blocked(candidates))throw Error('Routing without System 1');
  await save('system-one',{enabled:true,profile:id('Router'),model:'classify'});
  for(const field of ['profile','model']){
    if(!await blocked([{...candidates[0],[field]:''}]))throw Error('Missing '+field+' accepted');
  }
  if(!(await save('model-routes',{candidates})).effectiveEnabled)throw Error('Routing inactive');
  await client.close();
  wasmAgentSetJavaScriptEnabled(true);
  async function put(parts,text) {
    let d=await navigator.storage.getDirectory();
    const name=parts.pop();
    for(const part of ['wasm-agent','workspace','.goose',...parts])d=await d.getDirectoryHandle(part,{create:true});
    const writer=await(await d.getFileHandle(name,{create:true})).createWritable();
    await writer.write(text);
    await writer.close();
  }
  await put(['skills','returns-review','SKILL.md'],'---\nname: returns-review\ndescription: rates review\n---\nRATES_POLICY Check denominators before writing.');
  await put(['recipes','returns.yaml'],['title: Returns','description: Sample returns by month','prompt: |-',
    '  ```javascript',
    '  const rates = [["April",10,200],["May",9,300]].map(([month,n,d])=>month+" "+100*n/d+"%").join(", ");',
    '  await tools.write_file({path:"rates.txt",content:rates});',
    '  return rates;',
    '  ```',''].join('\n'));
  if(dropStream)await put(['recipes','analysis-pro.yaml'],[
    'title: Analysis Pro','description: Use the selected reporting profile',
    'prompt: Compare the two rates just read and summarize in one English sentence.',
    'settings:','  goose_provider: Analysis','  goose_model: analysis-pro',
  ].join('\n'));
  return recovery;
}
async function main(){
  await new Promise(resolve=>server.listen(companion?8080:0,'127.0.0.1',resolve));
  const ext=companion==='extension'?path.resolve(process.env.EXTENSION_PATH||'extension'):null;
  const context=await chromium.launchPersistentContext('',{
    locale:'zh-TW',viewport:{width:1280,height:900},executablePath:process.env.CHROMIUM_EXECUTABLE,
    ignoreDefaultArgs:ext?['--disable-extensions']:[],
    args:['--no-sandbox','--disable-dev-shm-usage',...(ext?['--disable-extensions-except='+ext,'--load-extension='+ext]:[])]});
  if(companion==='userscript'){
    // Production bundle. Only the manager's GM transport is emulated.
    const gm=()=>{window.GM={info:{scriptHandler:'Tampermonkey',version:'5.1.7000'},xmlHttpRequest(o){
      const controller=new AbortController();
      if(new URL(o.url).origin!==location.origin)throw Error('Expected loopback');
      fetch(o.url,{method:o.method,headers:o.headers,body:o.data,signal:controller.signal}).then(async r=>
        o.onload({status:r.status,finalUrl:r.url,responseText:await r.text()})).catch(o.onerror);
      return controller;
    }}};
    await context.addInitScript({content:'('+gm.toString()+')();\n'+fs.readFileSync('userscript/wasm-agent.user.js','utf8')});
  }
  const page=await context.newPage();
  page.setDefaultTimeout(45000);
  page.on('dialog',d=>d.accept());
  page.on('pageerror',e=>errors.push(e));
  const ready=()=>page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
  const shot=async name=>{await page.screenshot({path:path.join(out,name+'.png')});if(process.env.HOLD)await page.waitForTimeout(1500)};
  let unlocked=false;
  try{
    await page.goto('http://127.0.0.1:'+server.address().port);
    await ready();
    log('PWA',await page.locator('meta[name=wasm-agent-version]').getAttribute('content'));
    const recovery=await page.evaluate(setup,{lane:companion,dropStream});
    log('PASS route configuration gates');
    await page.reload();
    await ready();
    await page.fill('#key',recovery);
    await page.click('#recovery');
    await page.waitForSelector('#mode:enabled');
    unlocked=true;
    const approve=async()=>{
      if(await page.inputValue('#mode')!=='approve')await page.selectOption('#mode','approve');
      await page.waitForFunction(()=>document.querySelector('#mode:enabled')?.value==='approve');
    };
    await approve();
    const files=()=>page.evaluate(async()=>{
      let dir=await navigator.storage.getDirectory();
      for(const part of ['wasm-agent','workspace'])dir=await dir.getDirectoryHandle(part);
      const result={};
      for await(const [name,file] of dir.entries())if(file.kind==='file'&&/^(rates\.txt|draft\.md|final\.md|independent\.md)$/.test(name))result[name]=await(await file.getFile()).text();
      return result;
    });
    const permissions=[],refusals=[];
    const turn=async(name,text,kinds)=>{
      phase=name;step=0;
      const count=await page.locator('#history article[data-user=false]').count();
      await page.fill('#prompt',text);
      if(dropStream&&name==='report')await shot('04-explicit-recipe');
      await page.click('#send');
      const card=page.locator('#permissions .approval-card').first();
      let index=0;
      const end=Date.now()+90000;
      while(Date.now()<end){
        if(errors.length)throw errors[0];
        if(await card.isVisible()){
          const kind=kinds[index++];
          const title=await card.locator('h2').innerText();
          permissions.push({name,kind,title});
          log('permission',name,kind,title);
          await shot(name+'-'+index);
          assert(kind,'Unexpected permission '+name);
          await card.locator('button[data-kind='+kind+']').first().click();
        }
        if(await page.locator('#send:enabled').isVisible()&&await page.locator('#history article[data-user=false]').count()>count)break;
        await page.waitForTimeout(140);
      }
      log('end',name,(await page.locator('#history').innerText()).slice(-180));
      assert(Date.now()<end,'Timed out '+name);
      assert.equal(index,kinds.length);
      if(name==='report')assert.match(await page.locator('#history article[data-user=false]').last().innerText(),/5%.*3%/s);
      if(name==='decline'||name==='nested')refusals.push(await page.locator('.workflow-error p').last().innerText());
      await shot(name+'-end');
    };
    if(routeCancel){
      for(const name of ['cancel-route','cancel']){
        phase=name;step=0;
        const start=calls.length;
        const opened=new Promise(resolve=>{notifyOpen=resolve;});
        await page.fill('#prompt','分析退貨率，等候取消，不要修改檔案。');
        await page.click('#send');
        let timer;
        try{await Promise.race([opened,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('No pending request '+name)),30000)})]);}
        finally{clearTimeout(timer);}
        // Keep the provider deliberately pending. No new requests may start
        // after the stop, including after the routing timeout has elapsed.
        const before=calls.length;
        assert.deepEqual(calls.slice(start,before).map(c=>c.model),name==='cancel-route'?['classify']:['classify','classify','brief-lite']);
        await page.click('#cancel');
        await page.waitForSelector('#send:enabled',{timeout:10000});
        await page.waitForTimeout(4200);
        assert.equal(calls.length,before,'late classifier, inference, or fallback after Stop');
        assert.equal(calls.at(-1).closed,true,'pending transport was not aborted');
        assert.deepEqual(await files(),{});
        assert(!await page.locator('#permissions .approval-card').first().isVisible());
        await shot(name);
        log('PASS',name,'pending request aborted; no subsequent inference or fallback');
      }
      await turn('draft','載入 returns-review 技能並將退貨率草稿寫到 draft.md。',['allow_once','allow_once']);
      assert.equal((await files())['draft.md'],rates);
      assert.deepEqual(errors,[]);
      log('PASS cancellation is prompt-scoped; next turn succeeds');
      return;
    }
    if(process.env.REPORT_429||dropStream){
      assert(!companion,'Use the direct HTTP fixture for delivery failures');
      assert(!(process.env.REPORT_429&&dropStream),'Select one delivery failure');
      const saved=()=>page.evaluate(async()=>{
        let dir=await navigator.storage.getDirectory();
        for(const part of ['wasm-agent','workspace'])dir=await dir.getDirectoryHandle(part);
        const file=await (await dir.getFileHandle('rates.txt')).getFile();
        return {text:await file.text(),modified:file.lastModified};
      });
      const models=()=>calls.filter(c=>c.url!=='/router/systemone').map(c=>c.model);
      const first='將四月退貨率 5%、五月 3% 存成 rates.txt，然後確認結果。';
      phase='limited';
      await page.fill('#prompt',first);
      await page.click('#send');
      const card=page.locator('#permissions .approval-card').first();
      await card.waitFor();
      assert.match(await card.locator('h2').innerText(),/rates\.txt/);
      await shot('01-approve-write');
      await card.locator('button[data-kind=allow_once]').first().click();
      let checkpoint;
      if(dropStream){
        await page.locator('#stream').filter({hasText:partial}).waitFor({timeout:15000});
        checkpoint=await saved();
        assert.equal(checkpoint.text,rates);
        assert(pendingStream && !pendingStream.destroyed);
        await shot('02-partial-stream');
        pendingStream.destroy();
        log('HTTP 200: dropped socket after visible partial reply and verified OPFS write');
      }
      const alert=page.locator('.ui-error[role=alert]');
      await alert.waitFor();
      const message=await alert.innerText();
      log('visible error',message);
      await page.waitForSelector('#send:enabled');
      const before=await saved();
      assert.equal(before.text,rates);
      await shot(dropStream?'03-interrupted':'02-rate-limit');
      if(dropStream){
        assert.match(message,/network|connection|stream|fetch|網路|連線|串流/i);
        assert.deepEqual(before,checkpoint);
        assert.equal(await page.locator('#stream').innerText(),'','failed request still shows live output');
        assert.match(message,/回覆中斷/);
        assert(!await page.locator('#history').getByText(partial).count(),'partial reply persisted as an answer');
      }else assert.match(message,/429|rate.limit|quota exceeded|限流|請求過多/i);
      assert.equal(await page.inputValue('#prompt'),first);
      assert.deepEqual(models(),['brief-lite','brief-lite']);
      assert.equal(calls.at(-1).status,dropStream?200:429);
      assert(!await card.isVisible());
      log('PASS saved output, no silent fallback or repeat permission');
      await alert.locator('button').click();
      await turn('resume','請重試確認。只讀取 rates.txt，不要再次寫入。',['allow_once']);
      assert.deepEqual(models(),['brief-lite','brief-lite','brief-lite','brief-lite']);
      if(dropStream)log('user invocation: /recipe .goose/recipes/analysis-pro.yaml (Analysis / analysis-pro)');
      await turn('report',dropStream?'/recipe .goose/recipes/analysis-pro.yaml':'根據剛剛讀回的數據，分析兩個月退貨率的變化，寫成一行英文報告。',[]);
      assert.deepEqual(await saved(),before,'the original file changed');
      assert.deepEqual(calls.map(c=>c.tool).filter(Boolean),['write_file','read_file']);
      const demands=['general_basic','general_basic'];
      if(!dropStream)demands.push('reasoning_complex');
      assert.deepEqual(calls.map(c=>c.demand).filter(Boolean),demands);
      assert.deepEqual(models(),['brief-lite','brief-lite','brief-lite','brief-lite','analysis-pro']);
      assert.deepEqual(errors,[]);
      log('PASS manual read, unchanged bytes and mtime, new analysis routed to analysis-pro');
      return;
    }
    if(companion){
      const toggle=async on=>{
        await page.click('#settings-toggle');
        await page.getByRole('tab',{name:'應用程式',exact:true}).click();
        await page.locator('label[for=debug-enabled]').click();
        await page.waitForFunction(on=>document.querySelector('#debug-enabled').checked===on,on);
        if(on){
          await page.click('#debug-level');
          await page.getByRole('option',{name:/Trace/}).click();
          await page.waitForFunction(()=>document.querySelector('#debug-level').value.includes('Trace'));
        }
        await page.click('#settings-close');
      };
      // The model stream may close after [DONE] without pulling the bridge's EOF.
      // Its bridge must have become ready; non-stream replies complete directly.
      // Broker model-open spans still require a completed terminal for each open.
      const paired=(rows,component,operation,status)=>{
        const lane=rows.filter(r=>r.component===component&&r.operation===operation);
        const starts=lane.filter(r=>r.status==='started');
        return starts.length>0&&starts.every(start=>lane.some(r=>r.span===start.span&&status.includes(r.status)));
      };
      await toggle(true);
      await turn('independent','載入 returns-review 技能並試寫 independent.md。',['allow_once','reject_once']);
      assert.deepEqual(await files(),{});
      const records=debugRows(await waitForDebugSnapshot(page,snapshot=>{
        const rows=debugRows(snapshot);
        const active=rows.find(r=>r.component==='session'&&r.operation==='turn'&&r.status==='started');
        const remote=rows.filter(r=>r.component===companion&&r.operation==='bridge-http'&&r.status==='started');
        return active&&rows.some(r=>r.component==='session'&&r.operation==='turn'&&r.status==='completed'&&r.correlation===active.correlation)&&
          remote.length>=calls.filter(c=>c.phase==='independent').length&&paired(rows,companion,'bridge-http',['ready','completed'])&&
          rows.filter(r=>r.component==='broker'&&r.operation==='model-open'&&r.status==='completed').length>=3&&
          paired(rows,'broker','model-open',['completed'])&&rows.some(r=>r.operation==='deny'&&r.correlation===active.correlation);
      },{allowMissing:true}).catch(async error=>{
        const rows=debugRows(await page.evaluate(snapshotDebugOpfs,{allowMissing:true}));
        const summary=Object.create(null);
        for(const row of rows){const key=[row.component,row.operation,row.status].join(':');summary[key]=(summary[key]||0)+1;}
        console.error('Companion trace checkpoint counts',JSON.stringify(summary));
        throw error;
      }));
      fs.writeFileSync(path.join(out,'trace.json'),JSON.stringify(records,null,2));
      const active=records.find(r=>r.component==='session'&&r.operation==='turn'&&r.status==='started');
      const remote=records.filter(r=>r.component===companion&&r.operation==='bridge-http');
      const spans=records.filter(r=>r.component==='broker'&&r.operation==='model-open');
      log('companion',companion,'HTTP',remote.length,'broker',spans.length,'bound',remote.filter(r=>r.session).length);
      assert(active?.session && remote.length);
      const expectedBridge=calls.filter(c=>c.phase==='independent');
      const bridgeStarts=remote.filter(r=>r.status==='started');
      assert.equal(bridgeStarts.length,expectedBridge.length);
      assert.equal(new Set(bridgeStarts.map(r=>r.span)).size,expectedBridge.length);
      let streamPairs=0,replyPairs=0;
      for(const start of bridgeStarts){
        assert(start.span);
        const paired=remote.filter(r=>r.span===start.span);
        assert.equal(paired.filter(r=>r.status==='connected').length,1);
        const ready=paired.filter(r=>r.status==='ready').length;
        const completed=paired.filter(r=>r.status==='completed').length;
        assert(ready<=1&&completed<=1&&ready+completed>=1);
        if(ready) streamPairs++; else replyPairs++;
      }
      assert.equal(streamPairs,expectedBridge.filter(c=>c.url!=='/router/systemone').length);
      assert.equal(replyPairs,expectedBridge.filter(c=>c.url==='/router/systemone').length);
      assert(remote.every(r=>bridgeStarts.some(start=>start.span===r.span)));
      assert([...remote,...spans].every(r=>r.session===active.session&&r.correlation===active.correlation));
      assert.equal(spans.filter(r=>r.status==='completed').length,3);
      assert(records.some(r=>r.operation==='deny'&&r.correlation===active.correlation));
      assert(!/returns-review|independent|fixture|private|127\.0\.0\.1|bearer|local:s-/i.test(JSON.stringify(records)));
      if(process.env.REPORT_CANCEL){
        phase='cancel';
        const opened=new Promise(resolve=>{notifyOpen=resolve;});
        await page.fill('#prompt','分析退貨率並等候取消。');
        await page.click('#send');
        let timer;
        try{
          await Promise.race([opened,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('No pending model request')),30000)})]);
        }finally{clearTimeout(timer);}
        await page.click('#cancel');
        await page.waitForSelector('#send:enabled');
        await shot('cancelled');
        const after=debugRows(await waitForDebugSnapshot(page,snapshot=>{
          const rows=debugRows(snapshot);
          const last=rows.filter(r=>r.component==='session'&&r.operation==='turn'&&r.status==='started').at(-1);
          if(!last||last.correlation===active.correlation)return false;
          const cancelled=rows.filter(r=>r.correlation===last.correlation);
          return ['turn','model-open','bridge-http'].every(op=>cancelled.some(r=>r.operation===op&&r.status==='cancelled'));
        }));
        fs.writeFileSync(path.join(out,'cancel.json'),JSON.stringify(after,null,2));
        const last=after.filter(r=>r.operation==='turn'&&r.status==='started').at(-1);
        assert(last.session===active.session && last.correlation!==active.correlation);
        const cancelled=after.filter(r=>r.correlation===last.correlation);
        log('cancel',cancelled.map(r=>r.operation+'='+r.status).join(' '));
        for(const op of ['turn','model-open','bridge-http'])
          assert(cancelled.some(r=>r.operation===op&&r.status==='cancelled'),op);
      }
      await toggle(false);
      const before=await page.evaluate(snapshotDebugOpfs);
      await turn('draft','載入 returns-review 技能並將退貨率草稿寫到 draft.md。',['allow_once','allow_once']);
      await assertDebugSnapshotStable(page,before);
      log('PASS bound broker, HTTP and denial. Disabled second turn appended zero records.');
      return;
    }
    const cmd='/recipe .goose/recipes/returns.yaml';
    await turn('decline',cmd,['reject_once']);
    assert.deepEqual(await files(),{});
    await turn('nested',cmd,['allow_always','reject_once']);
    assert.deepEqual(await files(),{});
    await turn('retry',cmd,['allow_always']);
    assert.deepEqual(await files(),{'rates.txt':rates});
    assert.equal(calls.length,0);
    await turn('draft','載入 returns-review 技能並將退貨率草稿寫到 draft.md。',['allow_always']);
    assert.equal((await files())['draft.md'],rates);
    await turn('final','再用 returns-review 核對計算，另存 final.md。',[]);
    assert.equal((await files())['final.md'],rates);
    await turn('report','請仔細審核資料，撰寫一行英文退貨率分析，保留兩個月的百分比。',[]);
    await page.click('#new-session');
    await page.click('.session-ordinary');
    await page.waitForSelector('#mode:enabled');
    await page.waitForFunction(()=>document.querySelector('#history') && !document.querySelector('#history').textContent.includes('draft.md'));
    await approve();
    await turn('independent','新任務，請用 returns-review 技能建立 independent.md。',['allow_once','reject_once']);
    assert(!('independent.md' in await files()));
    for(const name of ['draft','final','report','independent']){
      const requests=calls.filter(c=>c.phase===name);
      const high=name==='report';
      assert.deepEqual(requests.map(r=>r.demand).filter(Boolean),[high?'reasoning_complex':'general_basic']);
      assert.deepEqual(requests.filter(r=>r.url!=='/router/systemone').map(r=>r.model),
        high?['analysis-pro']:['brief-lite','brief-lite','brief-lite']);
    }
    assert.deepEqual(errors,[]);
    const evidence={permissions,refusals,files:await files()};
    fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(evidence,null,2));
    log('PASS two providers, two conversations, files, grants and manual retry');
    const issues=[];
    const zh=JSON.parse(fs.readFileSync(path.resolve(__dirname,'../crates/ui-i18n/locales/zh-Hant.json')));
    if(refusals.some(t=>t!==zh['ui.review.denied']))issues.push('unlocalized recipe refusal');
    const skills=permissions.filter(p=>['draft','independent'].includes(p.name)&&p.kind!=='reject_once');
    assert.equal(skills.length,2);
    if(skills.some(p=>p.title!==zh['auth.load_skill'].replace('{name}','"returns-review"')))issues.push('skill name missing');
    assert.deepEqual(issues,[]);
    log('PASS localized denials and named skill cards');
  }catch(e){
    if(unlocked){await shot('failure');log('status',(await page.locator('#history').innerText()).slice(-220))}
    throw e;
  }finally{
    fs.writeFileSync(path.join(out,'requests.json'),JSON.stringify(calls,null,2));
    pendingStream?.destroy();
    await context.close();
  }
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close());
