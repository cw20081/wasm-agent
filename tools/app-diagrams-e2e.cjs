const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'/opt/codex/cua_node/lib/node_modules/playwright');
const dist=path.resolve(process.env.DIST||'app/dist-release'),output=path.resolve(process.env.OUTPUT||'../diagram-e2e');
fs.mkdirSync(output,{recursive:true});
const steps=[
 {kind:'ui',label:'Record audio'},
 {kind:'condition',label:'Score passes?',branches:{Retry:1,Continue:3}},
 {kind:'recipe',label:'Tutor evaluation',action:'coach'},
 {kind:'tool',label:'Dictionary',action:'coach',target:'mcp_call_tool: dictionary/lookup'},
 {kind:'skill',label:'Review skill',action:'review'},
 {kind:'sub-agent',label:'Review delegate',action:'review'},
 {kind:'acp',label:'Connected specialist',action:'external'},
 {kind:'result',label:'Show feedback'}
];
const plan='# Speaking practice\n- [ ] Complete a turn\n~~~actions\n{"coach":{"recipe":"coach.yaml"},"review":{"skill":"delegation"},"external":{"acp":"Specialist"}}\n~~~\n~~~flow\n'+JSON.stringify(steps)+'\n~~~';
let destination,draft,requests=0,unblock,errors=[],results=[];
const pause=new Promise(resolve=>{unblock=resolve});
const server=http.createServer(async(req,res)=>{
 const u=new URL(req.url,'http://localhost');
 if(u.pathname==='/v1/models')return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({object:'list',data:[{id:'fixture',object:'model'}]}));
 if(u.pathname==='/v1/chat/completions'){
   const chunks=[];for await(const c of req)chunks.push(c);
   const body=JSON.parse(Buffer.concat(chunks));requests++;const t=JSON.stringify(body.messages);
   destination||=[...t.matchAll(/Destination: (app\/[a-f0-9]+\/APP\.md)/g)].at(-1)?.[1];
   draft||=[...t.matchAll(/app\/[a-f0-9]+\/DESIGN-[a-f0-9]+\.md/g)].at(-1)?.[0];
   if(!destination||!draft){errors.push('missing destination/draft');return res.writeHead(500).end()}
   results.push(...body.messages.filter(m=>m.role==='tool').map(m=>m.content));
   const entries=[
    [draft,plan],
    [destination.replace('APP.md','index.html'),'<!doctype html><html><body><h1>Practice</h1></body></html>'],
    [destination.replace('APP.md','coach.yaml'),'title: Coach\ndescription: Review\nprompt: Review the learner.'],
    [destination,plan+'\n{{include index.html}}']
   ];
   if(requests===2)await pause; // real draft tool result has arrived, final APP.md not written
   const file=entries[requests-1];
   const delta=file?{role:'assistant',tool_calls:[{index:0,id:'call'+requests,type:'function',function:{name:'write_file',arguments:JSON.stringify({path:file[0],content:file[1]})}}]}:{role:'assistant',content:'Built the practice app.'};
   return res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+JSON.stringify({id:'fixture-'+requests,object:'chat.completion.chunk',model:'fixture',choices:[{index:0,delta,finish_reason:file?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n');
 }
 const name=path.resolve(dist,decodeURIComponent(u.pathname).replace(/^\/+/, '')||'index.html');
 if(!name.startsWith(dist+'/')||!fs.existsSync(name)||!fs.statSync(name).isFile())return res.writeHead(404).end();
 res.writeHead(200,{'content-type':{'.wasm':'application/wasm','.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml'}[path.extname(name)]||'application/octet-stream','Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Resource-Policy':'same-origin'});fs.createReadStream(name).pipe(res)
});
(async()=>{
 await new Promise(r=>server.listen(18895,'127.0.0.1',r));
 const origin='http://localhost:18895';
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox','--disable-dev-shm-usage'],env:{...process.env,HOME:output}});
 try{
  const page=await browser.newPage({locale:'zh-TW',viewport:{width:1440,height:1000}});page.setDefaultTimeout(20000);page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.dismiss());
  const shot=name=>page.screenshot({path:path.join(output,name+'.png')});
  await page.goto(origin);await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
  await page.click('#create-vault');await page.click('#private-inference');await page.fill('#provider-url',origin+'/v1');await page.fill('#provider-model','fixture');await page.fill('#provider-max','2048');await page.fill('#provider-context-limit','24576');await page.check('#vault-key-only');await page.click('#provider-form button[type=submit]');await page.click('#close-recovery');
  await page.click('#new-session');await page.click('.session-ordinary');await page.waitForSelector('#prompt');await page.click('#local-sessions .shelf-open');await page.click('.project-create');
  const msg=page.locator('.design-discussion textarea:visible');await msg.fill('Create an isolated speaking-practice app');await page.click('.design-send');
  const deadline=Date.now()+20000;while(Date.now()<deadline&&requests<2){const p=page.locator('#permissions button[data-kind=allow_once]');if(await p.isVisible())await p.click();await page.waitForTimeout(80)}
  assert.equal(requests,2);
  await page.locator('.design-map:visible .project-diagram-node').first().waitFor();
  assert(await msg.isDisabled());assert.equal(await page.locator('.design-launch:enabled').count(),0);
  assert.equal(await page.locator('.design-map:visible .project-diagram-node').count(),8);
  assert.equal(await page.locator('.design-map:visible svg g path').count(),8);
  await shot('01-live-flow');
  await page.click('.design-architecture');await page.locator('.design-map:visible [data-kind=mcp]').waitFor();
  for(const kind of ['recipe','skill','sub-agent','acp','mcp'])assert(await page.locator('.design-map:visible [data-kind='+kind+']').count());
  assert(await msg.isDisabled());await shot('02-live-architecture');
  unblock();
  while(Date.now()<deadline+15000){const p=page.locator('#permissions button[data-kind=allow_once]');if(await p.isVisible())await p.click();if(await page.locator('.design-launch:enabled').count()&&!await msg.isDisabled())break;await page.waitForTimeout(80)}
  await page.locator('.design-launch:enabled').waitFor();await page.click('.design-architecture');await page.locator('.design-map:visible [data-kind=mcp]').waitFor();await shot('03-final-architecture');
  await page.click('.design-flow');await page.locator('.design-map:visible .project-diagram-node').nth(1).click();assert.match(await page.locator('.design-focus').innerText(),/Score passes/);
  await page.click('.design-launch');await page.frameLocator('.app-run iframe').frameLocator('iframe[data-preview-guest]').getByText('Practice').waitFor();await page.click('.project-plan');await page.locator('.app-run .project-diagram-node[data-kind=mcp]').waitFor();await shot('04-launched-plan');
  assert.deepEqual(errors,[]);console.log('PASS actual real-tool draft, busy flow and architecture, final graph, selection, app plan');
  fs.writeFileSync(path.join(output,'summary.json'),JSON.stringify({requests,results,errors,verified:'live draft before APP.md, final graph, focus, launched plan'},null,2));
 }finally{unblock();await browser.close();server.close()}
})().catch(e=>{console.error(e);fs.writeFileSync(path.join(output,'failure.txt'),e.stack+'\n'+JSON.stringify({requests,errors,results}));process.exitCode=1;server.close()});
