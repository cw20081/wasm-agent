// Chromium + production PWA/WASM. Local scripted model checks the expanded
// skill prompt. No workspace seeding or direct skill RPCs from this test.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const dist=path.resolve(process.env.DIST||'app/dist');
const output=path.resolve(process.env.OUTPUT||'../custom-skill');
fs.mkdirSync(output,{recursive:true});
const name='shift-brief', original='List stock changes.', revised='List stock changes and owners.';
const errors=[];
let calls=0;
const types = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.wasm':'application/wasm',
  '.json':'application/json','.webmanifest':'application/manifest+json','.svg':'image/svg+xml','.png':'image/png'};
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
    calls++;
    const prompt=JSON.stringify(body.messages);
    assert(prompt.includes(revised) && prompt.includes('Depot 17'));
    const delta={role:'assistant',content:'Depot 17 summary confirmed'};
    const chunk={id:'replay'+calls,object:'chat.completion.chunk',model:body.model,
      choices:[{index:0,delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}]};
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
const server=http.createServer((req,res)=>serve(req,res).catch(e=>{errors.push(e.message);console.error(e);res.writeHead(500).end()}));
(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE});
  const page=await browser.newPage({locale:'zh-TW',viewport:{width:1280,height:900}});
  page.setDefaultTimeout(24000);
  page.on('pageerror',e=>errors.push(e.message));
  const shot=async label=>{
    await page.screenshot({path:path.join(output,label+'.png')});
    console.log(label);
    if(process.env.E2E_HOLD_MS)await page.waitForTimeout(Number(process.env.E2E_HOLD_MS));
  };
  const open=async()=>{
    const button=page.locator('.open-capabilities:visible').first();
    if(await button.isVisible())await button.click();
    else await page.keyboard.press('Control+k');
    await page.locator('#cap-search').waitFor();
    await page.click('[data-category=skill]');
  };
  let safe=false;
  try {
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
    const recovery=(await page.innerText('#new-recovery')).trim();
    await page.click('#close-recovery');
    await page.locator('#mode:enabled').waitFor();
    safe=true;
    await open();
    await shot('01-catalog');
    assert(await page.isVisible('#cap-create'),'recipe creation must remain available');
    assert(await page.isVisible('#cap-create-skill'),'No skill creation entry in the skill catalog');
    const fill=async title=>{
      await page.fill('#cap-skill-name',title);
      await page.fill('#cap-skill-description','Warehouse: "handoff" #1');
      await page.fill('#cap-skill-body',original);
    };
    const submit=()=>page.click('#cap-skill-save');
    const alert=page.locator('#capabilities [role=alert]');
    const find=async()=>{
      await page.fill('#cap-search',name);
      await page.locator('.cap-hit[data-kind=skill]').filter({hasText:name}).click();
    };
    const preview=async expected=>{
      await page.fill('#cap-task','Depot 17');
      await page.click('#cap-review');
      const text=await page.innerText('#cap-preview');
      assert(text.includes(expected) && text.includes('Depot 17'));
    };
    const narrow=async()=>{
      assert(await page.locator('#capabilities').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    };
    assert.equal(await page.getAttribute('html','data-theme'),'dark');
    await page.click('#cap-create-skill');
    await fill('../bad');
    await submit();
    assert.match(await alert.innerText(),/有效/);
    await fill('mini-app');
    await submit();
    assert.match(await alert.innerText(),/已有技能/);
    await shot('02-builtin-protected');
    await fill(name);
    assert.equal(await alert.count(),0);
    await shot('03-create');
    await submit();
    await preview(original);
    assert.equal(calls,0);
    await shot('04-wasm-preview');
    await page.click('#cap-edit-skill');
    const body=page.locator('#cap-skill-body');
    await page.locator('#cap-skill-body:enabled').waitFor();
    const source=await body.inputValue();
    assert(source.includes(original));
    await body.fill(source.replace(name,'wrong-name'));
    await submit();
    assert.match(await alert.innerText(),/目錄不符/);
    await shot('05-validation');
    await body.fill(source.replace(original,revised));
    await submit();
    await preview(revised);
    await shot('06-edited');
    await page.click('#cap-back');
    await page.click('#cap-create-skill');
    await fill(name);
    await submit();
    assert.match(await alert.innerText(),/已有技能/);
    page.once('dialog',d=>d.accept());
    await page.click('#cap-back');
    await page.keyboard.press('Escape');
    await page.locator('#capabilities').waitFor({state:'hidden'});
    await page.click('#settings-toggle');
    await page.getByRole('tab',{name:'應用程式',exact:true}).click();
    await page.selectOption('#theme','light');
    await page.waitForSelector('html[data-theme=light]');
    await page.selectOption('#language-settings','en');
    await page.click('#settings-close');
    await page.waitForTimeout(650);
    safe=false;
    await page.reload();
    await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
    await page.fill('#key',recovery);
    await page.click('#recovery');
    await page.locator('#mode:enabled').waitFor();
    safe=true;
    assert.equal(await page.getAttribute('html','data-theme'),'light');
    console.log('Light theme persisted');
    await page.setViewportSize({width:390,height:844});
    await open();
    assert.equal((await page.innerText('#cap-create-skill')).trim(),'Create skill');
    await narrow();
    await shot('07-narrow-catalog');
    await find();
    await preview(revised);
    await narrow();
    await shot('08-reloaded');
    await page.click('#cap-run');
    await page.locator('#history').getByText('Depot 17 summary confirmed',{exact:true}).last().waitFor();
    assert.equal(calls,1);
    await shot('09-run');
    await open();
    await find();
    await page.click('#cap-edit-skill');
    await page.locator('#cap-skill-body:enabled').waitFor();
    assert.equal(await body.inputValue(),source.replace(original,revised));
    await narrow();
    await shot('10-narrow-editor');
    page.once('dialog',d=>d.accept());
    await page.click('#cap-skill-delete');
    await page.locator('#capabilities [role=status]').filter({hasText:'Skill deleted'}).waitFor();
    await page.fill('#cap-search',name);
    await page.locator('.cap-hit').first().waitFor({state:'detached'});
    await shot('11-deleted');
    await page.keyboard.press('Escape');
    await page.locator('#capabilities').waitFor({state:'hidden'});
    await open();
    await page.fill('#cap-search',name);
    assert.equal(await page.locator('.cap-hit').count(),0);
    await page.click('#cap-create');
    await page.locator('#cap-template').waitFor();
    await page.click('#cap-back');
    await page.fill('#cap-search','mini-app');
    await page.locator('.cap-hit[data-kind=skill]').first().click();
    await page.locator('.app-designer').waitFor();
    await shot('12-designer');
    assert.deepEqual(errors,[]);
    assert.equal(calls,1);
    console.log('PASS create, duplicate, Rust validation, edit, reload, run, delete, recipe and Designer entry, dark/light, zh/en, 390px');
  }catch(e){
    if(safe)await shot('failure');
    throw e;
  }finally{
    await browser.close();
    server.close();
  }
})().catch(e=>{console.error(e);server.close();process.exitCode=1});
