// Actual Chromium + compiled AcpClient + Vault + multipart/TTS broker + port protocol.
// The installed companion is simulated at its MessagePort; the responder uses the
// production extension openRequest implementation and a real loopback HTTP server.
// No API key, paid provider, external speech or installed store build is required.
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
const dist=path.resolve(process.env.DIST||'app/dist-release'),ext=path.resolve('extension');
const calls=[];let dest;
const server=http.createServer(async(req,res)=>{
  const p=new URL(req.url,'http://localhost').pathname;
  res.setHeader('Cross-Origin-Opener-Policy','same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
  if(p==='/fixture'){res.setHeader('Content-Type','text/html');return res.end('<!DOCTYPE html><script src="/_test/chatgpt-plan.js"></script>');}
  if(p==='/_test/chatgpt-plan.js'||p==='/_test/proxy-client.js'){
    // Trunk copies these to dist root; an unbundled app keeps them in js/.
    const name=path.basename(p),flat=path.join(dist,name),file=fs.existsSync(flat)?flat:path.join(dist,'js',name);
    if(!fs.existsSync(file)){res.writeHead(404).end();return;}
    res.setHeader('Content-Type','text/javascript');fs.createReadStream(file).pipe(res);return;
  }
  if(p==='/voice/stt'||p==='/voice/tts'){
    const bytes=[];for await(const b of req)bytes.push(b);const body=Buffer.concat(bytes);
    calls.push({p,type:req.headers['content-type'],body});
    if(p.endsWith('stt')){res.setHeader('Content-Type','application/json');res.end('{"text":"fixture transcript"}');}
    else{res.setHeader('Content-Type','audio/mpeg');res.end(Buffer.from([0,255,17]));}return;
  }
  const root=p.startsWith('/_ext/')?ext:dist;
  const file=path.resolve(root,p.replace(/^\/(?:_ext\/)?/,''));
  if(!file.startsWith(root+'/')||!fs.statSync(file,{throwIfNoEntry:false})?.isFile()){res.writeHead(404).end();return;}
  res.setHeader('Content-Type',file.endsWith('.wasm')?'application/wasm':file.endsWith('.js')?'text/javascript':'application/octet-stream');
  fs.createReadStream(file).pipe(res);
});
(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));dest='http://127.0.0.1:'+server.address().port;
  let browser;
  try{
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
      args:['--no-sandbox','--disable-dev-shm-usage',...(process.env.CHROMIUM_SINGLE_PROCESS?['--disable-gpu','--single-process']:[])]});
    const page=await browser.newPage();await page.goto(dest+'/fixture');
    const summary=await page.evaluate(async()=>{
      await import('/_test/proxy-client.js'); // exercise the real foreground gate wrapper
      const {openRequest}=await import('/_ext/transport.js');
      const {default:init,AcpClient}=await import('/runtime/browser_client.js');await init();
      const setup=JSON.parse(await AcpClient.setupVault(JSON.stringify({
        kind:'openai',model:'unused',base_url:location.origin+'/v1',requires_auth:false
      }),'','Fixture',true));
      const c=await AcpClient.unlockRecoveryLocal(setup.recovery),calls=[],grants=[];
      let kind='extension',status='native',hook;
      window.wasmAgentAuthorizeNetwork=async(url,method)=>{grants.push([url,method]);};
      window.wasmAgentProbeCompanion=async(k,fresh)=>{
        if(!fresh||k!==kind)throw Error('Wrong companion probed');
        return window.wasmAgentCompanions={...window.wasmAgentCompanions,[k+'GuestHttp']:true,[k+'Status']:status};
      };
      window.addEventListener('message',async e=>{
        if(!e.data?.type?.match(/^wasm-agent-(?:userscript|plan)-connect-v1$/))return;
        const port=e.ports[0],ctl=new AbortController();
        let reader;
        port.onmessage=async({data})=>{try {
          if(data.type==='http'){
            calls.push({kind:e.data.extensionId,method:data.payload.method,route:data.payload.route});
            const res=await openRequest(data.payload,ctl.signal);
            reader=res.body.getReader();port.postMessage({type:'ready',status:res.status,url:res.url,headers:[...res.headers]});
          }else if(data.type==='pull'){const ch=await reader.read();port.postMessage({type:'chunk',done:ch.done,bytes:[...(ch.value||[])]});}
          else if(data.type==='cancel'){ctl.abort();port.close();}
        }catch{port.postMessage({error:'auth.proxy.network_error'});}};
        if(hook){const run=hook;hook=null;run();}
        port.postMessage({type:'connected'});
      });
      const cfg=lane=>JSON.parse(c.voiceSettings(lane));
      const save=(lane,patch)=>{const cur=cfg(lane);c.saveVoiceSettings(lane,JSON.stringify({...cur,...patch}),undefined,cur.key);return cfg(lane);};
      try{
        const stt=save('stt',{kind:'remote',transport:'extension',endpoint:location.origin+'/voice/stt',model:'stt-case',language:'en-US'});
        if(cfg('stt').language!=='en-US')throw Error('STT language not persisted');
        const bytes=new Uint8Array([82,73,70,70,0,255]);
        const input=new Blob([bytes],{type:'audio/wav'});
        const signal=new AbortController().signal;
        const r=await c.voiceRequest('stt',stt.key,input,'en-US',signal);
        const text=(await r.json()).text;
        kind='userscript';const tts=save('tts',{kind:'remote',transport:kind,endpoint:location.origin+'/voice/tts',model:'tts-case',voice:'voice-case',language:'zh-Hant-TW'});
        if(cfg('stt').language!=='en-US' || cfg('tts').language!=='zh-Hant-TW')throw Error('Independent lane languages not persisted');
        const out=await c.voiceRequest('tts',tts.key,'Say hello','en-US',signal);const audio=[...new Uint8Array(await out.arrayBuffer())];
        status='unverified';let unverified=false,changed=false;
        try{await c.voiceRequest('tts',tts.key,'must not send','en',signal);}catch{unverified=true;}
        status='native';hook=()=>{save('tts',{kind:'browser'});};
        try{await c.voiceRequest('tts',tts.key,'must not send','en',signal);}catch{changed=true;}
        return {text,audio,unverified,changed,calls,grants};
      }finally{await c.close();c.free();}
    });
    assert.equal(summary.text,'fixture transcript');assert.deepEqual(summary.audio,[0,255,17]);
    assert.equal(summary.unverified,true);assert.equal(summary.changed,true);
    assert.deepEqual(summary.calls.map(c=>[c.kind,c.method,c.route]),[['auto','POST','guest-http'],['userscript','POST','guest-http']]);
    assert.equal(calls.length,2);assert.match(calls[0].type,/multipart\/form-data; boundary=/);
    const form=await new Response(calls[0].body,{headers:{'content-type':calls[0].type}}).formData();
    assert.equal(form.get('file').type,'audio/wav');assert.deepEqual([...new Uint8Array(await form.get('file').arrayBuffer())],[82,73,70,70,0,255]);
    assert.equal(form.get('model'),'stt-case');assert.equal(form.get('language'),'en');assert.deepEqual(JSON.parse(calls[1].body),{model:'tts-case',voice:'voice-case',input:'Say hello',response_format:'mp3'});
    console.log('PASS real Chromium/WASM: extension multipart and userscript-selected JSON POST via simulated native port; actual extension transport + loopback, stale identity and changed settings send zero requests.');
  }finally{await browser?.close();await new Promise(r=>server.close(r));}
})().catch(e=>{console.error(e);process.exitCode=1;});
