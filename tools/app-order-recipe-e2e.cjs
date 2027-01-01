// Production Chromium PWA + WASM. The loopback provider scripts tool choices,
// recipe text and replies. HTML combines two recorded local Qwen outputs
// (async handler prefix supplied, repeated button-removal tail trimmed).
// DIST=app/dist OUTPUT=/tmp/orders node tools/app-order-recipe-e2e.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {createHash} = require('node:crypto');
const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const dist = path.resolve(process.env.DIST || 'app/dist');
const output = path.resolve(process.env.OUTPUT || '../orders-e2e');
fs.mkdirSync(output,{recursive:true});
const html = fs.readFileSync(path.join(__dirname,'tests/fixtures/qwen-orders.html.txt'),'utf8');
const digest = text => createHash('sha256').update(text).digest('hex');
const builds = [], calls = [], errors = [], events = [];
const record = (name, details={}) => {
  events.push({name,...details});
  console.log(name,JSON.stringify(details));
};
let building, sequence=0, denied=0;
function design(version) {
  const title = '訂單統計 V'+version;
  const label = version===1 ? '計算總件數' : '計算總件數和訂單筆數';
  const recipe = [
    'title: Order totals V'+version,'description: Summarize order quantities',
    'parameters:','- key: orders','  input_type: string','  requirement: required',
    '  description: Comma-separated order quantities','prompt: |',
    '  OrdersV'+version+'={{ orders }}',
    '  '+(version===1?'Return the sum.':'Return the sum and number of orders.'),
  ].join('\n');
  const plan = ['# '+title,'- [ ] '+label,'~~~mermaid','flowchart LR',
    'Input --> Review --> Total --> Result','Review --> Cancelled','~~~',
    '~~~actions','{"total":{"recipe":"total.yaml"}}','~~~',
    '~~~flow',JSON.stringify([{kind:'ui',label:'輸入訂單件數'},
      {kind:'recipe',action:'total',label},{kind:'result',label:'顯示統計或取消'}]),'~~~'].join('\n');
  building={version,title,recipe,plan};
  builds.push(building);
}
function completion(body) {
  sequence++;
  const say = content => ({role:'assistant',content});
  const write = (path,content) => ({role:'assistant',tool_calls:[{index:0,id:'order'+sequence,
    type:'function',function:{name:'write_file',arguments:JSON.stringify({path,content})}}]});
  const last=body.messages.at(-1);
  if (building) {
    const b=building;
    if (!b.files) {
      const text=JSON.stringify(last);
      b.dest=[...text.matchAll(/Destination: (app\/[a-f0-9]+\/APP\.md)/g)].at(-1)?.[1];
      const draft=[...text.matchAll(/app\/[a-f0-9]+\/DESIGN-[a-f0-9]+\.md/g)].at(-1)?.[0];
      assert(b.dest && draft?.startsWith(b.dest.slice(0,-6)),'expected Designer destination');
      b.files=[[draft,b.plan],[b.dest.replace('APP.md','index.html'),html],
        [b.dest.replace('APP.md','total.yaml'),b.recipe],[b.dest,b.plan+'\n{{include index.html}}']];
    }
    const file=b.files.shift();
    if(file) return write(...file);
    building=null;
    return say('已建立'+b.title+'。請啟動後輸入件數。');
  }
  if (last.role==='tool') {
    assert.match(last.content,/denied|拒絕/i);
    denied++;
    return say('Export denied');
  }
  const input=JSON.stringify(last).match(/OrdersV([12])=([0-9,]+)/);
  assert(input,'expected expanded recipe prompt');
  const [,version,orders]=input;
  const quantities=orders.split(',').map(Number);
  const total=quantities.reduce((a,b)=>a+b,0);
  calls.push([+version,orders]);
  record('recipe',{version,orders,total});
  // A model request outside the action grant must still go through policy.
  if (orders==='5,3') return write('.goose/recipes/order-export.yaml','title: Order export\nprompt: Export orders');
  return say('Total '+total+(version==='2'?' / Count '+quantities.length:''));
}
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
    const delta=completion(body);
    const chunk={id:'replay'+sequence,object:'chat.completion.chunk',model:body.model,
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
  const page=await browser.newPage({locale:'zh-TW',viewport:{width:1366,height:900}});
  page.setDefaultTimeout(15000);
  page.on('pageerror',e=>errors.push(e.message));
  const shot=async name=>{
    await page.screenshot({path:path.join(output,name+'.png')});
    record(name);
    if(process.env.E2E_HOLD_MS) await page.waitForTimeout(Number(process.env.E2E_HOLD_MS));
  };
  const run=page.locator('.app-run');
  const review=page.locator('.project-review');
  const revoke=page.locator('.app-revoke-grants');
  const guest=page.frameLocator('.app-run iframe').frameLocator('iframe[data-preview-guest]');
  const input=page.locator('#prompt:visible');
  const launch=async version=>{
    design(version);
    await input.fill(version===1?'/skill mini-app 建立訂單統計，用內附配方加總逗號分隔的件數，顯示結果或取消。':
      '修改同一個配方，在總件數後加上訂單筆數，保留原有輸入格式。');
    await shot(version===1?'01-chat':'10-edit');
    await page.click('#send');
    await page.locator('.app-designer').waitFor();
    const end=Date.now()+45000;
    while(Date.now()<end) {
      const allow=page.locator('#permissions button[data-kind=allow_once]');
      if(await allow.isVisible()) await allow.click();
      if(!building && await page.locator('.design-launch:enabled').count() && !await input.isDisabled())break;
      await page.waitForTimeout(120);
    }
    assert(!building,'build incomplete');
    await page.locator('.design-launch:enabled').waitFor();
    await page.click('.design-flow');
    await page.locator('.workflow-map [data-kind=recipe]').first().waitFor();
    await shot(version===1?'02-flow':'11-revised-flow');
    await page.click('.design-launch');
    return identity();
  };
  async function identity() {
    await guest.locator('#run').waitFor();
    const id=await run.getAttribute('data-session');
    const stamp=await run.locator('.version-stamp').innerText();
    assert(id && stamp);
    assert(await run.locator('.app-sandbox').isChecked());
    record('launch',{stamp});
    return {id,stamp};
  }
  async function enter(value) {
    await guest.locator('#orders').fill(value);
    await guest.locator('#run').click();
  }
  async function result(text) {
    await guest.getByText(text,{exact:true}).waitFor();
    await page.locator('.run-chat:enabled').waitFor();
    assert.equal(await review.count(),0);
  }
  async function inspect(version,value,photo) {
    await review.waitFor();
    const b=builds[version-1];
    assert.equal(await review.locator('summary').count(),1);
    assert.equal(await review.locator('details[open]').count(),0);
    assert.equal(await review.locator('pre').isVisible(),false);
    assert.match(await review.innerText(),/參數可不同/);
    await shot(photo);
    await review.locator('summary').click();
    const expected='/recipe '+b.dest.replace('APP.md','total.yaml')+' --sha256 '+digest(b.recipe)+' '+JSON.stringify({orders:value});
    assert.equal(await review.locator('pre').innerText(),expected);
    record('verified pin',{version,digest:digest(b.recipe),value});
  }
  // Recipe grants and review mode both leave protected file writes to the user.
  async function refuseExport(photo) {
    const before=denied;
    await enter('5,3');
    const permission=page.locator('#permissions');
    const refuse=permission.locator('button[data-kind=reject_once]');
    await refuse.waitFor();
    assert.equal(await review.count(),0);
    assert.equal(await permission.locator('details[open]').count(),0);
    assert.match(await permission.innerText(),/order-export/);
    await shot(photo);
    await refuse.click();
    await result('Export denied');
    assert.equal(denied,before+1);
  }
  async function reject() {
    const before=sequence;
    await review.getByRole('button',{name:'拒絕',exact:true}).click();
    await result('Cancelled');
    await page.waitForTimeout(600);
    assert.equal(sequence,before);
    assert.equal(await revoke.count(),0);
  }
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
    await page.click('#close-recovery');
    await page.locator('#mode:enabled').waitFor();
    const first=await launch(1);
    await enter('12,7,4');
    await inspect(1,'12,7,4','03-collapsed');
    await shot('04-verified');
    await review.getByText('本次對話允許此動作',{exact:true}).click();
    await result('Total 23');
    await revoke.waitFor();
    await shot('05-total');
    await enter('6,3');
    await result('Total 9');
    await shot('06-different-parameters');
    assert.deepEqual(calls,[[1,'12,7,4'],[1,'6,3']]);
    console.log('PASS pinned app recipe, same run and different parameters');

    await refuseExport('07-separate-tool');
    await shot('08-no-replay');

    // Same project and bytes, different App conversation. Deny the action
    // and close the second run to return to the still-authorized first run.
    await page.click('#local-sessions .shelf-open');
    await page.locator('[data-app="'+builds[0].dest+'"]').click();
    const second=await identity();
    assert.notEqual(second.id,first.id);
    assert.equal(second.stamp,first.stamp);
    assert.equal(await revoke.count(),0);
    await enter('6,3');
    await inspect(1,'6,3','09-same-version-new-conversation');
    await reject();
    await shot('09b-no-call');
    await enter('4,5');
    await inspect(1,'4,5','09c-once');
    await review.getByText('允許一次',{exact:true}).click();
    await result('Total 9');
    assert.equal(await revoke.count(),0);
    await enter('4,5');
    await inspect(1,'4,5','09d-asks-again');
    await reject();
    await page.click('.app-close');
    await page.locator('.app-run[data-session="'+first.id+'"]').waitFor();
    assert.deepEqual(await identity(),first);
    await revoke.waitFor();
    await enter('2,8');
    await result('Total 10');
    await shot('09e-original-grant');
    console.log('PASS separate tool, denied new run, original pinned grant retained');

    // Revise from the granted conversation without revoking its permission.
    await page.click('.run-edit');
    await page.locator('.app-designer').waitFor();
    const revised=await launch(2);
    assert.notEqual(revised.id,first.id);
    assert.notEqual(revised.stamp,first.stamp);
    assert.notEqual(builds[0].dest,builds[1].dest);
    assert.notEqual(digest(builds[0].recipe),digest(builds[1].recipe));
    assert.equal(await revoke.count(),0);
    await enter('2,8');
    await inspect(2,'2,8','12-revision');
    await shot('13-new-digest');
    await reject();
    await shot('14-revision-denied');
    await enter('2,8');
    await inspect(2,'2,8','15-user-retry');
    await review.getByText('本次對話允許此動作',{exact:true}).click();
    await result('Total 10 / Count 2');
    await shot('16-new-result');
    await revoke.click();
    await revoke.waitFor({state:'detached'});
    await enter('1,9');
    await inspect(2,'1,9','17-revoked');
    await reject();
    console.log('PASS new revision, rejection, manual retry, revoke');

    // Review mode may take over only for eligible pinned own actions.
    await page.click('.run-chat');
    const mode=page.locator('#mode:enabled');
    await mode.waitFor();
    const previous=await mode.inputValue();
    assert(['smart','approve'].includes(previous));
    const switchMode=async value=>{
      await mode.selectOption(value);
      await page.waitForFunction(v=>document.querySelector('#mode:enabled')?.value===v,value);
      await page.waitForTimeout(350);
      await shot(value==='review'?'18-review-mode':'20-original-mode');
      await page.click('.app-return');
      assert.deepEqual(await identity(),revised);
    };
    await switchMode('review');
    await enter('1,3,5');
    await result('Total 9 / Count 3');
    assert.equal(await revoke.count(),0);
    await shot('19-eligible-action');
    await refuseExport('19b-review-protected-tool');
    await shot('19c-no-replay');
    await page.click('.run-chat');
    await switchMode(previous);
    await enter('1,3,5');
    await inspect(2,'1,3,5','21-manual-again');
    await reject();
    await shot('22-stop');
    assert.deepEqual(calls,[[1,'12,7,4'],[1,'6,3'],[1,'5,3'],[1,'4,5'],[1,'2,8'],[2,'2,8'],[2,'1,3,5'],[2,'5,3']]);
    assert.equal(sequence,2*5+calls.length+2);
    assert.equal(denied,2);
    assert.deepEqual(errors,[]);
    console.log('PASS review mode, no ambient grants, no extra provider requests');
  } catch(error) {
    await page.screenshot({path:path.join(output,'failure.png')});
    throw error;
  } finally {
    fs.writeFileSync(path.join(output,'trace.json'),JSON.stringify({sequence,calls,denied,events,errors},null,2));
    await browser.close();
    server.close();
  }
})().catch(error=>{ console.error(error); server.close(); process.exitCode=1; });
