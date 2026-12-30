const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'/opt/codex/cua_node/lib/node_modules/playwright');
const dist=path.resolve(process.env.DIST||'app/dist-release'),output=path.resolve(process.env.OUTPUT||'../grant-e2e');
fs.mkdirSync(output,{recursive:true});
const files=(dest)=>[
['index.html','<!doctype html><html><body><h1>Recipe authorization test</h1><button id="run">Run recipe</button><button id="undeclared">Undeclared action</button><p id="result">Ready</p><script>let n=0;const show=document.getElementById("result");document.getElementById("run").onclick=async()=>{show.textContent="Running";try{show.textContent=await wasmAgentApp.run("tutor",{answer:"answer "+(++n)})}catch(e){show.textContent="Rejected: "+e.message}};document.getElementById("undeclared").onclick=async()=>{try{show.textContent=await wasmAgentApp.run("not-declared",{})}catch(e){show.textContent="Rejected: "+e.message}}</script></body></html>'],
['tutor.yaml','title: Recipe test\ndescription: Test repeated action approval\nparameters:\n- key: answer\n  input_type: string\n  requirement: required\n  description: Test answer\nprompt: |\n  Verify: {{ answer }}\n  Return a concise result.'],
['APP.md','# Recipe authorization test\n~~~actions\n{"tutor":{"recipe":"tutor.yaml"}}\n~~~\n~~~flow\n[{"kind":"ui","label":"Request"},{"kind":"recipe","label":"Evaluate","action":"tutor"},{"kind":"result","label":"Show result"}]\n~~~\n{{include index.html}}']
].map(([name,content])=>({path:dest.replace('APP.md',name),content}));
let d,nDesign=0,nRecipe=0,reqs=[],toolResults=[],phase='design',lastRecipe=0,errors=[];
const log=(s)=>console.log(new Date().toISOString(),s);
const server=http.createServer(async(req,res)=>{
 const u=new URL(req.url,'http://localhost');
 if(u.pathname==='/v1/models'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({object:'list',data:[{id:'fixture',object:'model',created:0}]}));return}
 if(u.pathname==='/v1/chat/completions'){
 const parts=[];for await(const c of req)parts.push(c);const j=JSON.parse(Buffer.concat(parts));reqs.push(j);let delta,finish;
 const tc=(name,args)=>({role:'assistant',tool_calls:[{index:0,id:'call'+reqs.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
 const say=content=>({role:'assistant',content});
 if(phase==='design'){
   d||=[...JSON.stringify(j.messages).matchAll(/Destination: (app\/[a-f0-9-]+\/APP\.md)/g)].at(-1)?.[1];
   if(!d){errors.push('missing design destination');res.writeHead(500);res.end();return}
   const data=files(d)[nDesign++];delta=data?tc('write_file',data):say('Built the test app.');
   if(!data)phase='recipe';
 }else{
   let last=j.messages.at(-1);
   if(last?.role==='tool'){toolResults.push(last.content);delta=say('RESULT '+lastRecipe)}
   else {nRecipe++;lastRecipe=nRecipe;log('actual model invocation '+nRecipe);
     if(nRecipe===2)delta=tc('write_file',{path:'.goose/recipes/grant-test-protected.yaml',content:'title: denied test preview\nprompt: Do not write this instruction file'});
     else delta=say('RESULT '+nRecipe);
   }
 }
 finish=delta.tool_calls?'tool_calls':'stop';res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({id:'fixture-'+reqs.length,object:'chat.completion.chunk',model:'fixture',choices:[{index:0,delta,finish_reason:finish}]})+'\n\ndata: [DONE]\n\n');return;
 }
 const name=path.resolve(dist,decodeURIComponent(u.pathname).replace(/^\/+/, '')||'index.html');
 if(!name.startsWith(dist+'/')||!fs.existsSync(name)||!fs.statSync(name).isFile())return res.writeHead(404).end();
 res.writeHead(200,{'content-type':{'.wasm':'application/wasm','.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml'}[path.extname(name)]||'application/octet-stream','Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Resource-Policy':'same-origin'});fs.createReadStream(name).pipe(res)
});
(async()=>{
 await new Promise(r=>server.listen(18893,'127.0.0.1',r));const origin='http://localhost:18893';
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox','--disable-dev-shm-usage'],env:{...process.env,HOME:output}});
 try{
 const page=await browser.newPage({locale:'zh-TW',viewport:{width:1280,height:850}});page.setDefaultTimeout(15000);page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.dismiss());
 const shot=async name=>{await page.screenshot({path:path.join(output,name+'.png')});log('screenshot '+name)};
 await page.goto(origin);await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
 await page.click('#create-vault');await page.click('#private-inference');await page.fill('#provider-url',origin+'/v1');await page.fill('#provider-model','fixture');await page.fill('#provider-max','2048');await page.fill('#provider-context-limit','24576');await page.check('#vault-key-only');await page.click('#provider-form button[type=submit]');await page.click('#close-recovery');
 await page.click('#new-session');await page.click('.session-ordinary');await page.waitForSelector('#prompt');await page.click('#local-sessions .shelf-open');await page.click('.project-create');
 const msg=page.locator('.design-discussion textarea:visible');await msg.fill('Create isolated recipe test for repeated approvals');await page.click('.design-send');
 let until=Date.now()+30000;while(Date.now()<until){const p=page.locator('#permissions button[data-kind=allow_once]');if(await p.isVisible())await p.click();if(await page.locator('.design-launch:enabled').count()&&!await msg.isDisabled())break;await page.waitForTimeout(80)}
 await page.locator('.design-launch:enabled').click();const iframe=page.frameLocator('.app-run iframe').frameLocator('iframe[data-preview-guest]');await iframe.locator('#run').waitFor();
 await iframe.locator('#run').click();const review=page.locator('.project-review');await review.waitFor();assert.equal(await review.locator('details[open]').count(),0);await shot('01-first-card-collapsed');await review.locator('summary').click();assert.match(await review.locator('details pre').innerText(),/--sha256 [a-f0-9]{64}.*answer 1/);await shot('02-expanded-on-demand');
 await review.locator('button').filter({hasText:/本次對話允許此動作|Allow this action in this conversation/}).click();await iframe.getByText('RESULT 1').waitFor({timeout:15000});assert.equal(nRecipe,1);await shot('03-first-result');
 await iframe.locator('#run').click();await page.locator('#permissions button[data-kind=reject_once]').waitFor();assert.equal(await review.count(),0);assert.equal(await page.locator('#permissions details[open]').count(),0);assert.match(await page.locator('#permissions').innerText(),/grant-test-protected|instruction|指令/);await shot('04-repeat-real-tool-approval-collapsed');
 const detail=page.locator('#permissions details').first();if(await detail.count()){await detail.locator('summary').click();await shot('05-risk-preview-expanded')}
 await page.locator('#permissions button[data-kind=reject_once]').click();await iframe.getByText('RESULT 2').waitFor();assert.equal(nRecipe,2);assert(toolResults.some(s=>/denied|拒絕/i.test(s)));await shot('06-repeat-result');
 await iframe.locator('#undeclared').click();await iframe.getByText(/Rejected/).waitFor();assert.equal(nRecipe,2);
 await page.locator('.app-revoke-grants').click();await page.locator('.app-revoke-grants').waitFor({state:'detached'});await iframe.locator('#run').click();await review.waitFor();assert.equal(await review.locator('details[open]').count(),0);await review.locator('button').first().click();await iframe.getByText(/Rejected/).waitFor();assert.equal(nRecipe,2);await shot('07-revoked-deny');
 // Set review mode through the actual ordinary conversation UI.
 await page.locator('.run-chat').click();await page.locator('#prompt').waitFor();await page.locator('#mode').selectOption('review');await page.waitForTimeout(500);await page.locator('.app-return').click();await iframe.locator('#run').waitFor();await iframe.locator('#run').click();await iframe.getByText('RESULT 3').waitFor();assert.equal(await review.count(),0);assert.equal(nRecipe,3);await shot('08-review-mode-takes-over');
 assert.deepEqual(errors,[]);fs.writeFileSync(path.join(output,'summary.json'),JSON.stringify({result:'PASS',actualModelRequests:reqs.length,actualRecipeRequests:nRecipe,toolResults,errors},null,2));log('PASS repeated app grant, raw detail collapse, nested risky approval, denial, undeclared action, revoke, review mode takeover');
 }finally{await browser.close();server.close()}
})().catch(e=>{log(e.stack);fs.writeFileSync(path.join(output,'failure.txt'),e.stack+'\n'+JSON.stringify({nRecipe,nDesign,errors,toolResults}));process.exitCode=1;server.close()});
