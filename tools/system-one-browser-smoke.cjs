const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE || require.resolve('playwright',{paths:[__dirname,path.resolve('app')]}));

const dist = path.resolve(process.env.SYSTEM_ONE_DIST || 'app/dist-background-e2e');
const capturedMcpCatalogue = process.env.SYSTEM_ONE_MCP_CATALOGUE
  ? JSON.parse(fs.readFileSync(process.env.SYSTEM_ONE_MCP_CATALOGUE, 'utf8')).result.tools
  : null;
const prefix = '/local/wasm-agent/';
const nvidia = process.env.SYSTEM_ONE_NVIDIA === '1';
const decisionEndpoint = nvidia ? 'https://integrate.api.nvidia.com/v1/systemone' : 'https://decisions.example/v1/systemone';
const decisionBase = decisionEndpoint;
const fakeToken = 'test-clef-token-not-a-credential';
const decisionInputs = [];
let fullModelCalls = 0;
let failProbe = false;
let planStep = 0;
let adaptiveStep = 0;
let pluginStep = 0;
let mcpLists = 0;
let mcpCalls = 0;
let childActive = 0;
let peakChildren = 0;
let releaseFirstChild;
const planned = [
  ['create', {title:'Fixture research',items:[
    {id:'files',goal:'Inventory files',accept:'workspace path is cited',execution:'research'},
    {id:'docs',goal:'Inventory docs',accept:'document path is cited',execution:'research'},
    {id:'review',goal:'Review both inventories',accept:'both sources checked',execution:'lead',depends_on:['files','docs']},
  ]}],
  ['dispatch',{}],
  ['verify',{id:'files',evidence:'Checked the file fixture.'}],
  ['verify',{id:'docs',evidence:'Checked the document fixture.'}],
  ['start',{id:'review'}],
  ['verify',{id:'review',evidence:'Both research results checked.'}],
];
const mime = {'.html':'text/html','.wasm':'application/wasm','.js':'text/javascript',
  '.css':'text/css','.json':'application/json'};
const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === prefix + 'fixture-mcp') {
    let input = '';
    for await (const chunk of req) input += chunk;
    const frame = JSON.parse(input);
    let result;
    switch (frame.method) {
      case 'initialize':
        result = {protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};
        break;
      case 'notifications/initialized': return res.writeHead(202).end();
      case 'tools/list':
        mcpLists++;
        result = {tools:capturedMcpCatalogue ?? [
          ...Array.from({length:180},(_,i)=>({name:'automation__list_'+i,
            description:'List configured automation names and settings.',
            annotations:{readOnlyHint:true},inputSchema:{type:'object'}})),
          {name:'homeassistant__GetLiveContext',description:'Fetch live entity states. 提供溫度、濕度、二氧化碳濃度與 CO2 讀值。',inputSchema:{type:'object',properties:{}},
            annotations:{readOnlyHint:true,destructiveHint:true}},
        ]};
        break;
      case 'tools/call':
        assert.ok(['homeassistant__GetLiveContext','automation__list_179'].includes(frame.params.name));
        assert.deepEqual(frame.params.arguments,{});
        mcpCalls++;
        result = {content:[],structuredContent:{measurements:[
          {area:'臥室',kind:'co2',value:650,unit:'ppm'},{area:'臥室',kind:'temperature',value:24.5,unit:'°C'},
        ]}};
        break;
      default: throw Error('Unexpected MCP method: '+frame.method);
    }
    res.writeHead(200,{'Content-Type':'application/json'});
    return res.end(JSON.stringify({jsonrpc:'2.0',id:frame.id,result}));
  }
  if (pathname === prefix + 'v1/chat/completions') {
    let input = '';
    for await (const chunk of req) input += chunk;
    const messages = JSON.parse(input).messages;
    const system = messages.filter(message => message.role === 'system').map(message => message.content).join(' ');
    const child = messages.some(message => message.role === 'user' &&
      JSON.stringify(message.content).includes('Research this objective using read-only workspace tools'));
    const lastRequest = messages.findLast(message => message.role === 'user' &&
      JSON.stringify(message.content).includes('<turn-context>')) || messages.findLast(message => message.role === 'user');
    const userText = JSON.stringify(lastRequest?.content || '').split('<turn-context>', 1)[0];
    if(process.env.SYSTEM_ONE_TRACE) console.error('fixture inference', messages.slice(-5).map(m=>[m.role, JSON.stringify(m.content ?? m.tool_calls).slice(0,170)]));
    const isPlan = !child && userText.includes('Fixture: create and run a research plan');
    const isAdaptive = userText.includes('Fixture adaptive:');
    fullModelCalls++;
    let delta = {role:'assistant',content:'Mock System 2 answer'};
    let finishReason = 'stop';
    if (child) {
      childActive++;
      peakChildren = Math.max(peakChildren, childActive);
      if(childActive === 1) {
        await new Promise(resolve => {
          const timeout = setTimeout(resolve, 2500);
          releaseFirstChild = () => { clearTimeout(timeout); resolve(); };
        });
      } else {
        releaseFirstChild?.();
      }
      childActive--;
      delta.content = 'Evidence: /workspace/report.txt';
    } else if (userText.includes('Fixture Math: add twenty and twenty-two')) {
      if (pluginStep++ === 0) {
        delta = {role:'assistant',tool_calls:[{index:0,id:'plugin-decide',type:'function',
          function:{name:'system_one_choose_tool',arguments:JSON.stringify({
            tools:['wasm_ui_fixture_math__add'],arguments:{wasm_ui_fixture_math__add:{a:20,b:22}},
          })}}]};
        finishReason = 'tool_calls';
      } else {
        const result = messages.findLast(message => message.role === 'tool');
        assert.match(JSON.stringify(result),/42/);
        delta.content = 'System 2 received the WASM result.';
      }
    } else if (isAdaptive) {
      if (adaptiveStep++ === 0) {
        delta = {role:'assistant',tool_calls:[{index:0,id:'mcp-discovery',type:'function',
          function:{name:'mcp_list_tools',arguments:'{"server":"haas"}'}}]};
        finishReason = 'tool_calls';
      } else {
        assert.match(input,/650/);
        delta.content = 'Fixture MCP observation verified.';
      }
    } else if (isPlan) {
      assert.match(system, /task_plan/);
      const step = planned[planStep++];
      if (step) {
        delta = {role:'assistant',tool_calls:[{index:0,id:'plan-step-'+planStep,type:'function',
          function:{name:'task_plan',arguments:JSON.stringify({action:step[0],...step[1]})}}]};
        finishReason = 'tool_calls';
      } else {
        delta.content = 'Fixture plan verified.';
      }
    }
    res.writeHead(200, {'Content-Type':'text/event-stream'});
    const chunk = {id:'mock-full-'+fullModelCalls,object:'chat.completion.chunk',model:'p5-main',
      choices:[{index:0,delta,finish_reason:finishReason}]};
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
    '--example','ui_fixture','--',nvidia ? decisionEndpoint : base+'v1'], {encoding:'utf8'}));
  const browser = await chromium.launch({headless:true,
    executablePath:process.env.CHROMIUM_EXECUTABLE, args:['--no-sandbox']});
  try {
    const context = await browser.newContext({locale:'zh-TW',serviceWorkers:'block'});
    await context.route(nvidia ? 'https://integrate.api.nvidia.com/**' : 'https://decisions.example/**', async route => {
      const headers = {'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'POST, OPTIONS',
        'Access-Control-Allow-Headers':'authorization, content-type'};
      const req = route.request();
      if (nvidia && req.url() === 'https://integrate.api.nvidia.com/v1/chat/completions') {
        if (req.method() === 'OPTIONS') return route.fulfill({status:204,headers});
        const body = req.postDataJSON();
        assert.equal(body.stream, true);
        assert.ok(Array.isArray(body.messages));
        assert.equal(req.headers().authorization, 'Bearer p5-fake-api-key');
        const response = await route.fetch({url:base+'v1/chat/completions'});
        return route.fulfill({response,headers:{...response.headers(),...headers}});
      }
      assert.equal(req.url(), decisionEndpoint);
      if (req.method() === 'OPTIONS') return route.fulfill({status:204,headers});
      assert.equal(req.headers().authorization,'Bearer '+fakeToken);
      const body = req.postDataJSON();
      assert.equal(body.model, body.questions.color ? 'any-model-name' : 'routed-model');
      if (body.questions.color) {
        if (failProbe) return route.fulfill({headers,json:{answers:{}}});
        return route.fulfill({headers,json:{answers:{
          color:{choice:'blue',probabilities:{blue:0.99,red:0.01}},
          fruit:{choice:'banana',probabilities:{banana:0.99,apple:0.01}}
        }}});
      }
      decisionInputs.push(body.state);
      if(process.env.SYSTEM_ONE_TRACE) console.error('fixture decision',body.state,Object.keys(body.questions.route.criteria).length,Object.values(body.questions.route.criteria).filter(value=>/GetLiveContext|fixture_math__add|^list_dir/.test(value)));
      const criteria = body.questions.route.criteria;
      const targetMcpTool = body.state === 'haas 請提供即時量測' && !capturedMcpCatalogue
        ? 'automation__list_179' : 'GetLiveContext';
      const hasMcp = Object.keys(criteria).find(key => criteria[key].includes(targetMcpTool));
      const plugin = Object.keys(criteria).find(key => criteria[key].startsWith('wasm_ui_fixture_math__add:'));
      const scoped = Object.keys(criteria).length === 2;
      const scopedMcpOnly = Object.entries(criteria).every(([id, description])=>id==='system2'||description.startsWith('MCP haas '));
      assert.ok(Object.keys(criteria).length <= 255);
      if (body.state.includes('Fixture malformed decision')) {
        return route.fulfill({headers,json:{answers:{route:{choice:'tool_999',probabilities:{tool_999:1}}}}});
      }
      if (body.state === 'haas 房間溫度') {
        assert.ok(hasMcp, 'live context is available in the merged catalogue');
        assert.ok(plugin, 'installed WASM plugin is in the same candidate list');
        assert.ok(Object.values(criteria).some(description=>description.startsWith('list_dir')));
        assert.ok(Object.keys(criteria).length > 76);
        if (!capturedMcpCatalogue) assert.ok(Object.values(criteria).some(value=>value.startsWith('MCP haas automation__list_179:')));
      }
      if (body.state === 'haas 請提供即時量測' && !capturedMcpCatalogue) {
        assert.ok(hasMcp && Number(hasMcp.slice(5)) >= 8, 'the selected tool falls outside the old eight-option limit');
      }
      const naturalPluginRequest = body.state.includes('Fixture Math: add twenty and twenty-two');
      if (naturalPluginRequest) assert.ok(!JSON.stringify(body).includes('"a":20'), 'resolved arguments stay local');
      const choice = plugin && (body.state.includes('wasm_ui_fixture_math__add') || naturalPluginRequest) ?
        (!naturalPluginRequest || scoped ? plugin : 'system2') :
        hasMcp && /CO2|二氧化碳|溫度|濕度|即時量測/.test(body.state) && (!body.state.includes('Fixture adaptive:') || scopedMcpOnly) ? hasMcp :
        (body.state.includes('explain') || body.state.includes('Fixture adaptive:') ? 'system2' :
          Object.keys(criteria).find(key => /^read_file/.test(criteria[key])) || 'system2');
      assert.ok(choice);
      const probability = body.state === 'haas 房間溫度' ? 0.96 : 0.99;
      const probabilities = Object.fromEntries(Object.keys(criteria)
        .map(key => [key,key === choice ? probability : (1-probability)/(Object.keys(criteria).length-1)]));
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
    if(process.env.SYSTEM_ONE_TRACE) {
      page.on('console', msg => console.error(msg.type(),msg.text()));
      page.on('pageerror', error => console.error(error));
    }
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
          // This fixture has no background custodian. Complete unsupported RPCs
          // immediately so they cannot stall foreground settings requests.
          if (data.type === 'background-job') return port.postMessage({error:'BG_UNAVAILABLE'});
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
    // Profile changes first render the locked view, then reload after
    // the broker closes. Enter the key only in the new document.
    const reloadAfter = trigger => Promise.all([
      page.waitForEvent('domcontentloaded'), trigger(),
    ]);
    const unlock = async () => {
      await page.locator('#key').fill(fixture.recovery);
      await page.locator('#recovery').click();
      await page.locator('#prompt').waitFor({timeout:15000});
    };
    await unlock();
    if (process.argv.includes('--recipes')) return await require('./recipe-browser-cases.cjs')(page, unlock);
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
    await page.locator('#provider-url').fill(decisionBase);
    await page.locator('#provider-model').fill('any-model-name');
    await page.locator('#provider-secret').fill(fakeToken);
    await reloadAfter(() => page.locator('#provider-form button[type=submit]').click());
    await unlock();
    await page.locator('#settings-toggle').click();
    await page.getByRole('tab',{name:/Models|模型/}).click();
    await reloadAfter(() => page.locator('#settings-models').getByRole('button',{name:/^Use$|^使用$/}).first().click());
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
    const useDecision = page.getByLabel(/Use System 1|使用 System 1/);
    const decisionSettings = page.locator('.settings-block').filter({has:useDecision});
    const help = decisionSettings.locator('[data-info-tip]');
    await help.click();
    assert.equal(await help.getAttribute('aria-expanded'), 'true');
    await help.click();
    assert.equal(await help.getAttribute('aria-expanded'), 'false');
    const originalViewport = page.viewportSize();
    for (const width of [320, 390, 1024]) {
      await page.setViewportSize({width, height: 780});
      await decisionSettings.scrollIntoViewIfNeeded();
      assert(await decisionSettings.evaluate(section => {
        const content = section.closest('.settings-content');
        const heading = section.querySelector('.info-heading');
        const title = heading.querySelector('h3').getBoundingClientRect();
        const icon = heading.querySelector('button').getBoundingClientRect();
        const checkbox = section.querySelector('input[type=checkbox]').getBoundingClientRect();
        return content.scrollWidth <= content.clientWidth + 1 &&
          Math.abs(title.top + title.height / 2 - icon.top - icon.height / 2) <= 2 &&
          checkbox.top >= heading.getBoundingClientRect().bottom;
      }), 'System 1 layout at width ' + width);
    }
    await page.setViewportSize({width:390,height:780});
    const settingsTabs = page.locator('#settings').getByRole('tab');
    for (const tab of await settingsTabs.all()) {
      await tab.click();
      const panel = page.locator('#settings [role=tabpanel]:visible');
      if (await panel.locator('#browser-controller-transport').count()) {
        await page.evaluate(() => dispatchEvent(new CustomEvent('wasm-agent-companions', {
          detail: {...globalThis.wasmAgentCompanions, extensionBrowser:true},
        })));
        await panel.getByLabel(/使用無痕視窗|Use private window/).waitFor({state:'attached'});
      }
      // Include controls rendered inside collapsed settings groups.
      await panel.locator('details').evaluateAll(groups => groups.forEach(group => {
        if (group.closest('.settings-block')) group.open = true;
      }));
      await panel.locator('.settings-block-list > details[open]').evaluateAll(async groups => {
        if (!groups.length) return;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      const issues = await panel.evaluate(root => {
        const issues = [];
        for (const body of root.querySelectorAll('.mantine-Switch-body')) {
          if (!body.getClientRects().length) continue;
          const track = body.querySelector('.mantine-Switch-track').getBoundingClientRect();
          const label = body.querySelector('.mantine-Switch-label');
          if (!label) continue;
          const text = label.getBoundingClientRect();
          if (text.left < track.right - 1 || text.top >= track.bottom)
            issues.push('Switch label below track: ' + label.textContent);
        }
        for (const button of root.querySelectorAll('[data-info-tip]')) {
          if (!button.getClientRects().length) continue;
          const heading = button.closest('.info-heading')?.querySelector('h3');
          if (!heading || !button.querySelector('svg[aria-hidden]')) {
            issues.push('Detached help: ' + button.getAttribute('aria-label'));
          } else {
            const text = heading.getBoundingClientRect();
            const icon = button.getBoundingClientRect();
            if (icon.left < text.right - 1 || icon.bottom <= text.top || icon.top >= text.bottom)
              issues.push('Help outside title row: ' + heading.textContent);
          }
        }
        return issues;
      });
      assert.deepEqual(issues, [], 'Settings controls in ' + await tab.innerText());
      assert(await page.locator('#settings .settings-content').evaluate(content =>
        content.scrollWidth <= content.clientWidth + 1), 'Overflow in settings tab ' + await tab.innerText());
    }
    const picker = page.locator('#workspace-sync-provider');
    assert.equal(await picker.inputValue(), 's3');
    await picker.selectOption('drive');
    await page.click('#workspace-sync-edit');
    await page.locator('#cloud-drive').waitFor();
    assert.equal(await page.locator('#s3-sync').count(), 0);
    assert(await picker.isDisabled());
    await page.click('#workspace-sync-edit');
    await picker.selectOption('s3');
    await page.click('#workspace-sync-edit');
    await page.locator('#cloud-s3').waitFor();
    assert.equal(await page.locator('#drive-sync').count(), 0);
    await page.setViewportSize(originalViewport);
    await page.getByRole('tab',{name:/Models|模型/}).click();
    await page.getByLabel(/System 1 provider profile|System 1 provider 設定檔/).selectOption({label:'Clef test'});
    await decisionSettings.getByLabel(/^Model$|^模型$/).fill('routed-model');
    await useDecision.check();
    await decisionSettings.getByRole('button',{name:/^Save$|^儲存$/}).click();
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
    const activities = page.locator('#history article[data-user=false] .turn-activity');
    const activity = activities.last();
    await activity.locator(':scope > summary').click();
    await activity.locator('[data-id^=route-]').filter({hasText:/Model inference|模型推論/}).last().waitFor({state:'attached'});
    await page.reload();
    await unlock();
    assert.equal(await page.locator('.message-system').filter({hasText:/System 1 → System 2/}).count(),1);
    await require('./install-math-fixture.cjs')(page);
    const pluginPermission = page.locator('#permissions').filter({hasText:'wasm_ui_fixture_math__add'});
    await Promise.all([
      send('call wasm_ui_fixture_math__add {"a":19,"b":22}', /^ · System 1$/, 2),
      pluginPermission.getByRole('button',{name:/Allow once|允許一次/}).click(),
    ]);
    await page.locator('#history article[data-user=false]').getByText('41',{exact:true}).waitFor();
    assert.equal(fullModelCalls,1, 'the WASM fast path requires no general inference');
    const adaptiveBadge = /System 2 with System 1 decisions|System 2 協調/;
    await Promise.all([
      send('Fixture Math: add twenty and twenty-two', adaptiveBadge),
      pluginPermission.getByRole('button',{name:/Allow once|允許一次/}).click(),
    ]);
    await page.locator('#history').getByText('System 2 received the WASM result.',{exact:true}).waitFor();
    assert.equal(fullModelCalls,3, 'the adaptive WASM call returns to System 2');
    await activity.locator('[data-id^=route-]').filter({hasText:/Decision during execution|執行中決策/})
      .filter({hasText:'wasm_ui_fixture_math__add'}).waitFor({state:'attached'});
    await Promise.all([
      send('call wasm_ui_fixture_math__add {"a":100,"b":23}', /^ · System 1$/, 3),
      pluginPermission.getByRole('button',{name:/Deny|拒絕/}).click(),
    ]);
    await page.locator('#history').getByText(/The user denied this action/).filter({visible:true}).waitFor();
    assert.equal(fullModelCalls,3, 'denied plugin calls do not fall through to System 2');
    await page.locator('#settings-toggle').click();
    await page.getByRole('tab',{name:/^Extensions$|^擴充功能$/}).click();
    const mcp = page.locator('details.settings-block').filter({has:page.locator('summary').filter({hasText:/^MCP$/})});
    await page.locator('summary').filter({hasText:/^MCP$/}).click();
    const mcpInput = page.getByRole('textbox',{name:'Streamable HTTP (JSON)'});
    await mcpInput.fill(JSON.stringify([{type:'http',name:'haas',url:base+'fixture-mcp',headers:[]}]));
    await mcp.getByRole('button',{name:/^Save$|^儲存$/}).click();
    await mcp.getByRole('status').filter({hasText:/Saved|已儲存/}).waitFor();
    await page.keyboard.press('Escape');

    async function approveMcp(prompt, badge, nth=0) {
      await page.locator('#prompt').fill(prompt);
      await page.locator('#prompt').press('Enter');
      const tool = prompt === 'haas 請提供即時量測' && !capturedMcpCatalogue
        ? 'automation__list_179' : 'homeassistant__GetLiveContext';
      const permission = page.locator('#permissions').filter({hasText:'MCP haas/'+tool});
      await permission.getByRole('button',{name:/Allow once|允許一次/}).click({timeout:12000});
      try {
        await page.locator('.message-system').filter({hasText:badge}).nth(nth).waitFor({timeout:7000});
      } catch (error) {
        console.error('MCP fixture state:', {mcpCalls, adaptiveStep, badges:await page.locator('.message-system').allTextContents(), activity:await activity.textContent(), status:await page.locator('[role=alert]').allTextContents()});
        throw error;
      }
    }
    const beforeTemperature = decisionInputs.length;
    await approveMcp('haas 房間溫度', /System 1 → System 2/, await page.locator('.message-system').filter({hasText:/System 1 → System 2/}).count());
    await page.locator('#history').getByText('Mock System 2 answer',{exact:true}).last().waitFor();
    assert.equal(decisionInputs.length - beforeTemperature,1);
    assert.equal(fullModelCalls,4, 'the existing MCP result takes one general inference');
    await activity.locator(':scope > summary').click();
    assert.ok(await activities.count() > 1);
    const previous = activities.nth(-2);
    await previous.waitFor();
    assert.equal(await previous.evaluate(element=>element.open),false);
    assert.equal(await activity.locator('.inline-activity-items > details[data-id]').filter({
      hasText:/Model inference|模型推論/,
    }).count(),1);
    await activity.locator(':scope > summary').click();
    const beforeAdaptive = decisionInputs.length;
    const adaptivePrompt = 'Fixture adaptive: compare CO2 and review /workspace/report.txt'
      + (capturedMcpCatalogue ? ' using homeassistant__GetLiveContext' : '');
    await approveMcp(adaptivePrompt, adaptiveBadge, 1);
    assert.equal(decisionInputs.length - beforeAdaptive,2, 'new tools trigger a scoped decision after abstention');
    assert.equal(mcpLists,2);
    assert.equal(mcpCalls,2);
    assert.equal(fullModelCalls,6);
    await activity.locator(':scope > summary').click();
    const loopDecisions = activity.locator('[data-id^=route-]').filter({hasText:/Decision during execution|執行中決策/});
    await loopDecisions.filter({hasText:'GetLiveContext'}).waitFor({state:'attached'});
    const counters = () => [decisionInputs.length, mcpCalls, fullModelCalls];
    const fallback = /System 1 → System 2/;
    for (const scenario of [
      {prompt:'haas 二氧化碳濃度', badge:fallback, mcp:true, delta:[1,1,1], output:/Mock System 2 answer/},
      {prompt:'haas 房間濕度', badge:fallback, mcp:true, delta:[1,1,1], output:/Mock System 2 answer/},
      {prompt:'haas 請提供即時量測', badge:fallback, mcp:true, delta:[1,1,1], output:/Mock System 2 answer/},
      {prompt:'Fixture malformed decision: read /workspace/report.txt', badge:fallback, delta:[1,0,1], output:/Mock System 2 answer/},
    ]) {
      const before = counters();
      const nth = await page.locator('.message-system').filter({hasText:scenario.badge}).count();
      if (scenario.mcp) await approveMcp(scenario.prompt, scenario.badge, nth);
      else await send(scenario.prompt, scenario.badge, nth);
      await page.locator('#history article[data-user=false]').last().getByText(scenario.output).waitFor();
      const delta = counters().map((total,i)=>total-before[i]);
      assert.deepEqual(delta,scenario.delta,scenario.prompt);
      console.log('PASS routing scenario:',scenario.prompt, {systemOne:delta[0],mcp:delta[1],systemTwo:delta[2]});
    }
    if (capturedMcpCatalogue) return;
    const fullBeforeDisable = fullModelCalls;
    await page.locator('#settings-toggle').click();
    await page.getByRole('tab',{name:/Models|模型/}).click();
    await page.getByLabel(/Use System 1|使用 System 1/).uncheck();
    await page.locator('.settings-block').filter({has:page.getByLabel(/Use System 1|使用 System 1/)}).getByRole('button',{name:/^Save$|^儲存$/}).click();
    await page.keyboard.press('Escape');
    const callsBeforeDisable = decisionInputs.length;
    await send('Read /workspace/report.txt',/^ · System 2$/);
    assert.equal(fullModelCalls,fullBeforeDisable+1);
    assert.equal(decisionInputs.length,callsBeforeDisable);
    await page.locator('#settings-toggle').click();
    await page.getByRole('tab',{name:/Models|模型/}).click();
    await page.locator('#add-provider').click();
    await page.locator('#provider-name').fill('Cloudflare decision');
    await page.locator('#provider-kind').selectOption('cloudflaredecision');
    await page.locator('#provider-url').fill('https://api.cloudflare.com/client/v4/accounts/example/ai/v1');
    await page.locator('#provider-secret').fill(fakeToken);
    await page.locator('#provider-transport').selectOption('extension');
    await reloadAfter(() => page.locator('#provider-form button[type=submit]').click());
    await unlock();
    await page.locator('#settings-toggle').click();
    await page.getByRole('tab',{name:/Models|模型/}).click();
    const savedProviders = page.locator('#profiles > div');
    const activeProvider = await savedProviders.and(page.locator('[aria-current=true]')).textContent();
    await savedProviders.filter({hasText:'Cloudflare decision'}).getByRole('button',{name:/^Edit$|^改$/}).click();
    await page.locator('#provider-name').fill('Cloudflare renamed');
    await page.locator('#provider-form button[type=submit]').click();
    await savedProviders.filter({hasText:'Cloudflare renamed'}).waitFor();
    assert.equal(await savedProviders.and(page.locator('[aria-current=true]')).textContent(),activeProvider);
    await page.getByLabel(/System 1 provider profile|System 1 provider 設定檔/).selectOption({label:'Cloudflare renamed'});
    await page.getByRole('button',{name:/Test System 1 compatibility|測試 System 1 相容性/}).click();
    await page.getByRole('status').filter({hasText:/valid answers|正確回應/}).waitFor();
    await page.keyboard.press('Escape');
    const plan = page.locator('.task-plan');
    await Promise.all([send('Fixture: create and run a research plan', /^ · System 2$/, 1),
      plan.locator('summary').first().filter({hasText:'Fixture research'}).waitFor()]);
    await plan.locator('summary').first().filter({hasText:'3/3'}).waitFor();
    assert.equal(peakChildren, 2, 'Goose must actually overlap both subagents');
    await plan.locator('summary').first().click();
    await plan.getByRole('button',{name:/Open child session|開啟子代理對話/}).first().waitFor();
    await page.reload();
    await unlock();
    await plan.locator('summary').first().filter({hasText:'3/3'}).waitFor();
    await plan.locator('summary').first().click();
    await plan.getByRole('button',{name:/Open child session|開啟子代理對話/}).first().click();
    await page.locator('#history').getByText('Evidence: /workspace/report.txt',{exact:true}).waitFor();
    console.log('PASS: SystemOne profile and encrypted token, recipe/chat/MCP/real WASM plugin routing, plugin approval, adaptive loop, persisted routing, overlapping Goose subagents and verified plan after reload');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => server.close());
