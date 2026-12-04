const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const assert = require('node:assert/strict');
const http = require('node:http');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

let sent;
let mcpTools = 0;
let renamed = 'Existing Goose session';
let deleted = false;
let remotePrompt;
let remoteMcp;
let uploaded;
let skill;
let extension=false;
let events;
const cwd = '/home/goose/project';
const mock = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'acp-connection-id, acp-session-id, mcp-session-id');
  if (process.env.DIST && req.url.startsWith('/local/wasm-agent/')) {
    const base = path.resolve(process.env.DIST);
    const file = path.resolve(base,new URL(req.url,'http://localhost').pathname.slice('/local/wasm-agent/'.length) || 'index.html');
    if (!file.startsWith(base+path.sep) || !fs.existsSync(file)) return res.writeHead(404).end();
    const types = {'.html':'text/html','.js':'text/javascript','.json':'application/json','.css':'text/css','.wasm':'application/wasm'};
    res.setHeader('Content-Type',types[path.extname(file)] || 'application/octet-stream');
    res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
    res.setHeader('Cross-Origin-Opener-Policy','same-origin');
    return fs.createReadStream(file).pipe(res);
  }
  if (req.method === 'OPTIONS' || req.method === 'DELETE') { res.writeHead(204).end(); return; }
  if (req.method === 'GET' && req.url === '/acp') {
    res.writeHead(200, {'content-type':'text/event-stream'});
    res.write(': connected\n\n');
    events=res;
    return;
  }
  const chunks=[];
  for await (const chunk of req) chunks.push(chunk);
  const raw=Buffer.concat(chunks);
  const json = (obj,status=200) => res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(obj));
  if (req.url.startsWith('/workspace-files?')) {
    const query=new URL(req.url,'http://localhost').searchParams;
    assert.equal(req.headers['x-secret-key'],'fixture-goose-secret');
    assert.equal(query.get('cwd'),cwd);
    uploaded=raw.toString();
    return json({path:cwd+'/'+query.get('path')},201);
  }
  if(req.url==='/mcp'){
    const frame=JSON.parse(raw);
    if(frame.id==null)return res.writeHead(202).end();
    let result;
    if(frame.method==='initialize'){
      res.setHeader('Mcp-Session-Id','mcp-demo');
      result={protocolVersion:'2025-11-25',capabilities:{tools:{},prompts:{}},serverInfo:{name:'fixture',version:'1'}};
    }
    if(frame.method==='tools/list'){
      assert.equal(req.headers['mcp-session-id'],'mcp-demo');
      mcpTools++;
      return res.writeHead(200,{'content-type':'text/event-stream'})
        .end('data: '+JSON.stringify({jsonrpc:'2.0',id:frame.id,result:{tools:[{name:'fixture-tool',inputSchema:{type:'object'}}]}})+'\n\n');
    }
    if(frame.method==='prompts/list')result={prompts:[{name:'fixture-prompt'}]};
    if(frame.method==='prompts/get')result={messages:[{role:'user',content:{type:'text',text:'MCP_CONTEXT '+frame.params.arguments.subject}}]};
    return json({jsonrpc:'2.0',id:frame.id,result});
  }
  if(req.url==='/acp'){
    const {id,method,params}=JSON.parse(raw);
    if(id==null)return res.writeHead(202).end();
    let result={};
    if(method==='initialize'){
      res.setHeader('acp-connection-id','conn');
      result={protocolVersion:1,agentCapabilities:{loadSession:true,mcpCapabilities:{http:true},promptCapabilities:{image:true,embeddedContext:true},sessionCapabilities:{list:{},delete:{}}},authMethods:[],agentInfo:{name:'goose',version:'fixture'}};
    }
    if(method==='session/list')result={sessions:deleted?[]:[{sessionId:'s1',cwd,title:renamed}]};
    if(method==='session/load')remoteMcp=params.mcpServers;
    if(method==='session/prompt'){
      remotePrompt=params.prompt;
      events?.write('data: '+JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'tool_call',toolCallId:'tool1',title:'fixture tool',status:'completed'}}})+'\n\n');
      if(params.prompt.some(block=>block.text==='REMOTE_PENDING_TEST'))await new Promise(resolve=>setTimeout(resolve,1500));
      result={stopReason:'end_turn'};
    }
    if(method==='_goose/unstable/session/rename')renamed=params.title;
    if(method==='session/delete')deleted=true;
    if(method==='_goose/unstable/sources/list')result={sources:params.type==='builtinSkill'?[{name:'builtin-test',path:'builtin://skills/builtin-test',description:'Built in',content:'Built-in skill',global:true,writable:false}]:skill?[skill]:[]};
    if(method==='_goose/unstable/slash-commands/list')result={availableCommands:[{name:'remote-test',description:'Remote command'}]};
    if(method==='_goose/unstable/sources/create'){
      assert.deepEqual(params.target,{scope:'projectDir',projectDir:cwd});
      skill={...params,path:cwd+'/.agents/skills/'+params.name,global:false,writable:true};
      result={source:skill};
    }
    if(method==='_goose/unstable/session/extensions/list')result={extensions:extension?[{extensionKey:'fixture-ext',extension:{type:'builtin',name:'fixture-ext'}}]:[]};
    if(method==='_goose/unstable/config/extensions/list')result={extensions:[{configKey:'fixture-ext',extension:{type:'builtin',name:'fixture-ext'}}]};
    if(method==='_goose/unstable/session/extensions/add')extension=true;
    if(method==='_goose/unstable/session/extensions/remove')extension=false;
    if(method==='_goose/unstable/recipes/list')result={recipes:[]};
    if(method==='_goose/unstable/recipes/parse')result={recipe:{title:'Remote example'}};
    if(method==='_goose/unstable/recipes/scan')result={has_security_warnings:false};
    if(method==='_goose/unstable/recipes/save')result={id:'recipe1'};
    return json({jsonrpc:'2.0',id,result});
  }
  sent=JSON.parse(raw);
  if(JSON.stringify(sent).includes('LOCAL_PENDING_TEST'))await new Promise(resolve=>setTimeout(resolve,1500));
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end('data: '+JSON.stringify({id:'local',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:'LOCAL_OK'},finish_reason:null}]})+'\n\ndata: '+JSON.stringify({id:'local',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
});

(async () => {
  await new Promise(resolve=>mock.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+mock.address().port;
  const fixture=JSON.parse(execFileSync('cargo',['run','--quiet','--offline','-p','broker','--example','ui_fixture','--',origin+'/v1'],{cwd:path.resolve(__dirname,'..'),encoding:'utf8'}));
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox']});
  try {
    const ctx=await browser.newContext({viewport:{width:1280,height:900}});
    await ctx.addInitScript(v=>localStorage.setItem('wasm-agent/vault/v1',v),fixture.vault);
    const page=await ctx.newPage();
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto((process.env.REACT_UI_ORIGIN||(process.env.DIST ? origin+'/local/wasm-agent/' : null)||'http://127.0.0.1:18881/local/wasm-agent/')+'?ui=html');
    await page.waitForSelector('html[data-client-ready=true]');
    await page.locator('#language-auth').selectOption('en');
    await page.getByText('Unlock an existing vault or create an encrypted vault. Only one interface can use a vault at a time.').waitFor();
    await page.locator('#language-auth').selectOption('zh-Hant');
    await page.locator('#key').evaluate((input,key)=>{input.value=key;},fixture.recovery);
    await page.locator('#recovery').click();
    await page.locator('#prompt').waitFor({state:'visible'});
    assert.equal(await page.locator('header').getByText('文字介面 · ACP').count(),0);
    assert.equal(await page.locator('#status').count(),0);
    assert.equal(await page.locator('#session-sidebar #settings-toggle').count(),1);
    await page.locator('#settings-toggle').click();
    const panel=page.locator('#settings');
    const tab=name=>panel.getByRole('tab',{name,exact:true});
    const button=name=>panel.getByRole('button',{name,exact:true});
    const textbox=name=>panel.getByRole('textbox',{name,exact:true});
    const block=name=>panel.locator('details').filter({has:page.locator('summary').getByText(name,{exact:true})});
    const open=async (section,name)=>{await tab(section).click();await block(name).locator('summary').click();};
    const save=async(scope)=>{
      await scope.getByRole('button',{name:'儲存',exact:true}).click();
      await scope.getByText('已儲存',{exact:true}).waitFor();
    };
    await open('提示詞','技能');
    await textbox('工作區相對路徑').fill('.agents/skills/reviewer/SKILL.md');
    await button('開啟').click();
    await textbox('設定內容').fill('---\nname: reviewer\ndescription: review\n---\nDYNAMIC_WORKSPACE_SKILL');
    await save(block('技能'));
    await open('代理','記憶');
    await textbox('記憶名稱').fill('favorite');
    await textbox('記憶內容').fill('taipei');
    await save(block('記憶'));
    await open('擴充功能','MCP');
    await textbox('Streamable HTTP (JSON)').fill(JSON.stringify([{name:'fixture',url:origin+'/mcp'}]));
    await save(block('MCP'));
    await panel.getByRole('textbox',{name:'測試已儲存的 MCP 伺服器'}).click();
    await page.getByRole('option',{name:'fixture',exact:true}).click();
    await button('測試連線').click();
    await panel.getByText('fixture-tool',{exact:true}).waitFor();
    assert.equal(mcpTools,1);
    await page.locator('#settings-close').click();
    const prompt=page.locator('#prompt');
    await prompt.fill('LOCAL_PENDING_TEST');
    await page.locator('#send').click();
    await page.locator('#history').getByText('LOCAL_PENDING_TEST',{exact:true}).waitFor({timeout:1000});
    assert.equal(await page.locator('#history').getByText('LOCAL_OK',{exact:true}).count(),0);
    await page.locator('#history').getByText('LOCAL_OK',{exact:true}).waitFor();
    await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    assert.equal(await page.locator('#history').getByText('LOCAL_PENDING_TEST',{exact:true}).count(),1);
    await prompt.fill('/ski');
    await page.getByRole('button',{name:'/skills',exact:true}).waitFor();
    await prompt.fill('/help');
    await page.locator('#send').click();
    await page.getByRole('button',{name:'/clear',exact:true}).waitFor();
    assert.equal(await prompt.inputValue(),'/');
    await prompt.fill('/skill reviewer');
    await page.locator('#send').click();
    await page.waitForFunction(()=>document.querySelector('#history').innerText.split('LOCAL_OK').length>=3);
    await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    assert.match(JSON.stringify(sent),/DYNAMIC_WORKSPACE_SKILL/);
    await prompt.fill('/prompt fixture/fixture-prompt subject=taipei');
    await page.locator('#send').click();
    await page.waitForFunction(()=>document.querySelector('#history').innerText.split('LOCAL_OK').length>=4);
    assert.match(JSON.stringify(sent),/MCP_CONTEXT taipei/);
    await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    await page.locator('#new-session').click();
    await page.waitForFunction(()=>document.querySelectorAll('#local-session-items .session-row').length>=2);
    await page.getByRole('button',{name:'搜尋本機對話',exact:true}).click();
    const searchDialog=page.getByRole('dialog',{name:'搜尋本機對話'});
    const searchInput=searchDialog.getByLabel('搜尋本機對話');
    await searchInput.pressSequentially('LOCAL_PENDING_TEST');
    assert.equal(await searchInput.inputValue(),'LOCAL_PENDING_TEST');
    await searchInput.press('Backspace');
    await searchInput.pressSequentially('T');
    await searchDialog.getByRole('button',{name:'搜尋',exact:true}).click();
    await searchDialog.getByRole('button',{name:/LOCAL_PENDING_TEST/}).first().click();
    await page.locator('#history').getByText('LOCAL_PENDING_TEST',{exact:true}).waitFor();
    await page.waitForFunction(()=>{const e=[...document.querySelectorAll('#history article')].find(e=>e.textContent.includes('LOCAL_PENDING_TEST'));const sc=document.querySelector('.conversation-scroll');return e&&e.getBoundingClientRect().top>=sc.getBoundingClientRect().top&&e.getBoundingClientRect().top<sc.getBoundingClientRect().bottom;});
    await page.locator('#settings-toggle').click();
    await tab('代理').click();
    await panel.getByLabel('伺服器名稱').fill('Goose fixture');
    await panel.getByLabel('ACP 端點網址').fill(origin+'/acp');
    await panel.getByLabel(/憑證（Bearer/).fill('fixture-goose-secret');
    await save(panel);
    await open('流程配方','Recipe');
    await tab('ACP · Goose fixture').click();
    await textbox('YAML / JSON').fill('title: Remote example\ndescription: test');
    await save(block('Recipe'));
    await open('擴充功能','MCP');
    await tab('ACP · Goose fixture').click();
    await textbox('HTTP MCP (JSON)').fill(JSON.stringify([{name:'remote',url:origin+'/mcp'}]));
    await save(block('MCP'));
    await open('代理','ACP 工作區檔案');
    await textbox('遠端檔案服務路徑').fill('/workspace-files');
    await save(block('ACP 工作區檔案'));
    await page.locator('#settings-close').click();
    await page.getByRole('button',{name:renamed,exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#backend-status').innerText==='Goose fixture');
    await prompt.fill('REMOTE_PENDING_TEST');
    await page.locator('#send').click();
    await page.locator('#history').getByText('REMOTE_PENDING_TEST',{exact:true}).waitFor({timeout:1000});
    await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    assert.equal(await page.locator('#history').getByText('REMOTE_PENDING_TEST',{exact:true}).count(),1);
    await prompt.fill('/');
    await page.getByRole('button',{name:'/remote-test',exact:true}).waitFor();
    await prompt.fill('');
    assert.deepEqual(remoteMcp,[{type:'http',name:'remote',url:origin+'/mcp',headers:[]}]);
    await page.locator('#settings-toggle').click();
    await open('提示詞','技能');
    await tab('ACP · Goose fixture').click();
    await panel.getByRole('textbox',{name:'遠端技能'}).click();
    await page.getByRole('option',{name:'builtin-test · Global'}).click();
    await textbox('技能內容').waitFor();
    assert.equal(await textbox('技能內容').inputValue(),'Built-in skill');
    await button('新增技能').click();
    await textbox('技能名稱').fill('remote-review');
    await textbox('技能說明').fill('Remote review');
    await textbox('技能內容').fill('Review important claims.');
    await save(block('技能'));
    assert.equal(skill.name,'remote-review');
    await open('擴充功能','擴充套件');
    await tab('ACP · Goose fixture').click();
    await button('載入原生擴充清單').click();
    await textbox('伺服器已設定的擴充功能').click();
    await page.getByRole('option',{name:'fixture-ext',exact:true}).click();
    await button('加入此對話').click();
    await button('從對話移除').click();
    await button('從對話移除').waitFor({state:'hidden'});
    assert.equal(extension,false);
    await page.locator('#settings-close').click();
    const add=page.getByRole('button',{name:'檔案',exact:true});
    await add.click();
    await page.getByText('附加到遠端訊息',{exact:true}).locator('input').setInputFiles({name:'notes.md',mimeType:'text/markdown',buffer:Buffer.from('Embedded context')});
    await page.getByRole('button',{name:'notes.md · 移除'}).waitFor();
    await prompt.fill('Read notes');
    await page.locator('#send').click();
    await page.getByRole('button',{name:'notes.md · 移除'}).waitFor({state:'hidden'});
    const activity=page.locator('.inline-activity');
    await activity.waitFor();
    assert.equal(await activity.evaluate(el=>el.nextElementSibling?.classList.contains('composer')),true);
    assert.equal(await activity.evaluate(el=>el.open),false);
    await activity.locator('summary').first().click();
    await activity.getByText(/fixture tool/).waitFor();
    assert.equal(await page.locator('#activity').count(),0);
    for (const viewport of [{width:1280,height:900},{width:390,height:700}]) {
      await page.setViewportSize(viewport);
      await page.evaluate(()=>{
        const filler=document.createElement('div');
        filler.style.height='1800px';
        filler.dataset.testFiller='true';
        document.querySelector('#history').prepend(filler);
      });
      const dock=page.locator('.composer-dock'), input=page.locator('#prompt');
      await page.waitForFunction(()=>parseFloat(getComputedStyle(document.querySelector('.conversation-scroll')).paddingBottom)>=document.querySelector('.composer-dock').offsetHeight);
      const geometry=await page.evaluate(()=>{
        const main=document.querySelector('main'), scroll=document.querySelector('.conversation-scroll'), dock=document.querySelector('.composer-dock');
        return {main:main.getBoundingClientRect().bottom, scroll:scroll.getBoundingClientRect().bottom,
          dockTop:dock.getBoundingClientRect().top, padding:parseFloat(getComputedStyle(scroll).paddingBottom),
          dockHeight:dock.offsetHeight, background:getComputedStyle(document.querySelector('.composer')).backgroundColor};
      });
      assert(Math.abs(geometry.main-geometry.scroll)<2 && geometry.dockTop<geometry.scroll,'composer overlays full-height conversation');
      assert(geometry.padding>=geometry.dockHeight,'scroll space clears the floating composer');
      assert.match(geometry.background,/rgba\(/,'composer background is translucent');
      const before=await input.boundingBox();
      await page.locator('.conversation-scroll').evaluate(el=>{el.scrollTop=0;});
      const atTop=await input.boundingBox();
      await page.locator('.conversation-scroll').evaluate(el=>{el.scrollTop=el.scrollHeight;});
      const atBottom=await input.boundingBox();
      assert(before && atTop && atBottom && Math.abs(atTop.y-atBottom.y)<2,'composer stays in place while transcript scrolls');
      assert(atTop.y>=0 && atTop.y+atTop.height<=viewport.height,'composer remains visible');
      assert((await dock.boundingBox()).y>=0,'expanded activity does not hide composer');
      await page.locator('[data-test-filler]').evaluate(el=>el.remove());
    }
    await page.setViewportSize({width:1280,height:900});
    assert.equal(remotePrompt[1].resource.text,'Embedded context');
    if(!await page.getByText('上傳檔案至遠端工作區',{exact:true}).isVisible())await add.click();
    await page.getByText('上傳檔案至遠端工作區',{exact:true}).locator('input').setInputFiles({name:'raw.bin',mimeType:'application/octet-stream',buffer:Buffer.from('binary upload')});
    await page.waitForFunction(p=>document.querySelector('#prompt').value.includes(p),cwd+'/uploads/raw.bin');
    assert.equal(uploaded,'binary upload');
    await page.locator('#remote-session-items summary').click();
    page.once('dialog',dialog=>dialog.accept('Renamed'));
    await page.locator('#remote-session-items').getByRole('button',{name:'重新命名'}).click();
    await page.getByRole('button',{name:'Renamed',exact:true}).waitFor();
    assert.equal(renamed,'Renamed');
    await page.locator('#remote-session-items summary').click();
    page.once('dialog',dialog=>dialog.accept());
    await page.locator('#remote-session-items').getByRole('button',{name:'刪除'}).click();
    await page.getByRole('button',{name:'Renamed',exact:true}).waitFor({state:'hidden'});
    assert.equal(deleted,true);
    assert.deepEqual(errors,[]);
    console.log('PASS workspace skills, memory, slash, HTTP MCP, remote recipes, attachments, uploads, and sessions');
  } finally {
    await browser.close();
    mock.closeAllConnections();
    mock.close();
  }
})().catch(error=>{console.error(error);process.exit(1);});
