const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'/opt/codex/cua_node/lib/node_modules/playwright');
const dist=path.resolve(process.env.DIST||'app/dist-release'),output=path.resolve(process.env.OUTPUT||'../entry-e2e');fs.mkdirSync(output,{recursive:true});
let errors=[],requests=[],builds=[],cursor=0,dest,draft;
const plan='# Entry route test\n- [ ] Build application\n~~~flow\n[{"kind":"ui","label":"Request"},{"kind":"result","label":"Result"}]\n~~~';
const server=http.createServer(async(req,res)=>{
 const u=new URL(req.url,'http://localhost');
 if(u.pathname==='/v1/models')return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({object:'list',data:[{id:'fixture',object:'model'},{id:'fixture-next',object:'model'}]}));
 if(u.pathname==='/v1/chat/completions'){
  const chunks=[];for await(const c of req)chunks.push(c);
  const body=JSON.parse(Buffer.concat(chunks)),last=body.messages.at(-1),t=JSON.stringify(body.messages);requests.push(last?.role);
  const current=[...t.matchAll(/Destination: (app\/[a-f0-9]+\/APP\.md)/g)].at(-1)?.[1];
  let file,content;
  if(current){
   if(!cursor){dest=current;draft=[...t.matchAll(/app\/[a-f0-9]+\/DESIGN-[a-f0-9]+\.md/g)].at(-1)?.[0];builds.push({dest,prompt:last?.content,model:body.model});}
   const files=[[draft,plan],[dest.replace('APP.md','index.html'),'<!doctype html><html><body><h1>Route verified</h1></body></html>'],[dest,plan+'\n{{include index.html}}']];
   file=files[cursor++];if(!file){content='Built the app.';cursor=0}
  } else content='Normal skill or conversation handled.';
  const delta=file?{role:'assistant',tool_calls:[{index:0,id:'call'+requests.length,type:'function',function:{name:'write_file',arguments:JSON.stringify({path:file[0],content:file[1]})}}]}:{role:'assistant',content};
  return res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+JSON.stringify({id:'fixture-'+requests.length,object:'chat.completion.chunk',model:'fixture',choices:[{index:0,delta,finish_reason:file?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n');
 }
 const name=path.resolve(dist,decodeURIComponent(u.pathname).replace(/^\/+/, '')||'index.html');
 if(!name.startsWith(dist+'/')||!fs.existsSync(name)||!fs.statSync(name).isFile())return res.writeHead(404).end();
 res.writeHead(200,{'content-type':{'.wasm':'application/wasm','.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml'}[path.extname(name)]||'application/octet-stream','Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Resource-Policy':'same-origin'});fs.createReadStream(name).pipe(res)
});
(async()=>{
 await new Promise(r=>server.listen(18896,'127.0.0.1',r));const origin='http://localhost:18896';
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage'],env:{...process.env,HOME:output}});
 try{
  const page=await browser.newPage({locale:'zh-TW',viewport:{width:1440,height:980}});page.setDefaultTimeout(25000);page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.dismiss());
  const shot=name=>page.screenshot({path:path.join(output,name+'.png')});
  const prompt=page.locator('#prompt:visible'),designer=page.locator('.app-designer'),task=page.locator('.design-discussion textarea:visible');
  const back=async()=>{await page.click('.design-back');await designer.waitFor({state:'detached'});await prompt.waitFor();await page.waitForTimeout(200)};
  const settle=async()=>{const end=Date.now()+25000;while(Date.now()<end){const p=page.locator('#permissions button[data-kind=allow_once]');if(await p.isVisible())await p.click();if(await page.locator('.design-launch:enabled').count()&&!await task.isDisabled())return;await page.waitForTimeout(80)}throw Error('Designer never completed: '+await page.locator('.design-log').innerText())};
  await page.goto(origin);await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
  await page.click('#create-vault');await page.click('#private-inference');await page.fill('#provider-url',origin+'/v1');await page.fill('#provider-model','fixture');await page.fill('#provider-max','2048');await page.fill('#provider-context-limit','24576');await page.check('#vault-key-only');await page.click('#provider-form button[type=submit]');await page.click('#close-recovery');
  await page.click('#new-session');await page.click('.session-ordinary');await prompt.waitFor();
  // Compare the rendered toolbar (generated Mantine IDs are intentionally
  // ignored) and shared file/capability menu in both modes.
  const controls=()=>page.locator('.composer .controls').evaluate(el=>[...el.querySelectorAll('button,select')].map(e=>({
    id:e.id.startsWith('mantine-')?'popover':e.id,
    label:e.getAttribute('aria-label'),tag:e.tagName,
    options:e.tagName==='SELECT'?[...e.options].map(o=>o.value):undefined,
  })));
  const fileMenu=async()=>{
    const trigger=page.locator('.composer .controls button[aria-haspopup=dialog]').first();
    await trigger.click();
    const menu=page.locator('.composer-framework-popover:visible');
    await menu.waitFor();
    const labels=await menu.locator('button,label').allTextContents();
    await trigger.click();return labels;
  };
  const normalControls=await controls(),normalMenu=await fileMenu();
  // Blank command opens Designer, consumes no model request.
  await prompt.fill('/skill mini-app');await page.click('#send');await designer.waitFor();await task.waitFor();await page.waitForFunction(()=>!document.querySelector('.design-composer #prompt').disabled);assert.equal(await task.inputValue(),'');assert.equal(requests.length,0);assert.deepEqual(await controls(),normalControls);assert.deepEqual(await fileMenu(),normalMenu);await shot('01-blank-command-opens-designer');await back();assert.equal(await prompt.inputValue(),'');
  // Explicit Enter with arguments transfers and starts exactly once.
  await prompt.fill('/skill mini-app Build a listening app');await prompt.press('Enter');await designer.waitFor();await settle();assert.equal(builds.length,1);assert.match(builds[0].prompt,/Build a listening app/);assert.equal(requests.length,4);await page.frameLocator('.design-canvas iframe').frameLocator('iframe[data-preview-guest]').getByText('Route verified').waitFor();await shot('02-command-auto-build');await back();
  // Capability selection uses the same entry without inference and keeps source draft.
  await prompt.fill('Draft from ordinary conversation');await page.locator('.open-capabilities:visible').first().click();await page.fill('#cap-search','mini-app');await page.locator('.cap-hit').filter({hasText:/應用|mini-app|app/i}).first().click();await designer.waitFor();assert.equal(await task.inputValue(),'Draft from ordinary conversation');assert.equal(requests.length,4);await shot('03-capability-draft');await back();assert.equal(await prompt.inputValue(),'Draft from ordinary conversation');await prompt.fill('');
  // My Apps button and explicit Create share same dispatcher, then manual Send builds once.
  await page.click('#local-sessions .shelf-open');await page.click('.project-create');await designer.waitFor();assert.equal(requests.length,4);await task.fill('Create via My Apps');
  // Model/effort are the ordinary controls and mode changes stay in this
  // Designer conversation. A pasted attachment follows the actual build.
  await page.locator('.design-composer .model-menu-trigger').click();
  await page.fill('#model','fixture-next');await page.locator('#model').press('Enter');
  await page.waitForFunction(()=>document.querySelector('.model-menu-trigger').textContent.includes('fixture-next')&&!document.querySelector('#mode').disabled);
  if(!await page.locator('#effort').isVisible())await page.locator('.design-composer .model-menu-trigger').click();
  await page.locator('#effort').selectOption('high');
  await page.waitForFunction(()=>!document.querySelector('#mode').disabled);
  if(await page.locator('#effort').isVisible())await page.locator('.design-composer .model-menu-trigger').click();
  await page.locator('#mode').selectOption('auto');
  await page.waitForFunction(()=>document.querySelector('#mode').value==='auto'&&!document.querySelector('#mode').disabled);
  await task.evaluate(el=>{
    const event=new Event('paste',{bubbles:true,cancelable:true});
    Object.defineProperty(event,'clipboardData',{value:{items:[],getData:()=> 'x'.repeat(10001)}});
    el.dispatchEvent(event);
  });
  await page.locator('.queued-attachments .attachment-card').waitFor();
  await page.click('.design-send');await settle();assert.equal(builds.length,2);assert.match(builds[1].prompt,/Create via My Apps/);assert.match(builds[1].prompt,/workspace\/uploads\/pasted-/);assert.equal(builds[1].model,'fixture-next');assert.equal(await page.locator('.queued-attachments .attachment-card').count(),0);assert.notEqual(builds[0].dest,builds[1].dest);assert.equal(requests.length,8);await shot('04-library-create-build');await back();
  // Other skills and escaped commands stay in chat.
  await prompt.fill('/skill document-qa Explain the question');await page.click('#send');await page.locator('#history').getByText('Normal skill or conversation handled.').last().waitFor();assert.equal(await designer.count(),0);assert.equal(requests.length,9);
  await prompt.fill('//skill mini-app');await page.click('#send');await page.waitForFunction(()=>document.querySelectorAll('#history article[data-user="false"]').length>=2);assert.equal(await designer.count(),0);assert.equal(requests.length,10);
  // Chat-only mode opens the request as draft instead of silently running tools.
  await page.locator('#mode').selectOption('chat');await page.waitForTimeout(250);
  await prompt.fill('/skill mini-app Chat-only draft');await page.click('#send');await designer.waitFor();assert.equal(await task.inputValue(),'Chat-only draft');assert.equal(await page.locator('.design-send').isDisabled(),true);await task.press('Enter');await page.waitForTimeout(300);assert.equal(requests.length,10);await shot('05-chat-mode-no-inference');await back();assert.equal(await page.locator('#mode').inputValue(),'chat');
  assert.deepEqual(errors,[]);console.log('PASS blank command, exactly-once auto build, same capability/library entry, ordinary skills, escaped command, chat-only policy, return and draft preservation');
  fs.writeFileSync(path.join(output,'summary.json'),JSON.stringify({requests:requests.length,builds:builds.map(x=>x.dest),errors,result:'PASS'},null,2));
 }finally{await browser.close();server.close()}
})().catch(e=>{console.error(e);fs.writeFileSync(path.join(output,'failure.txt'),e.stack+'\n'+JSON.stringify({requests:requests.length,builds:builds.map(x=>x.dest),errors}));process.exitCode=1;server.close()});
