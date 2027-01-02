// Run against a full Trunk distribution (never a reconstructed UI).
// Synthetic mic tone -> Chromium capture/recorder -> real upload adapter;
// loopback endpoints check wire format, not recognition quality or cloud availability.
// Browser SpeechRecognition/synthesis responses are deterministic test doubles.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const dist = path.resolve(process.env.DIST || 'app/dist-release');
const output = path.resolve(process.env.OUTPUT || '../voice-e2e');
fs.mkdirSync(output, { recursive:true });
const checks=[], modelCalls=[], uploads=[], speeches=[], errors=[];
const plan='# Voice test application\n- [x] Voice bridge checks\n~~~flow\n[{"kind":"ui","label":"Practice"},{"kind":"result","label":"Transcript"}]\n~~~';
const html='<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><style>body{font:16px system-ui;margin:0;padding:24px;background:#f2f5f7;color:#20313b}main{max-width:720px;margin:auto;background:white;padding:24px;border:1px solid #d5dde1;border-radius:12px}h1{margin:0;font-size:22px}p{line-height:1.55}button{background:#145372;color:white;padding:9px 12px;border:0;border-radius:6px;margin:3px}output{display:block;background:#edf3f5;min-height:24px;padding:12px;margin-top:12px}</style><body><main><h1>App 共用語音驗收</h1><p>用英語朗讀一句話，查看目前語音供應商回傳的文字。</p><button id="listen">開始辨識</button><button id="finish">結束收音</button><button id="speak">朗讀例句</button><button id="abort">取消</button><output id="result"></output></main><script>'+String.raw`
let control;const result=document.querySelector('#result');
const call=async fn=>{control=new AbortController();result.textContent='WAIT';try{result.textContent='OK: '+(await fn(control.signal)??'finished')}catch(e){result.textContent='ERR: '+e.message}};
document.querySelector('#listen').onclick=()=>call(signal=>wasmAgentVoice.listen({lang:'en-US',signal}));
document.querySelector('#speak').onclick=()=>call(signal=>wasmAgentVoice.speak('App voice check.',{lang:'en-US',signal}));
document.querySelector('#finish').onclick=()=>wasmAgentVoice.stopListening();
document.querySelector('#abort').onclick=()=>control.abort();
`+'</script></body></html>';
const wav=(rate,seconds)=>{const n=Math.round(rate*seconds),b=Buffer.alloc(44+n*2);
  b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);
  b.writeUInt16LE(1,22);b.writeUInt32LE(rate,24);b.writeUInt32LE(rate*2,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);
  b.write('data',36);b.writeUInt32LE(2*n,40);for(let i=0;i<n;i++)b.writeInt16LE(Math.round(8192*Math.sin(i*2*Math.PI*440/rate)),44+i*2);
  return b;};
const audioIn=path.join(output,'synthetic-mic.wav');
const tinyAssets=process.env.TINYASR_ASSETS && path.resolve(process.env.TINYASR_ASSETS);
const tinyDir=path.resolve(__dirname,'../examples/tinyasr');
const pack=tinyAssets && JSON.parse(fs.readFileSync(path.join(tinyDir,'manifest-en.json')));
if(tinyAssets){
  // Generated speech, not a user's audio. The pinned model's bytes are unaltered.
  execFileSync('ffmpeg',['-nostdin','-y','-v','error','-f','lavfi','-i',"flite=text='Please open the window and read the next sentence':voice=slt",'-af','apad=pad_dur=0.8','-ar','44100','-ac','1','-c:a','pcm_s16le',audioIn]);
} else fs.writeFileSync(audioIn,wav(44100,3));
// This tiny installable fixture synthesizes a tone, not human speech. It
// verifies the TTS plugin ABI, pinned package selection and browser decoding.
const toneSource='<!doctype html><html><script>window.toneTts=(text,language)=>{if(text!=="App voice check."||language!=="en-US")throw Error("Unexpected plugin input");return {mimeType:"audio/wav",audioBase64:"'+wav(16000,.2).toString('base64')+'"}};</script></html>';
const toneManifest={id:'voice_tone_fixture',name:'Voice TTS fixture',version:'1.0.0',manifestVersion:2,headless:true,
  componentWorld:'wasm-agent:ui-plugin/plugin@1.0.0',bridge:'javascript',view:'index.html',
  tools:[{name:'js_synthesize',description:'Return a synthetic test tone for exact text and language.',
    inputSchema:{type:'object',properties:{text:{type:'string'},language:{type:'string'}},required:['text','language']},
    outputSchema:{type:'object',properties:{mimeType:{type:'string'},audioBase64:{type:'string'}},required:['mimeType','audioBase64']}}],
  workspaceMethods:{js_synthesize:{path:['toneTts'],arguments:['text','language']}},
  workspaceAssets:[{path:'index.html',url:'index.html',sha256:require('node:crypto').createHash('sha256').update(toneSource).digest('hex')}]};
const check=(s,v=true)=>{assert.ok(v,s);checks.push(s);console.log('PASS',s)};
const json=(res,x,code=200)=>res.writeHead(code,{'Content-Type':'application/json'}).end(JSON.stringify(x));
const textReply='Fixture tutor welcomes you.';
let cursor=0,dest,draft,failStt=false;
async function serve(req,res){
  const u=new URL(req.url,'http://localhost');
  if(u.pathname==='/tone/manifest.json')return json(res,toneManifest);
  if(u.pathname==='/tone/index.html')return res.writeHead(200,{'Content-Type':'text/html'}).end(toneSource);
  if(tinyAssets&&u.pathname==='/tiny/manifest.json'){
    return json(res,{...pack,workspaceAssets:pack.workspaceAssets.map(a=>({...a,url:a.path}))});
  }
  if(tinyAssets&&u.pathname.startsWith('/tiny/')){
    const asset=pack.workspaceAssets.find(a=>'/tiny/'+a.path===u.pathname);
    if(!asset)return res.writeHead(404).end();
    const file=path.join(asset.url.startsWith('https:')?tinyAssets:tinyDir,asset.path);
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':fs.statSync(file).size});fs.createReadStream(file).pipe(res);return;
  }
  if(u.pathname==='/v1/models')return json(res,{object:'list',data:[{id:'fixture',object:'model'}]});
  if(req.method==='POST'){
    const chunks=[];for await(const c of req)chunks.push(c);const body=Buffer.concat(chunks);
    if(u.pathname==='/v1/audio/transcriptions'){
      const form=await new Response(body,{headers:{'content-type':req.headers['content-type']}}).formData();
      assert.equal(form.get('response_format'),'json');
      const file=form.get('file'),bytes=Buffer.from(await file.arrayBuffer());
      assert.equal(bytes.subarray(0,4).toString(),'RIFF');assert.equal(bytes.subarray(8,12).toString(),'WAVE');
      assert.equal(bytes.readUInt32LE(24),16000);assert.equal(bytes.readUInt16LE(22),1);assert.equal(bytes.readUInt16LE(34),16);
      const sample=bytes.subarray(44);assert(sample.length>=1000 && sample.some(n=>n!==0),'recorded nonempty samples');
      uploads.push({model:form.get('model'),lang:form.get('language'),bytes:bytes.length,auth:req.headers.authorization||null});
      return failStt?json(res,{error:{message:'fixture service unavailable'}},503):json(res,{text:'Remote microphone verified.'});
    }
    if(u.pathname==='/v1/audio/speech'){
      const b=JSON.parse(body);assert.equal(b.response_format,'mp3');speeches.push({...b,auth:req.headers.authorization||null});
      return res.writeHead(200,{'Content-Type':'audio/wav'}).end(wav(16000,0.25));
    }
    if(u.pathname==='/v1/chat/completions'){
      const b=JSON.parse(body),t=JSON.stringify(b.messages),current=[...t.matchAll(/Destination: (app\/[a-f0-9]+\/APP\.md)/g)].at(-1)?.[1];
      modelCalls.push({model:b.model,designer:!!current});let file;
      if(current){if(!cursor){dest=current;draft=[...t.matchAll(/app\/[a-f0-9]+\/DESIGN-[a-f0-9]+\.md/g)].at(-1)?.[0]}
        file=[[draft,plan],[dest.replace('APP.md','index.html'),html],[dest,plan+'\n{{include index.html}}']][cursor++];if(!file)cursor=0}
      const delta=file?{role:'assistant',tool_calls:[{index:0,id:'call'+modelCalls.length,type:'function',function:{name:'write_file',arguments:JSON.stringify({path:file[0],content:file[1]})}}]}:{role:'assistant',content:current?'Built voice app.':textReply};
      return res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+JSON.stringify({id:'voice-'+modelCalls.length,object:'chat.completion.chunk',model:'fixture',choices:[{index:0,delta,finish_reason:file?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n');
    }
  }
  const file=path.resolve(dist,decodeURIComponent(u.pathname).replace(/^\/+/, '')||'index.html');
  if(!file.startsWith(dist+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile())return res.writeHead(404).end();
  const types={'.wasm':'application/wasm','.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.webmanifest':'application/manifest+json'};
  res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream','Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Resource-Policy':'same-origin','Cache-Control':'no-cache'});fs.createReadStream(file).pipe(res);
}
const reportFixtureError=(e,res)=>{errors.push(e.stack);if(!res.headersSent)json(res,{error:'fixture wire validation failed'},400);else res.end()};
const server=http.createServer((req,res)=>{
  if(req.url.startsWith('/v1/audio/'))return res.writeHead(404).end();
  serve(req,res).catch(e=>reportFixtureError(e,res));
});
let caller, preflights=0;
const provider=http.createServer((req,res)=>{
  // A separately bound loopback origin exercises real CORS. No fixtures leave the machine.
  if(req.headers.origin!==caller || !['/v1/audio/speech','/v1/audio/transcriptions'].includes(req.url))return res.writeHead(403).end();
  res.setHeader('Access-Control-Allow-Origin',caller);
  if(req.method==='OPTIONS'){preflights++;res.setHeader('Access-Control-Allow-Headers',req.headers['access-control-request-headers']||'content-type,authorization');res.setHeader('Access-Control-Allow-Methods','POST');return res.writeHead(204).end()}
  serve(req,res).catch(e=>reportFixtureError(e,res));
});
async function browserSpeechDoubles(page){
  await page.addInitScript(()=>{
    window.fixtureBrowserSpeech={listens:0,speaks:[],played:0,mics:0};
    // Observe local browser calls; only the native speech engines are substituted.
    const gum=navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices);
    if(gum)navigator.mediaDevices.getUserMedia=(options)=>{window.fixtureBrowserSpeech.mics++;return gum(options)};
    const play=HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play=function(...args){
      if(this.src.startsWith('blob:'))this.addEventListener('playing',()=>window.fixtureBrowserSpeech.played++,{once:true});
      return play.apply(this,args);
    };
    class Rec{start(){window.fixtureBrowserSpeech.listens++;this.timer=setTimeout(()=>{const r=[{transcript:'Default browser words.'}];r.isFinal=true;this.onresult?.({results:[r]});this.onend?.()},40)}stop(){clearTimeout(this.timer);this.onend?.()}abort(){this.stop()}}
    class Utter{constructor(text){this.text=text}}
    let speaking=false;const synth={get speaking(){return speaking},getVoices:()=>[],cancel(){speaking=false},speak(u){window.fixtureBrowserSpeech.speaks.push(u.text);speaking=true;setTimeout(()=>{speaking=false;u.onend?.()},20)}};
    for(const [k,v] of Object.entries({SpeechRecognition:Rec,SpeechSynthesisUtterance:Utter,speechSynthesis:synth}))Object.defineProperty(window,k,{configurable:true,value:v});
  });
}
(async()=>{
  assert.ok(fs.existsSync(path.join(dist,'index.html')),'Build the release with Trunk first');
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin=caller='http://127.0.0.1:'+server.address().port;
  await new Promise(r=>provider.listen(0,'127.0.0.1',r));const api='http://127.0.0.1:'+provider.address().port;
  let browser,page;const diagnostics=[];
  try{
    browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||undefined,args:['--no-sandbox','--disable-dev-shm-usage','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--use-file-for-fake-audio-capture='+audioIn,'--autoplay-policy=no-user-gesture-required',...(process.env.CHROMIUM_SINGLE_PROCESS?['--single-process','--disable-gpu']:[])]});
    const context=await browser.newContext({locale:'zh-TW',viewport:{width:1360,height:1000}});page=await context.newPage();
    await browserSpeechDoubles(page);page.setDefaultTimeout(20000);
    page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.accept());
    page.on('console',msg=>{if(['warning','error'].includes(msg.type())&&diagnostics.length<75)diagnostics.push(msg.text().slice(0,1200))});
    const ready=()=>page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
    const shot=name=>page.screenshot({path:path.join(output,name+'.png')});
    const prompt=page.locator('#prompt:visible'),micro=page.locator('.composer .voice-button:visible').first(),speaker=page.locator('.composer .voice-button:visible').nth(1);
    const open=async(target=page)=>{
      const panel=target.locator('#voice-settings');
      if(!await target.locator('#settings[open]').count())await target.click('#settings-toggle');
      await target.locator('#settings[open]').waitFor();
      if(!await panel.isVisible())await target.getByRole('tab',{name:'模型',exact:true}).click();
      await panel.waitFor();
    };
    const close=async()=>{await page.click('#settings-close');await page.locator('#settings[open]').waitFor({state:'hidden'});};
    // The production logger batches OPFS writes. Reading under the same Web
    // Lock prevents observing a half-rotated slot; wait for exact terminal
    // rows at the real playback/recording boundary before reloading the host.
    // Never inject a diagnostic event, flush the logger, or ignore an orphan.
    const traceSnapshot=()=>page.evaluate(()=>navigator.locks.request('wasm-agent/debug-log',{signal:AbortSignal.timeout(5000)},async()=>{
      let dir=await navigator.storage.getDirectory();
      try{
        for(const part of ['wasm-agent','workspace','.wasm-agent-debug'])dir=await dir.getDirectoryHandle(part);
      }catch(e){if(e.name==='NotFoundError')return [];throw e;}
      const records=[];
      for await(const handle of dir.values())records.push(...(await(await handle.getFile()).text()).trim().split('\n').filter(Boolean).map(JSON.parse));
      return records;
    }));
    const voiceTraceState=traces=>{
      const rows=traces.filter(r=>['tts','stt'].includes(r.component));
      const starts=rows.filter(r=>r.status==='started'),terminals=rows.filter(r=>['completed','failed','cancelled'].includes(r.status));
      const match=(a,b)=>a.component===b.component&&a.correlation===b.correlation&&a.span===b.span;
      const unmatched=starts.filter(r=>terminals.filter(t=>match(r,t)).length!==1).length;
      const orphaned=terminals.filter(r=>starts.filter(t=>match(r,t)).length!==1).length;
      return {starts,summary:{
        stt:starts.filter(r=>r.component==='stt').length,tts:starts.filter(r=>r.component==='tts').length,
        completed:terminals.filter(r=>r.status==='completed').length,failed:terminals.filter(r=>r.status==='failed').length,
        failedStt:terminals.filter(r=>r.component==='stt'&&r.status==='failed').length,
        cancelled:terminals.filter(r=>r.status==='cancelled').length,terminals:terminals.length,
        distinct:new Set(starts.map(r=>r.correlation)).size,spans:new Set(starts.map(r=>r.span)).size,
        unmatched,orphaned,invalid:rows.length-starts.length-terminals.length,
        missingIds:rows.filter(r=>!r.correlation||!r.span).length,
      }};
    };
    const waitVoiceTrace=async(stage,{stt,tts,failed=0},previous=[])=>{
      const deadline=Date.now()+15000,total=stt+tts;
      const expected={stt,tts,completed:total-failed,failed,failedStt:failed,cancelled:0,terminals:total,
        distinct:total,spans:total,unmatched:0,orphaned:0,invalid:0,missingIds:0};
      let traces=[],state,retained;
      do{
        traces=await traceSnapshot();state=voiceTraceState(traces);
        retained=previous.every(old=>state.starts.some(row=>row.correlation===old.correlation&&row.span===old.span&&row.component===old.component));
        if(retained&&Object.keys(expected).every(k=>state.summary[k]===expected[k]))return {traces,starts:state.starts};
        await page.waitForTimeout(100);
      }while(Date.now()<deadline);
      // Fixed count/status summary only; never print log payloads or keys.
      console.error('Voice trace checkpoint '+stage,JSON.stringify({expected,actual:state.summary,retained}));
      assert.deepEqual(state.summary,expected,'Exact diagnostic operation counts and terminal pairs: '+stage);
      assert(retained,'Completed voice correlations survive reload: '+stage);
      throw Error('Unreachable voice trace failure');
    };
    const readyType=async text=>{await prompt.fill(text);await page.locator('#send:enabled').waitFor()};
    const expectValue=(selector,string)=>page.waitForFunction(([s,t])=>document.querySelector(s)?.value===t,[selector,string]);
    const lane=async(kind)=>{
      const f='#voice-'+kind+'-';
      await page.selectOption(f+'kind','remote');
      check(kind.toUpperCase()+' defaults to direct; unavailable companions cannot be selected',
        await page.inputValue(f+'transport')==='direct'&&
        await page.locator(f+'transport option[value=extension]').isDisabled()&&
        await page.locator(f+'transport option[value=userscript]').isDisabled());
      await page.fill(f+'endpoint',api+'/v1/audio/'+(kind==='stt'?'transcriptions':'speech'));
      await page.fill(f+'model','mock-'+kind);if(kind==='tts')await page.fill(f+'voice','fixture-voice');
      await page.fill(f+'secret','loopback-'+kind+'-test');await page.click(f+'save');
      // Never print a credential; wait for the transient input to clear on save.
      await expectValue(f+'secret','');
    };
    await page.goto(origin);await ready();console.log('Full WASM client ready');
    if(await page.locator('#language-auth').isVisible())await page.selectOption('#language-auth','zh-Hant');
    await page.click('#create-vault');await page.click('#private-inference');await page.fill('#provider-url',origin+'/v1');await page.fill('#provider-model','fixture');await page.fill('#provider-max','2048');await page.fill('#provider-context-limit','24576');await page.check('#vault-key-only');await page.click('#provider-form button[type=submit]');
    const key=await page.textContent('#new-recovery');await page.click('#close-recovery');
    await prompt.waitFor();await page.locator('#mode:enabled').waitFor();
    await page.click('#settings-toggle');await page.getByRole('tab',{name:'應用程式',exact:true}).click();
    await page.locator('label[for=debug-enabled]').click();
    await page.waitForFunction(()=>document.querySelector('#debug-enabled').checked===true);
    await page.click('#debug-level');await page.getByRole('option',{name:/Trace/}).click();
    await page.waitForFunction(()=>document.querySelector('#debug-level').value.includes('Trace'));
    await close();
    await open();check('First-run default is Browser API for both lanes',
      await page.inputValue('#voice-stt-kind')==='browser'&&await page.inputValue('#voice-tts-kind')==='browser');
    const localLabels=await page.locator('#voice-settings').innerText();
    check('Traditional Chinese production panel has localized speech labels, not i18n keys',/瀏覽器/.test(localLabels)&&/語音/.test(localLabels)&&!/ui\.voice\./.test(localLabels));
    await page.locator('#voice-settings').evaluate(n=>n.scrollIntoView({block:'center'}));await shot('01-voice-settings-browser-default');await close();
    await micro.click();await expectValue('#prompt','Default browser words.');
    check('Browser recognition result reaches the real chat composer without an upload',uploads.length===0);
    await page.click('#send');await page.locator('#history article[data-user=false]').filter({hasText:textReply}).last().waitFor();await speaker.click();
    await page.waitForFunction(t=>fixtureBrowserSpeech.speaks.join('').includes(t),textReply);check('Default speech reads the assistant reply; remote endpoints not contacted',speeches.length===0);
    await waitVoiceTrace('browser input and completed playback',{stt:1,tts:1});
    await open();await lane('tts');await close();await open();
    check('Changing TTS leaves STT set to Browser API',await page.inputValue('#voice-tts-kind')==='remote'&&await page.inputValue('#voice-stt-kind')==='browser');
    await close();await speaker.click();await page.waitForFunction(()=>fixtureBrowserSpeech.played>0);
    check('TTS actually POSTed selected model, voice and assistant text, then played returned audio',
      speeches.length===1&&speeches[0].model==='mock-tts'&&speeches[0].voice==='fixture-voice'&&speeches[0].input.includes(textReply)&&speeches[0].auth==='Bearer loopback-tts-test');
    const preReload=await waitVoiceTrace('all operations before reload',{stt:1,tts:2});
    await open();await lane('stt');await close();await page.reload();await ready();await page.fill('#key',key);await page.click('#recovery');await prompt.waitFor();
    await waitVoiceTrace('after reload',{stt:1,tts:2},preReload.starts);
    await open();
    check('Both saved endpoints, models and voice survive full release reload and vault unlock',
      await page.inputValue('#voice-stt-kind')==='remote'&&await page.inputValue('#voice-tts-kind')==='remote'&&
      await page.inputValue('#voice-stt-model')==='mock-stt'&&await page.inputValue('#voice-tts-model')==='mock-tts'&&await page.inputValue('#voice-tts-voice')==='fixture-voice'&&
      await page.inputValue('#voice-stt-endpoint')===api+'/v1/audio/transcriptions'&&await page.inputValue('#voice-tts-endpoint')===api+'/v1/audio/speech');
    check('Stored credentials are not echoed in fields or plaintext browser storage',
      await page.inputValue('#voice-stt-secret')===''&&await page.inputValue('#voice-tts-secret')===''&&
      await page.evaluate(()=>Object.values(localStorage).every(v=>!/loopback-(?:stt|tts)-test/.test(v))));
    await page.locator('#voice-settings').evaluate(n=>n.scrollIntoView({block:'start'}));await shot('02-voice-settings-remote');
    // A second, genuinely unlocked browser tab owns a stale edit; saving in
    // the first tab must invalidate the second tab's draft, not overwrite it.
    const other=await page.context().newPage();
    try{
      other.on('dialog',dialog=>dialog.accept());await other.goto(origin);
      await other.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
      await other.fill('#key',key);await other.click('#recovery');await other.locator('#mode:enabled').waitFor();await open(other);
      await other.fill('#voice-stt-model','stale-draft');await page.click('#voice-stt-save');await page.locator('#voice-settings fieldset').first().locator('[role=status]').filter({hasText:/儲存|保存|saved/i}).waitFor();
      await other.click('#voice-stt-save');
      await other.waitForFunction(()=>document.querySelector('#voice-stt-model').value==='mock-stt',null,{timeout:8000});
      check('A stale model edit in a second unlocked tab cannot overwrite the saved STT route');
    }finally{await other.close();await page.bringToFront()}
    await close();
    const capture=async(ms=1100)=>{const n=await page.evaluate(()=>fixtureBrowserSpeech.mics);await micro.click();await page.waitForFunction(k=>fixtureBrowserSpeech.mics>k,n);await page.waitForTimeout(ms);await micro.click()};
    await capture();await expectValue('#prompt','Remote microphone verified.');
    check('Chat STT uploaded recorded mono 16-kHz PCM WAV with saved model, language and credential',
      uploads.length===1&&uploads[0].model==='mock-stt'&&uploads[0].lang==='zh'&&uploads[0].auth==='Bearer loopback-stt-test');
    failStt=true;await prompt.fill('Preserve my draft.');const failed=page.waitForResponse(r=>r.url().endsWith('/audio/transcriptions')&&r.status()===503);
    await capture();await failed;await waitVoiceTrace('remote recording success and failure',{stt:3,tts:2,failed:1},preReload.starts);check('Service failure neither clobbers the draft nor falls back to browser recognition',
      await prompt.inputValue()==='Preserve my draft.'&&await page.evaluate(()=>fixtureBrowserSpeech.listens===0));failStt=false;
    await readyType('/skill mini-app 建立語音驗收應用');await page.click('#send');await page.locator('.app-designer').waitFor();
    const deadline=Date.now()+90000;
    while(Date.now()<deadline){const allow=page.locator('#permissions button[data-kind=allow_once]');if(await allow.isVisible())await allow.click();
      if(await page.locator('.design-launch:enabled').count()&&!await page.locator('.design-discussion textarea:visible').isDisabled())break;await page.waitForTimeout(100)}
    await page.locator('.design-launch:enabled').waitFor();
    const canvas=page.frameLocator('.design-canvas iframe').frameLocator('iframe[data-preview-guest]');await canvas.locator('#listen').waitFor();
    const canvasGuest=await(await canvas.owner().elementHandle()).contentFrame();
    check('Designer inline preview exposes no live voice capability',await canvasGuest.evaluate(()=>typeof window.wasmAgentVoice==='undefined'));
    await page.click('.design-test');const test=page.locator('dialog.app-window');
    const testVoice=page.frameLocator('dialog.app-window iframe').frameLocator('iframe[data-preview-guest]');
    // The inner srcdoc can expose its button before Chromium has painted the
    // modal. Wait for the guest's handlers and first paint, then click once.
    const testSpeak=testVoice.locator('#speak');
    await testSpeak.evaluate(async button=>{
      if(document.readyState!=='complete')await new Promise(r=>window.addEventListener('load',r,{once:true}));
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      if(typeof button.onclick!=='function'||typeof window.wasmAgentVoice?.speak!=='function')
        throw Error('Designer Test speech controls are not ready');
    });
    await testSpeak.click();
    await testVoice.locator('#result').filter({hasText:'WAIT'}).waitFor();
    await test.locator('.app-voice-start').waitFor();
    check('Designer Test previews require host consent and cannot retain a TTS session grant',!await test.locator('.app-voice-session').isVisible());
    await test.locator('.app-voice-deny').click();await testVoice.locator('#result').filter({hasText:'ERR:'}).waitFor();
    await test.locator('.app-sandbox').click();const trusted=page.frameLocator('dialog.app-window iframe');
    await trusted.locator('#listen').click();await test.locator('.app-voice-start').waitFor();await test.locator('.app-voice-deny').click();
    await trusted.locator('#result').filter({hasText:'ERR:'}).waitFor();
    check('Explicit Sandbox OFF does not silently grant host-mediated speech capture',await page.evaluate(()=>fixtureBrowserSpeech.mics===2));
    await test.locator('.app-close').click();
    await page.click('.design-launch');const run=page.locator('.app-run');
    const frame=page.frameLocator('.app-run iframe').frameLocator('iframe[data-preview-guest]');await frame.locator('#listen').waitFor();
    check('App starts under the normal opaque Sandbox; no added per-API toggle',
      await run.locator('.app-sandbox').isChecked()&&await run.locator('.app-security input').count()===1);
    const result=frame.locator('#result');let n=uploads.length;
    await frame.locator('#listen').click();await run.locator('.app-voice-review').waitFor();await run.locator('.app-voice-deny').click();await result.filter({hasText:'ERR:'}).waitFor();
    check('Denying the App prompt neither opened the microphone nor dispatched audio',
      uploads.length===n&&await page.evaluate(()=>fixtureBrowserSpeech.mics===2));
    await frame.locator('#listen').click();await run.locator('.app-voice-start').waitFor();
    await frame.locator('#abort').click();await result.filter({hasText:'ERR:'}).waitFor();await run.locator('.app-voice-review').waitFor({state:'hidden'});
    check('Guest cancellation before consent removed the request',uploads.length===n);
    await frame.locator('#listen').click();await run.locator('.app-voice-start').click();
    await page.waitForFunction(()=>fixtureBrowserSpeech.mics>=3);await page.waitForTimeout(1100);
    await run.locator('.app-voice-finish').click();await result.filter({hasText:'OK: Remote microphone verified.'}).waitFor();
    check('App shares selected STT but can request its own lesson language',
      uploads.length===n+1&&uploads.at(-1).lang==='en'&&uploads.at(-1).auth==='Bearer loopback-stt-test');
    await frame.locator('#speak').click();await run.locator('.app-voice-start').waitFor();
    check('Host confirms destination for App speech', (await run.locator('.app-voice-route').innerText()).includes('127.0.0.1'));
    await shot('03-app-host-voice-confirmation');await run.locator('.app-voice-session').click();await result.filter({hasText:'OK:'}).waitFor();
    check('App TTS used selected credentials, voice and exact lesson text; native player completed',
      speeches.length===2&&speeches.at(-1).input==='App voice check.'&&speeches.at(-1).voice==='fixture-voice'&&speeches.at(-1).auth==='Bearer loopback-tts-test');
    const nextSpeech=page.waitForResponse(r=>r.url()===api+'/v1/audio/speech');
    await frame.locator('#speak').click();await nextSpeech;await result.filter({hasText:'OK:'}).waitFor();
    check('Grant for this run allows repeated playback, without a second prompt',speeches.length===3&&!await run.locator('.app-voice-start').isVisible());
    await frame.locator('#listen').click();await run.locator('.app-voice-start').waitFor();await run.locator('.app-voice-deny').click();await result.filter({hasText:'ERR:'}).waitFor();
    check('A playback grant does not grant microphone capture',uploads.length===3);
    await run.locator('.app-voice-revoke').click();await frame.locator('#speak').click();await run.locator('.app-voice-start').waitFor();await run.locator('.app-voice-deny').click();await result.filter({hasText:'ERR:'}).waitFor();
    check('Revocation requires consent again without additional TTS traffic',speeches.length===3);
    const guest=await(await frame.owner().elementHandle()).contentFrame();
    check('Speech capability does not give isolated guests direct microphone/storage or credentials',await guest.evaluate(async()=>{
      let mic=false;try{const stream=await navigator.mediaDevices.getUserMedia({audio:true});mic=true;stream.getTracks().forEach(t=>t.stop())}catch{}
      let storage=false;try{void parent.localStorage;storage=true}catch{}
      return !mic&&!storage&&!document.body.textContent.includes('loopback-stt-test')
    }));
    const installAndSelect=async(kind,id,source)=>{
      await page.evaluate(async(source)=>{const installed=JSON.parse(await wasmAgentUiTools(JSON.stringify({action:'call',name:'wasm_ui_plugin__install',revision:'builtin:plugin-management:1',arguments:{source:location.origin+source}}),new AbortController().signal));if(!installed.installed)throw Error('Fixture install failed')},source);
      await open();const pref='#voice-'+kind+'-';await page.selectOption(pref+'kind','plugin');
      const options=await page.locator(pref+'plugin option').evaluateAll(nodes=>nodes.map(o=>({value:o.value,text:o.textContent})));
      const plugin=options.find(o=>o.text.includes(id));assert(plugin,'Installed '+id+' is selectable');
      await page.selectOption(pref+'plugin',plugin.value);await page.click(pref+'save');await close();
    };
    await installAndSelect('tts','Voice TTS fixture','/tone/manifest.json');
    await frame.locator('#speak').click();await run.locator('.app-voice-start').waitFor();await run.locator('.app-voice-start').click();
    await result.filter({hasText:'OK:'}).waitFor();
    check('Installed TTS plugin received exact text and language, played its local audio without calling HTTP TTS',speeches.length===3);
    if(tinyAssets){
      await installAndSelect('stt','TinyASR','/tiny/manifest.json');
      const before=uploads.length,mics=await page.evaluate(()=>fixtureBrowserSpeech.mics);
      await frame.locator('#listen').click();await run.locator('.app-voice-start').waitFor();
      check('Real installed TinyASR route is disclosed to the guest user',(await run.locator('.app-voice-route').innerText()).toLowerCase().includes('tinyasr'));
      await run.locator('.app-voice-start').click();await page.waitForFunction(k=>fixtureBrowserSpeech.mics>k,mics);
      await page.waitForTimeout(7900);await run.locator('.app-voice-finish').click();
      await result.filter({hasText:/OK:.*open the window/i}).waitFor({timeout:105000});
      check('Installed pinned WASM model recognized words from real microphone capture without an STT upload',uploads.length===before);
      await shot('04-tinyasr-real-transcript');
      await run.locator('.run-chat').click();await prompt.waitFor();
      await open();await page.fill('#voice-stt-language','en-US');await page.click('#voice-stt-save');
      await close();await open();check('Independent English STT locale persists with Traditional Chinese interface',await page.inputValue('#voice-stt-language')==='en-US'&&/語音/.test(await page.locator('#voice-settings h3').innerText()));
      await close();await prompt.fill('');await capture(7900);
      await page.waitForFunction(()=>/open the window/i.test(document.querySelector('#prompt')?.value||''),null,{timeout:105000});
      check('Chat microphone used en-US TinyASR while UI stayed zh-Hant; no remote STT request',uploads.length===before);
      await shot('05-zh-hant-chat-english-tinyasr');
    }
    const {traces,starts:voiceStarts}=await waitVoiceTrace('all chat and App operations',{
      stt:tinyAssets?6:4,tts:5,failed:1,
    },preReload.starts);
    check('Chat and App speech use independent host diagnostic correlations with terminal outcomes');
    check('Installed TTS plugin span inherits the App voice correlation without leaking key or lesson text',
      traces.some(r=>r.component==='plugin'&&r.status==='completed'&&voiceStarts.some(t=>t.component==='tts'&&t.correlation===r.correlation))&&
      !/loopback-(?:stt|tts)-test|App voice check|Remote microphone verified|Default browser words/.test(JSON.stringify(traces)));
    check('Real browser issued cross-origin CORS preflight for the fixture provider',preflights>0);
    assert.deepEqual(errors,[]);console.log('ALL PASS',checks.length);
    fs.writeFileSync(path.join(output,'summary.json'),JSON.stringify({checks,modelCalls:modelCalls.length,uploads:uploads.map(({auth,...x})=>x),speeches:speeches.map(({auth,...x})=>x),scope:'actual release UI, vault, isolated App and microphone recording; local speech engine doubles/HTTP mocks, no live speech services or physical microphone'},null,2));
  }catch(err){
    console.error(err.stack);console.error('Browser/fixture errors:',errors);console.error(diagnostics.slice(-8));
    fs.writeFileSync(path.join(output,'failure.json'),JSON.stringify({checks,error:err.stack,errors,diagnostics,modelCalls,uploadCount:uploads.length,speechCount:speeches.length},null,2));
    if(page)await page.screenshot({path:path.join(output,'failure.png')}).catch(()=>{});process.exitCode=1;
  }finally{await browser?.close();await Promise.all([server,provider].map(s=>new Promise(r=>s.close(r))))}
})().catch(e=>{console.error(e.stack);process.exitCode=1;server.close();provider.close()});
