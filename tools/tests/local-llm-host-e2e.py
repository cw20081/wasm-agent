"""Full, non-mocked PWA: real Settings, workspace grant, plugin frame, proxy, model requests.
Run from repo: python tools/tests/local-llm-host-e2e.py DIST ASSET_DIR OUT
ASSET_DIR: verified wllama/{index.js,wllama.wasm}, models/{smol.gguf,stories.gguf}.
Only local transport of the pinned distribution assets is substituted; no simulated LLM.
Optional UI_FIXTURE_BIN uses a synthetic local test vault; no secrets go in the recording.
"""
import argparse, base64, hashlib, json, mimetypes, os, re, shutil, subprocess, sys, tempfile, threading, time
from pathlib import Path
from http.server import ThreadingHTTPServer,SimpleHTTPRequestHandler
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright
dist,assets,out=[Path(v).resolve() for v in sys.argv[1:4]]; out.mkdir(exist_ok=True,parents=True)
repo=Path(__file__).resolve().parents[2]; plug=repo/'examples/local-llm'
assert (dist/'index.html').is_file()
extra={'/__fixture/smol.gguf':assets/'models/smol.gguf','/__fixture/stories.gguf':assets/'models/stories.gguf'}
native_path=os.getenv('HOST_DECISION_GGUF')
if native_path:extra['/__fixture/laya.gguf']=Path(native_path).resolve()
for p in ['manifest.json','index.html','app.js','runtime.js','LICENSE-wllama.txt']:extra['/__example/'+p]=plug/p
for name,sha in [('index.js','39fe66c525981b00933f01f2d974cca051fd408cac27cf00720f8daf0421ac39'),('wllama.wasm','4479bbad00e1d88b434c846313ceac3e47b4fb96107e691546e78ea3d99f62f5')]:
    assert hashlib.sha256((assets/'wllama'/name).read_bytes()).hexdigest()==sha
class Local(SimpleHTTPRequestHandler):
    def translate_path(self,url):
        key=urlsplit(url).path
        if key in extra:return str(extra[key])
        p=(dist/('index.html' if key=='/' else key.lstrip('/'))).resolve()
        return str(p if p.is_relative_to(dist) else dist/'not-found')
    def end_headers(self):
        self.send_header('Cross-Origin-Opener-Policy','same-origin');self.send_header('Cross-Origin-Embedder-Policy','require-corp')
        self.send_header('Cross-Origin-Resource-Policy','cross-origin');self.send_header('Access-Control-Allow-Origin','*')
        super().end_headers()
    def log_message(self,*args):pass
server=ThreadingHTTPServer(('127.0.0.1',0),Local);threading.Thread(target=server.serve_forever,daemon=True).start()
origin='http://127.0.0.1:'+str(server.server_port)
env=os.environ;args=['--no-sandbox','--disable-dev-shm-usage','--disable-gpu']
if env.get('CHROMIUM_SINGLE_PROCESS')=='1':args+=['--single-process','--no-zygote']
report={'steps':[],'dialogs':[]}
cfg={'models':[{'id':'chat-fast','modelPath':'/workspace/models/smol.gguf','mode':'chat','nCtx':8192,'nParallel':2},
               {'id':'story','modelPath':'/workspace/models/stories.gguf','mode':'chat','nCtx':256,'nParallel':1}],
     'maxResidentModels':2,'idleSeconds':120}
if native_path:cfg['models'].append({'id':'route-native','modelPath':'/workspace/models/laya.gguf','mode':'decision','nCtx':2048})
def note(step):print(step,flush=True);report['steps'].append(step)
with tempfile.TemporaryDirectory(dir=out.parent,prefix='wllama-test-browser-') as profile, sync_playwright() as pw:
    # A disposable NON-incognito profile: private contexts impose small temporary
    # quotas that aren't representative when staging hundreds of MiB in OPFS.
    ctx=pw.chromium.launch_persistent_context(profile,headless=True,executable_path=env.get('CHROMIUM_EXECUTABLE') or shutil.which('chromium'),
        args=args,locale='zh-TW',viewport={'width':1360,'height':940})
    # Recording starts after Vault unlock; never record key or recovery screen.
    page=ctx.new_page();page.set_default_timeout(25000)
    for name in ['index.js','wllama.wasm']:
        url='https://cdn.jsdelivr.net/npm/@wllama/wllama@4.1.0/esm/'+('wasm/' if name.endswith('wasm') else '')+name
        ctx.route(url,lambda route,req,n=name:route.fulfill(path=str(assets/'wllama'/n),headers={'Access-Control-Allow-Origin':'*','Cross-Origin-Resource-Policy':'cross-origin','Content-Type':'application/wasm' if n.endswith('wasm') else 'text/javascript'}))
    def dialog(d):
        report['dialogs'].append(d.message); print('Dialog:',d.message[:240],flush=True)
        cdn_get=any(text in d.message for text in (
            '目前對 https://cdn.jsdelivr.net 的請求使用 GET。',
            'The current request to https://cdn.jsdelivr.net uses GET.',
        ))
        if d.type=='confirm' and (cdn_get or 'local' in d.message.lower() or 'LLM' in d.message or 'plugin' in d.message.lower()):d.accept()
        elif d.type=='alert':d.accept()
        else:d.dismiss()
    page.on('dialog',dialog)
    page.on('pageerror',lambda e:print('PAGE ERROR',e,flush=True))
    page.on('console',lambda m:print('PAGE',m.type,m.text[:300],flush=True) if m.type=='error' else None)
    fixture=None
    if env.get('UI_FIXTURE_BIN'):
        fixture=json.loads(subprocess.check_output([env['UI_FIXTURE_BIN'],'llm://local/v1','chat-fast'],text=True))
        page.add_init_script("if(window===top&&location.protocol.startsWith('http')&&!localStorage.getItem('wasm-agent/vault/v1'))localStorage.setItem('wasm-agent/vault/v1',"+json.dumps(fixture['vault'])+");")
    page.goto(origin);page.locator('html[data-client-ready="true"]').wait_for(state='attached')
    if page.locator('#language-auth').is_visible():page.select_option('#language-auth','zh-Hant')
    if fixture:
        recovery=fixture['recovery'];page.fill('#key',recovery);page.click('#recovery')
    else:
        page.click('#create-vault');page.click('#private-inference');page.fill('#provider-url','llm://local/v1');page.fill('#provider-model','chat-fast')
        page.fill('#provider-max','64');page.fill('#provider-context-limit','4096');page.check('#vault-key-only');page.click('#provider-form button[type=submit]')
        recovery=page.locator('#new-recovery').inner_text();page.locator('#close-recovery').click()
    page.locator('#mode:enabled').wait_for()
    if native_path:
        # Prepare a second local profile; credentials are never captured. Changing profiles
        # locks the vault, so do this before any temporary file consent or recording.
        page.click('#settings-toggle');page.get_by_role('tab',name=re.compile('^模型$|^Models$')).click()
        page.click('#add-provider');page.fill('#provider-name','Local Decision');page.fill('#provider-url','llm://local/systemone')
        page.fill('#provider-model','route-native');page.locator('#provider-auth').uncheck()
        page.click('#provider-form button[type=submit]')
        page.locator('#key:visible').wait_for();page.fill('#key',recovery);page.click('#recovery');page.locator('#mode:enabled').wait_for()
        # Adding a generic decision endpoint selects it as active. Restore the
        # original chat provider explicitly; System 1 selects its own profile later.
        page.click('#settings-toggle');page.get_by_role('tab',name=re.compile('^模型$|^Models$')).click()
        page.locator('#settings-models').get_by_role('button',name=re.compile('^(使用|Use)$')).first.click()
        page.locator('#key:visible').wait_for();page.fill('#key',recovery);page.click('#recovery');page.locator('#mode:enabled').wait_for()
    # Stage real files in this PWA's ephemeral test workspace before opening Settings.
    print('Disk for ephemeral PWA profile:',page.evaluate('navigator.storage.estimate()'),flush=True)
    sizes=page.evaluate("""async native=>{
      let d=await navigator.storage.getDirectory();for(const s of ['wasm-agent','workspace','models'])d=await d.getDirectoryHandle(s,{create:true});
      const sizes=[];for(const n of ['smol.gguf','stories.gguf',...(native?['laya.gguf']:[])]){
        const h=await d.getFileHandle(n,{create:true});await (await fetch('/__fixture/'+n)).body.pipeTo(await h.createWritable());sizes.push((await h.getFile()).size);
      }return sizes;
    }""",bool(native_path));assert sizes==[105454432,19077344]+([449397728] if native_path else []);note('Full PWA unlocked; real GGUFs staged')
    # Capture the real tab through CDP; encode original frame durations, including user-visible waits.
    cdp=ctx.new_cdp_session(page); frames=out/'frames';frames.mkdir(exist_ok=True);timings=[]
    def onframe(event):
        n=len(timings);p=frames/('%06d.jpg'%n);p.write_bytes(base64.b64decode(event['data']))
        timings.append((p,time.monotonic()));cdp.send('Page.screencastFrameAck',{'sessionId':event['sessionId']})
    cdp.on('Page.screencastFrame',onframe)
    cdp.send('Page.startScreencast',{'format':'jpeg','quality':78,'maxWidth':1360,'maxHeight':940,'everyNthFrame':4})
    def show(label,seconds=2):
        note(label);page.wait_for_timeout(seconds*1000)
        page.screenshot(path=str(out/(str(len(report['steps'])).zfill(2)+'.png')))
    try:
        page.click('#settings-toggle');page.get_by_role('tab',name=re.compile('擴充功能|Extensions')).click()
        field=page.get_by_role('textbox',name=re.compile('Manifest 網址|Manifest URL'));field.fill(origin+'/__example/manifest.json');show('Settings: install the one local_llm manifest')
        page.get_by_role('button',name=re.compile('^(安裝|Install)$')).click()
        row=page.locator('[data-plugin-block=local_llm]');row.wait_for(timeout=70000)
        switch=row.get_by_role('switch',name=re.compile('^啟用$|^Enabled$'))
        if switch.count() and not switch.is_checked():switch.check()
        plus=row.get_by_role('button',name=re.compile('新增協定|Add scheme'));plus.click()
        row.get_by_role('textbox',name=re.compile('內部協定名稱|[Ss]cheme name')).fill('llm')
        row.get_by_role('button',name=re.compile('^儲存$|^Save$')).click()
        launch=re.compile('啟動參數|Launch parameters');row.get_by_role('button',name=launch).click()
        field=row.get_by_role('textbox',name=launch);field.fill('{\n  "models": [\n    '+',\n    '.join(json.dumps(x,ensure_ascii=False) for x in cfg['models'])+'\n  ],\n  "maxResidentModels": 2,\n  "idleSeconds": 120\n}');field.scroll_into_view_if_needed();show('One installed engine, independently configured model paths and slots',3)
        row.get_by_role('button',name=re.compile('儲存並套用|Save and apply')).click();row.get_by_role('button',name=launch).wait_for()
        assert any('/workspace/models/smol.gguf' in d and '/workspace/models/stories.gguf' in d for d in report['dialogs'])
        note('Explicit host read-only file grant for both exact paths')
        page.click('#settings-close')
        page.click('#editor-toggle');picker=page.get_by_label(re.compile('選擇 WASM Plugin|Select WASM Plugin'),exact=False)
        picker.select_option('local_llm');frame=page.frame_locator('iframe[title="Local LLM (wllama)"]').frame_locator('iframe[data-plugin-guest]')
        frame.locator('#model-list option[value=chat-fast]').wait_for(state='attached')
        first=frame.locator('#model-list');first.select_option('chat-fast');show('Production plugin panel: chat-fast')
        frame.locator('#chat-input').fill('Say hello in three words.');frame.locator('#chat-send').click()
        frame.locator('#status').filter(has_text='chat-fast：完成').wait_for(timeout=120000)
        response=frame.locator('#chat-output').inner_text();assert response.strip();report['panelChatFast']=response;show('SmolLM2: actual streamed output',3)
        first.select_option('story');frame.locator('#chat-input').fill('Once upon a time');frame.locator('#chat-send').click()
        frame.locator('#status').filter(has_text='story：完成').wait_for(timeout=120000)
        response=frame.locator('#chat-output').inner_text();assert response.strip();report['panelStory']=response;show('A second model: different real response',3)
        # The exposed production Rust→browser proxy hook, not a test inference API.
        checks=page.evaluate("""async()=>{
          const run=async(path,data)=>{const r=await globalThis.wasmAgentProxyFetch({method:data?'POST':'GET',
            url:'llm://local'+path,headers:data?[['content-type','application/json']]:[],bodyB64:data?btoa(JSON.stringify(data)):null});
            return [r.status,await r.json()];};
          const list=await run('/v1/models'),unknown=await run('/v1/chat/completions',{model:'not-configured',messages:[{role:'user',content:'hello'}]});
          const ok=await Promise.all(['chat-fast','story'].map(model=>run('/v1/chat/completions',{model,messages:[{role:'user',content:'say hello'}],max_tokens:4})));
          return {list,unknown,ok};
        }""")
        assert [m['id'] for m in checks['list'][1]['data']]==['chat-fast','story']+(['route-native'] if native_path else []);assert checks['unknown'][0]==404
        assert [x[1]['model'] for x in checks['ok']]==['chat-fast','story'];assert all(x[0]==200 and x[1]['choices'] for x in checks['ok'])
        report['proxy']=checks;note('Formal host proxy: list, 404/no fallback, two exact concurrent model IDs')
        # Passive probe: calls pass unchanged to the same production proxy. Record
        # only scheme/model/status (no tokens or prompts); never synthesize responses.
        page.evaluate('''()=>{const original=globalThis.wasmAgentProxyFetch, trace=[];
          globalThis.localRouteTestTrace=trace;
          globalThis.wasmAgentProxyFetch=async function(request,...rest){
            const response=await original.call(this,request,...rest);let model='';
            try{model=JSON.parse(atob(request.bodyB64)).model}catch{}
            if(request.url.startsWith('llm://local/'))trace.push({url:request.url,model,status:response.status});
            return response;
          }
        }''')
        page.locator('#mode').select_option('chat');page.fill('#prompt','Reply with exactly one friendly English greeting.')
        page.click('#send');bot=page.locator('#history article[data-user=false]').last
        bot.filter(has_text=re.compile(r'\S{4}')).wait_for(timeout=150000)
        page.locator('#cancel:enabled:visible').wait_for(state='hidden',timeout=150000)
        report['conversation']=bot.inner_text();assert not re.search(r'unknown-model|not approved|error:|failed to|超過模型|未設定',report['conversation'],re.I)
        report['conversationRoute']=page.evaluate('localRouteTestTrace')
        assert any(x['model']=='chat-fast' and x['status']==200 and x['url'].endswith('/chat/completions') for x in report['conversationRoute']),report['conversationRoute']
        show('Real PWA conversation through the configured local model',3)
        if native_path:
            page.click('#settings-toggle');page.get_by_role('tab',name=re.compile('^模型$|^Models$')).click()
            selector=page.get_by_label(re.compile('System 1 provider (設定檔|profile)'))
            selector.select_option(label='Local Decision')
            test=page.get_by_role('button',name=re.compile('測試 System 1 相容性|Test System 1 compatibility'))
            test.scroll_into_view_if_needed();show('System 1: separate saved provider and model',2)
            test.click();page.get_by_role('status').filter(has_text=re.compile('已正確回應兩個|valid answers')).wait_for(timeout=180000)
            trace=page.evaluate('localRouteTestTrace')
            report['systemOneRoute']=[x for x in trace if x['model']=='route-native']
            assert report['systemOneRoute'] and all(x['status']==200 for x in report['systemOneRoute']),trace
            show('Production System 1 compatibility: two real native Laya decisions',4)
        if not native_path:page.click('#settings-toggle')
        page.get_by_role('tab',name=re.compile('擴充功能|Extensions')).click()
        row=page.locator('[data-plugin-block=local_llm]');row.get_by_role('button',name=launch).click()
        row.get_by_role('button',name=re.compile('撤銷.*檔案|Revoke.*file',re.I)).click()
        row.get_by_role('button',name=launch).wait_for()
        page.wait_for_timeout(500)
        revoked=page.evaluate("""async()=>{
          const r=await wasmAgentProxyFetch({method:'POST',url:'llm://local/v1/chat/completions',headers:[['content-type','application/json']],
            bodyB64:btoa(JSON.stringify({model:'chat-fast',messages:[{role:'user',content:'hi'}],max_tokens:2}))});return [r.status,await r.json()];
        }""")
        report['revoked']=revoked;assert revoked[0]==403 and revoked[1]['error']['code']=='file-not-approved',revoked
        show('Revoke: prior model returns 403/file-not-approved after host remount',2)
        row.get_by_role('button',name=launch).click()
        row.get_by_role('button',name=re.compile('儲存並套用|Save and apply')).click()
        row.get_by_role('button',name=launch).wait_for()
        page.click('#settings-close');frame.locator('#model-list option[value=chat-fast]').wait_for(state='attached',timeout=45000)
        frame.locator('#model-list').select_option('chat-fast');frame.locator('#chat-input').fill('Hello.');frame.locator('#chat-send').click()
        frame.locator('#status').filter(has_text='chat-fast：完成').wait_for(timeout=120000)
        assert frame.locator('#chat-output').inner_text().strip()
        show('Explicitly re-grant the same files: real inference works again',3)
    except Exception:
        page.screenshot(path=str(out/'failure.png'));print('Failure visible text:',page.locator('body').inner_text()[-2800:],flush=True)
        for f in page.frames[1:]:
            try:print('iframe:',f.locator('body').inner_text(timeout=2000)[-1400:],flush=True)
            except:pass
        raise
    finally:
        cdp.send('Page.stopScreencast');(out/'report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2))
        if timings:
            rows=[]
            for i,(p,t) in enumerate(timings):
                rows+=["file '"+str(p)+"'","duration %.3f"%(max(.04,min(5,timings[i+1][1]-t)) if i+1<len(timings) else 2.0)]
            rows+=["file '"+str(timings[-1][0])+"'"];(out/'frames.ffconcat').write_text('\n'.join(rows)+'\n')
        ctx.close()
server.shutdown()
