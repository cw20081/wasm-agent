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
let turn, cursor, requests=0, approvals=0;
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
    if(cursor===0) {
      const text=JSON.stringify(body.messages);
      const dest=[...text.matchAll(/Destination: (app\/[a-f0-9]+\/APP\.md)/g)].at(-1)?.[1];
      const draft=[...text.matchAll(/app\/[a-f0-9]+\/DESIGN-[a-f0-9]+\.md/g)].at(-1)?.[0];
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
      const before=requests;
      if(command)await input.fill('/skill mini-app '+command);
      await page.click('#send');
      const end=Date.now()+65000;
      while(Date.now()<end) {
        const allow=page.locator('#permissions button[data-kind=allow_once]');
        if(await allow.isVisible()) { await allow.click(); approvals++; }
        if(requests===before+4 && await page.locator('.design-test:enabled').count() &&
            await page.locator('.design-reply').count() && await page.locator('.design-canvas').isVisible())break;
        await page.waitForTimeout(120);
      }
      assert.equal(requests,before+4);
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
    start('English Shadowing App',['Choose chapter','Compare text','Show feedback'],shadow);
    await build('建立 TOEIC 和 IELTS 三章跟讀練習，只比對文字。');
    await preview.getByText('Listen',{exact:true}).waitFor();
    await page.locator('.design-script-error').waitFor();
    const issue=page.locator('.design-script-error');
    await shot('01-shadowing');
    console.log('Qwen replay',JSON.stringify({launchEnabled:await launch.isEnabled(),
      issue:await issue.allTextContents(),requests}));
    assert(errors.some(e=>e.includes('normalizedText')));
    assert(await launch.isDisabled(),'Launch must not accept a script with a syntax error');
    assert(await issue.isVisible(),'Designer must explain the failure');
    assert.match(await issue.innerText(),/第 114 行/);
    assert.equal(requests,4);
    const draft=issue.locator('button');
    await input.fill('保留草稿');
    assert(await draft.isDisabled());
    await input.fill('');
    await draft.click();
    assert.match(await input.inputValue(),/SyntaxError/);
    assert(!(await input.inputValue()).includes('normalizedText'));
    await shot('02-review-before-send');
    assert.equal(requests,4,'Drafting a repair must not trigger inference');
    await page.click('.design-back');
    await page.locator('.app-designer').waitFor({state:'detached'});

    // Different app. The first Qwen output parses, but the formula and
    // input are wrong. Startup diagnostics cannot validate business logic.
    const warehouse = fixture('qwen-warehouse');
    const corrected = fixture('qwen-warehouse-repair');
    const revision = html => start('Warehouse Reorder Calculator',
      ['Enter stock','Calculate shortfall','Show the order quantity'],html);
    revision(warehouse);
    await build('建立倉庫補貨計算器，庫存低於 50 件時顯示應補數量。');
    await preview.getByRole('button',{name:'Calculate'}).waitFor();
    await page.locator('.design-launch:enabled').waitFor();
    assert.equal(await issue.count(),0);
    assert.notEqual(destinations[0],destinations[1]);
    await preview.getByRole('button',{name:'Calculate'}).click();
    const original=await preview.locator('#reorderNeeded').innerText();
    console.log('Unrepaired model output at stock 18:',original,'expected 32');
    assert.equal(original,'0');
    await shot('03-logic-error');

    // Fault injection in the mock repair turn: a truncated revision.
    // Never replace the app with handwritten HTML or execute it on the host.
    revision(corrected.replace('function updateReorder() {','function updateReorder( {'));
    await input.fill('庫存欄位要能編輯。18 件時應補 32 件，超過目標時不要補貨。');
    await build();
    await issue.waitFor();
    assert(await launch.isDisabled());
    assert.equal(destinations[2],destinations[1]);
    await shot('04-failed-revision');
    await draft.click();
    const repair=await input.inputValue();
    assert.match(repair,/SyntaxError/);
    assert.equal(requests,12);
    revision(corrected);
    await build();
    await page.locator('.design-launch:enabled').waitFor();
    assert(turn.prompt.includes(repair));
    assert.equal(destinations[3],destinations[2]);
    assert.equal(await issue.count(),0);
    assert.equal(requests,16);
    assert.equal(writes.length,12);
    assert.equal(approvals,12);

    const diagram=page.locator('.design-map:visible .project-diagram-node');
    const kinds=()=>diagram.evaluateAll(nodes=>nodes.map(n=>n.dataset.kind));
    await page.click('.design-flow');
    assert.deepEqual(await kinds(),['ui','script','result']);
    assert.equal(await page.locator('.design-map:visible svg g path').count(),2);
    await shot('05-flow');
    await page.click('.design-architecture');
    assert.deepEqual(await kinds(),['ui','script']);
    await shot('06-architecture');
    await launch.click();
    const run=page.frameLocator('.app-run iframe').frameLocator('iframe[data-preview-guest]');
    await run.locator('input#currentStock').waitFor();
    assert(await page.locator('.app-run .app-sandbox').isChecked());
    for(const [stock,expected] of [[18,32],[50,0],[70,0],[0,50]]){
      await run.locator('#currentStock').fill(String(stock));
      await run.getByRole('button',{name:'Calculate'}).click();
      assert.equal(await run.locator('#reorderNeeded').innerText(),String(expected));
      console.log('Launched stock',stock,'reorder',expected);
      if(stock===18||stock===70)await shot('07-stock-'+stock);
    }
    assert.equal(errors.length,2,'Only the two broken scripts should throw');
    console.log('PASS syntax block, manual repair, diagrams and sandboxed launch');
  } finally {
    fs.writeFileSync(path.join(output,'report.json'),JSON.stringify({requests,approvals,writes,destinations,errors},null,2));
    await browser.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{server.close();server.closeAllConnections()});
