const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE || require.resolve('playwright',{paths:[__dirname,path.resolve('app')]}));

const dist = path.resolve(process.env.SYSTEM_ONE_DIST || 'app/dist-background-e2e');
const prefix = '/local/wasm-agent/';
const fakeToken = 'test-clef-token-not-a-credential';
const decisionInputs = [];
let fullModelCalls = 0;
let failProbe = false;
const mime = {'.html':'text/html','.wasm':'application/wasm','.js':'text/javascript',
  '.css':'text/css','.json':'application/json'};
const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === prefix + 'v1/chat/completions') {
    for await (const _ of req) { /* drain mock request */ }
    fullModelCalls++;
    res.writeHead(200, {'Content-Type':'text/event-stream'});
    const chunk = {id:'mock-full-'+fullModelCalls,object:'chat.completion.chunk',model:'p5-main',
      choices:[{index:0,delta:{role:'assistant',content:'Mock System 2 answer'},finish_reason:'stop'}]};
    return res.end('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n');
  }
  if (!pathname.startsWith(prefix)) return res.writeHead(404).end();
  const file = path.resolve(dist, pathname.slice(prefix.length) || 'index.html');
  if (!file.startsWith(dist + path.sep) || !fs.existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, {'Content-Type':mime[path.extname(file)] || 'application/octet-stream'});
  fs.createReadStream(file).pipe(res);
});

async function main() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:'+server.address().port+prefix;
  const fixture = JSON.parse(execFileSync('cargo',['run','--quiet','--offline','-p','broker',
    '--example','ui_fixture','--',base+'v1'], {encoding:'utf8'}));
  const browser = await chromium.launch({headless:true,
    executablePath:process.env.CHROMIUM_EXECUTABLE, args:['--no-sandbox']});
  try {
    const context = await browser.newContext({serviceWorkers:'block'});
    await context.route('https://decisions.example/**', async route => {
      const headers = {'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'POST, OPTIONS',
        'Access-Control-Allow-Headers':'authorization, content-type'};
      const req = route.request();
      assert.equal(req.url(), 'https://decisions.example/v1/systemone');
      if (req.method() === 'OPTIONS') return route.fulfill({status:204,headers});
      assert.equal(req.headers().authorization,'Bearer '+fakeToken);
      const body = req.postDataJSON();
      assert.equal(body.model, 'any-model-name');
      if (body.questions.color) {
        if (failProbe) return route.fulfill({headers,json:{answers:{}}});
        return route.fulfill({headers,json:{answers:{
          color:{choice:'blue',probabilities:{blue:0.99,red:0.01}},
          fruit:{choice:'banana',probabilities:{banana:0.99,apple:0.01}}
        }}});
      }
      decisionInputs.push(body.state);
      const criteria = body.questions.route.criteria;
      const choice = body.state.includes('explain') ? 'system2' : Object.keys(criteria)
        .find(key => /^read_file/.test(criteria[key]));
      assert.ok(choice);
      const probabilities = Object.fromEntries(Object.keys(criteria)
        .map(key => [key,key === choice ? 0.99 : 0.01/(Object.keys(criteria).length-1)]));
      await route.fulfill({headers,json:{answers:{route:{choice,probabilities}}}});
    });
    await context.route('https://api.cloudflare.com/**', async route => {
      const headers = {'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'POST, OPTIONS',
        'Access-Control-Allow-Headers':'authorization, content-type'};
      const req = route.request();
      assert.equal(req.url(), 'https://api.cloudflare.com/client/v4/accounts/example/ai/run/@cf/cloudflare/clef-2');
      if (req.method() === 'OPTIONS') return route.fulfill({status:204,headers});
      assert.equal(req.headers().authorization,'Bearer '+fakeToken);
      assert.equal(req.postDataJSON().model, 'clef-2');
      const body = req.postDataJSON();
      assert.equal(typeof body.state, 'string');
      for (const question of Object.values(body.questions)) {
        assert.equal(question.type, 'choice');
        assert.ok(typeof question.instructions === 'string' && question.instructions.length > 0);
        assert.ok(Object.keys(question.criteria).length >= 2);
      }
      return route.fulfill({headers,json:{success:true,result:{answers:{
        color:{choice:'blue',probabilities:{blue:0.99,red:0.01}},
        fruit:{choice:'banana',probabilities:{banana:0.99,apple:0.01}}
      }}}});
    });
    const page = await context.newPage();
    page.on('dialog', dialog => dialog.accept());
    await page.addInitScript(vault => {
      if (!localStorage.getItem('wasm-agent/vault/v1')) localStorage.setItem('wasm-agent/vault/v1',vault);
    },fixture.vault);
    await page.addInitScript(() => {
      addEventListener('message', event => {
        if (event.data?.type !== 'wasm-agent-plan-connect-v1' || !event.ports[0]) return;
        const port = event.ports[0];
        port.onmessage = async ({data}) => {
          if (data.type === 'probe') return port.postMessage({type:'result', value:{http:true,browser:false}});
          if (data.type !== 'http') return;
          try {
            const p = data.payload;
            const response = await fetch(p.url, {method:p.method, headers:Object.fromEntries(p.headers), body:p.body});
            port.postMessage({type:'result',value:await response.json()});
          } catch (error) { port.postMessage({error:String(error)}); }
        };
        port.start();
        port.postMessage({type:'connected'});
      });
    });
    await page.goto(base);
    const unlock = async () => {
      await page.locator('#key').fill(fixture.recovery);
      await page.locator('#recovery').click();
      await page.locator('#prompt').waitFor({timeout:15000});
    };
    await unlock();
    await page.evaluate(async () => {
      let root = await navigator.storage.getDirectory();
      for (const part of ['wasm-agent','workspace']) root = await root.getDirectoryHandle(part,{create:true});
      const write = async (dir, name, value) => {
        const file = await dir.getFileHandle(name,{create:true});
        const stream = await file.createWritable();
        await stream.write(value);
        await stream.close();
      };
      await write(root,'report.txt','Local report fixture');
      const recipes = await root.getDirectoryHandle('recipes',{create:true});
      await write(recipes,'show.yaml',"version: '1.0.0'\ntitle: Show report\ndescription: Read report\nprompt: 查看 /workspace/report.txt\n");
    });
    await page.locator('#settings-toggle').click();
    await page.getByRole('tab',{name:/Models|模型/}).click();
    await page.locator('#add-provider').click();
    await page.locator('#provider-name').fill('Clef test');
    await page.locator('#provider-url').fill('https://decisions.example/v1/systemone');
    await page.locator('#provider-model').fill('any-model-name');
    await page.locator('#provider-secret').fill(fakeToken);
    await page.locator('#provider-form button[type=submit]').click();
    await unlock();
    await page.locator('#settings-toggle').click();
    await page.getByRole('tab',{name:/Models|模型/}).click();
    await page.locator('#settings-models').getByRole('button',{name:/^Use$|^使用$/}).first().click();
    await unlock();
    await page.locator('#settings-toggle').click();
    await page.getByRole('tab',{name:/Models|模型/}).click();
    await page.getByLabel(/System 1 provider profile|System 1 provider 設定檔/).selectOption({label:'Clef test'});
    const testButton = page.getByRole('button',{name:/Test System 1 compatibility|測試 System 1 相容性/});
    failProbe = true;
    await testButton.click();
    await page.getByRole('alert').filter({hasText:/SystemOne/}).waitFor();
    failProbe = false;
    await testButton.click();
    await page.getByRole('status').filter({hasText:/valid answers|正確回應/}).waitFor();
    await page.getByLabel(/Use System 1|使用 System 1/).check();
    await page.locator('.settings-block').filter({has:page.getByLabel(/Use System 1|使用 System 1/)}).getByRole('button',{name:/^Save$|^儲存$/}).click();
    assert.equal(await page.evaluate(token => localStorage.getItem('wasm-agent/vault/v1').includes(token),fakeToken),false);
    await page.keyboard.press('Escape');
    const send = async (prompt,label,nth=0) => {
      await page.locator('#prompt').fill(prompt);
      await page.locator('#prompt').press('Enter');
      await page.locator('.message-system').filter({hasText:label}).nth(nth).waitFor({timeout:20000});
    };
    await send('/recipe recipes/show.yaml',/^ · System 1$/);
    assert.equal(fullModelCalls,0);
    assert.match(decisionInputs[0],/查看 \/workspace\/report.txt/);
    await page.locator('#history article[data-user=false]').filter({hasText:'Local report fixture'}).first().waitFor();
    await send('Read /workspace/report.txt',/^ · System 1$/,1);
    assert.equal(fullModelCalls,0);
    await send('Read /workspace/report.txt and explain its implications',/System 1 → System 2/);
    assert.equal(fullModelCalls,1);
    const activity = page.locator('.inline-activity');
    await activity.locator(':scope > summary').click();
    await activity.locator('.inline-activity-items').getByText('System 1 → System 2', {exact:true}).waitFor();
    await page.reload();
    await unlock();
    assert.equal(await page.locator('.message-system').filter({hasText:/System 1 → System 2/}).count(),1);
    await page.locator('#settings-toggle').click();
    await page.getByRole('tab',{name:/Models|模型/}).click();
    await page.getByLabel(/Use System 1|使用 System 1/).uncheck();
    await page.locator('.settings-block').filter({has:page.getByLabel(/Use System 1|使用 System 1/)}).getByRole('button',{name:/^Save$|^儲存$/}).click();
    await page.keyboard.press('Escape');
    const callsBeforeDisable = decisionInputs.length;
    await send('Read /workspace/report.txt',/^ · System 2$/);
    assert.equal(fullModelCalls,2);
    assert.equal(decisionInputs.length,callsBeforeDisable);
    await page.locator('#settings-toggle').click();
    await page.getByRole('tab',{name:/Models|模型/}).click();
    await page.locator('#add-provider').click();
    await page.locator('#provider-name').fill('Cloudflare decision');
    await page.locator('#provider-kind').selectOption('cloudflaredecision');
    await page.locator('#provider-url').fill('https://api.cloudflare.com/client/v4/accounts/example/ai/v1');
    await page.locator('#provider-secret').fill(fakeToken);
    await page.locator('#provider-transport').selectOption('extension');
    await page.locator('#provider-form button[type=submit]').click();
    await unlock();
    await page.locator('#settings-toggle').click();
    await page.getByRole('tab',{name:/Models|模型/}).click();
    await page.getByLabel(/System 1 provider profile|System 1 provider 設定檔/).selectOption({label:'Cloudflare decision'});
    await page.getByRole('button',{name:/Test System 1 compatibility|測試 System 1 相容性/}).click();
    await page.getByRole('status').filter({hasText:/valid answers|正確回應/}).waitFor();
    console.log('PASS: enable/disable, encrypted token, SystemOne REST mock, recipe and chat fast paths, System 2 fallback and persisted routing labels');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => server.close());
