// Exercise the production PWA and WASM with recorded local Qwen3-0.6B HTML.
// The loopback model stream, plans, tool choices and repair turn are scripted.
// The agent, workspace, approvals, opaque preview, diagrams and launch are real.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const dist = path.resolve(process.env.DIST || 'app/dist-release');
const output = path.resolve(process.env.OUTPUT || '../validation-e2e');
fs.mkdirSync(output, {recursive:true});
const fixture = name => fs.readFileSync(path.join(__dirname,'tests/fixtures',name+'.html.txt'),'utf8');
const shadow = fixture('qwen-shadowing');
const types = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.wasm':'application/wasm',
  '.json':'application/json','.webmanifest':'application/manifest+json','.svg':'image/svg+xml','.png':'image/png'};
let turn, cursor, requests=0, summaries=0, approvals=0;
const errors=[], destinations=[], writes=[];
function start(title, labels, html) {
  const steps = labels.map((label,i)=>({kind:['ui','script','result'][i],label}));
  turn = {plan:['# '+title,'- [ ] '+labels[2],'~~~flow',JSON.stringify(steps),'~~~'].join('\n'),html};
  cursor=0;
}
async function serve(req,res) {
  const url = new URL(req.url,'http://localhost');
  if(url.pathname==='/v1/models')
    return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({data:[{id:'mock-replay'}]}));
  if(req.method==='POST') {
    assert.equal(url.pathname,'/v1/chat/completions');
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks));
    assert.equal(body.model,'mock-replay');
    requests++;
    if(body.messages.some(m=>m.role==='user'&&JSON.stringify(m.content).includes('Please summarize the conversation history provided in the system prompt.'))) {
      summaries++; console.log('SUMMARY',summaries);
      const event={choices:[{index:0,delta:{role:'assistant',content:'Test fixture compacted history. Use the current app and current design plan.'},finish_reason:'stop'}]};
      return res.writeHead(200,{'Content-Type':'text/event-stream'}).end('data: '+JSON.stringify(event)+'\n\ndata: [DONE]\n\n');
    }
    if(cursor===0) {
      const text=JSON.stringify(body.messages.filter(message=>message.role==='user').at(-1));
      const dest=[...text.matchAll(/Destination: (app\/[a-f0-9]+\/APP\.md)/g)].at(-1)?.[1];
      const draft=text.match(/Design plan: (app\/[a-f0-9]+\/DESIGN-[a-f0-9]+\.md)/)?.[1];
      assert(dest && draft?.startsWith(dest.slice(0,-6)));
      destinations.push(dest);
      turn.prompt=body.messages.at(-1).content;
      turn.files=[[draft,turn.plan],[dest.replace('APP.md','index.html'),turn.html],
        [dest,turn.plan+'\n{{include index.html}}']];
    }
    const file=turn.files[cursor++];
    if(file) writes.push(file[0]);
    const delta=file ? {role:'assistant',tool_calls:[{index:0,id:'call'+requests,type:'function',
      function:{name:'write_file',arguments:JSON.stringify({path:file[0],content:file[1]})}}]} :
      {role:'assistant',content:'Mock replay of local model output.'};
    const chunk={id:'replay'+requests,object:'chat.completion.chunk',model:body.model,
      choices:[{index:0,delta,finish_reason:file?'tool_calls':'stop'}]};
    return res.writeHead(200,{'Content-Type':'text/event-stream'}).end('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n');
  }
  const file=path.resolve(dist,'.'+(url.pathname==='/'?'/index.html':decodeURIComponent(url.pathname)));
  if(!file.startsWith(dist+path.sep)||!fs.statSync(file,{throwIfNoEntry:false})?.isFile())
    return res.writeHead(404).end();
  res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream',
    'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp',
    'Cross-Origin-Resource-Policy':'same-origin'});
  fs.createReadStream(file).pipe(res);
}
const server=http.createServer((req,res)=>serve(req,res).catch(e=>{console.error(e);res.writeHead(500).end()}));
(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE});
  try {
    const page=await browser.newPage({locale:'zh-TW',viewport:{width:1440,height:940}});
    page.setDefaultTimeout(35000);
    page.on('pageerror',e=>{errors.push(e.message);console.log('Browser error',e.message)});
    const shot=async name=>{
      await page.screenshot({path:path.join(output,name+'.png')});
      if(process.env.E2E_HOLD_MS)await page.waitForTimeout(Number(process.env.E2E_HOLD_MS));
    };
    const input=page.locator('#prompt:visible');
    const launch=page.locator('.design-launch');
    const preview=page.frameLocator('.design-canvas iframe').frameLocator('iframe[data-preview-guest]');
    const build=async command=>{
      const before=requests-summaries;
      if(command)await input.fill((await page.locator('.app-designer').count() ? '' : '/skill mini-app ')+command);
      await page.click('#send');
      const end=Date.now()+65000;
      while(Date.now()<end) {
        const allow=page.locator('#permissions button[data-kind=allow_once]');
        if(await allow.isVisible()) { await allow.click(); approvals++; }
        if(requests-summaries===before+4 && await page.locator('.design-test:enabled').count() &&
            await page.locator('.design-reply').count() && await page.locator('.design-canvas').isVisible())break;
        await page.waitForTimeout(120);
      }
      assert.equal(requests-summaries,before+4);
      await page.locator('.design-test:enabled').waitFor();
    };
    await page.goto(origin);
    await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
    console.log('PWA',await page.locator('meta[name=wasm-agent-version]').getAttribute('content'));
    await page.click('#create-vault');
    await page.click('#private-inference');
    await page.fill('#provider-url',origin+'/v1');
    await page.fill('#provider-model','mock-replay');
    await page.fill('#provider-context-limit','24576');
    await page.fill('#provider-max','4096');
    await page.check('#vault-key-only');
    await page.click('#provider-form button[type=submit]');
    await page.click('#close-recovery');
    await page.locator('#mode:enabled').waitFor();

    const pageSource = script => '<!doctype html><html><body><h2>Startup fixture</h2><script>'+script+'</script></body></html>';
    const revision = script => start('Startup fixture',['Inspect','Evaluate','Report'],pageSource(script));
    const issue=page.locator('.design-script-error');
    const test = page.locator('.design-test');
    const testClose = page.locator('.app-close:visible');
    async function launchState(enabled) {
      await page.waitForFunction(expected => document.querySelector('.design-launch')?.disabled === !expected,enabled);
    }
    async function checkRuntime(script) {
      revision(script); await build('startup regression');
      await issue.waitFor();
      await launchState(false);
      await test.click(); await testClose.waitFor();
      await page.locator('.design-test-error').waitFor();
      await testClose.click();
      await launchState(false);
    }
    await checkRuntime("throw Error('private sync');");
    await shot('01-sync-failure');
    await checkRuntime("setTimeout(()=>Promise.reject(Error('private async')),80);");
    await shot('02-async-failure');
    // Host-only preview rejection, not a synthetic guest-generated marker.
    revision("window.wasmAgentApp.run('missing',{});");
    await build('preview host limitation');
    await issue.waitFor();
    await launchState(false);
    const ack=issue.locator('button').filter({hasText:'確認預覽限制'});
    await ack.waitFor();
    await ack.click();
    await launchState(true);
    // Test gets a real capability environment. An actual startup failure
    // overrides the earlier preview acknowledgement.
    await test.click(); await testClose.waitFor();
    await page.locator('.design-test-error').waitFor();
    await testClose.click();
    await launchState(false);
    await shot('03-test-overrides-preview');
    revision("if (!window.wasmAgentApp?.preview) throw Error('sandbox test failed');");
    await build('preview ready but Test failed');
    await launchState(true);
    await test.click(); await testClose.waitFor();
    await page.locator('.design-test-error').waitFor();
    await testClose.click();
    await launchState(false);
    await test.click(); await testClose.waitFor();
    await page.locator('.design-test-error').waitFor();
    await testClose.click();
    await launchState(false);
    await shot('04-ready-preview-test-failure');
    revision("document.querySelector('h2').dataset.ready='true';");
    await build('repaired startup');
    await launchState(true);
    await test.click(); await testClose.waitFor();
    await page.waitForTimeout(1200);
    await testClose.click();
    await launchState(true);
    await shot('05-ready-after-repair');
    assert.equal(requests-summaries,20);
    assert.equal(writes.length,15);
    assert.equal(new Set(writes.filter(p=>p.includes('/DESIGN-'))).size,5);
    assert.equal(approvals,15);
    console.log('PASS real PWA startup failures, host limitation acknowledgement, Test override and revision recovery');
  } finally {
    fs.writeFileSync(path.join(output,'report.json'),JSON.stringify({requests,summaries,approvals,writes,destinations,errors},null,2));
    await browser.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{server.close();server.closeAllConnections()});
