// Positive, loopback-only integration: repeated strict mounts, opaque guest,
// package Blob resource, port transfer, parent CSP and the no-request outcome.
const assert=require('node:assert/strict'),http=require('node:http');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
(async()=>{
  const {pluginFrameGuard}=await import('../../app/src-web/plugin-frame-guard.mjs');
  const routes=[];
  const server=http.createServer((req,res)=>{
    routes.push(req.url);
    res.writeHead(200,{'Content-Type':'text/html','Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'});
    res.end('<!doctype html><title>Guard host</title>');
  });
  let browser;
  try{
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const origin='http://127.0.0.1:'+server.address().port;
    const shell='<!doctype html><a href="'+origin+'/unavailable">Unavailable</a><a href="about:blank">Leave package</a><script>addEventListener("message",e=>{'+
      'if(e.source!==parent)return;if(e.data?.type==="wasm-agent-component-connect-v1"){e.ports[0].postMessage("connected");return;}'+
      'if(e.data?.type!=="wasm-agent-workspace-mount")return;'+
      'const img=new Image;img.onload=()=>{let isolated=false;try{void parent.document.body;}catch{isolated=true;}'+
      'e.ports[0].postMessage([self.origin,isolated,img.naturalWidth]);parent.postMessage({type:"wasm-agent-component-ready-v1"},"*");'+
      'const clip=new MessageChannel();clip.port1.onmessage=msg=>{e.ports[0].postMessage(msg.data);clip.port1.close();};'+
      'parent.postMessage({type:"wasm-agent-clipboard",action:"write",text:"fixture"},"*",[clip.port2]);URL.revokeObjectURL(img.src);};'+
      'img.src=URL.createObjectURL(new Blob([\'<svg xmlns="http://www.w3.org/2000/svg" width="3" height="2"/>\'],{type:"image/svg+xml"}));document.body.append(img);});</script>';
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox','--disable-dev-shm-usage',...(process.env.CHROMIUM_SINGLE_PROCESS?['--no-zygote','--single-process']:[])]});
    const page=await browser.newPage();
    await page.goto(origin);
    for(let i=0;i<2;i++){
      const result=await page.evaluate(async html=>{
        const old=document.querySelector('iframe');if(old){URL.revokeObjectURL(old.src);old.remove();}
        const frame=document.createElement('iframe'),loaded=new Promise(r=>frame.onload=r);
        frame.src=URL.createObjectURL(new Blob([html],{type:'text/html'}));
        document.body.append(frame);await loaded;
        const rules=frame.contentDocument.querySelector('meta[http-equiv="Content-Security-Policy"]').content;
        const connected=new MessageChannel(),ack=new Promise(r=>connected.port1.onmessage=e=>r(e.data));
        const clip=new Promise(r=>{function f(e){
          if(e.source!==frame.contentWindow || e.origin!==location.origin || e.data?.type!=='wasm-agent-clipboard')return;
          removeEventListener('message',f);e.ports[0].postMessage('clipboard-relayed');e.ports[0].close();r(e.data.text==='fixture');
        }addEventListener('message',f);});
        const ready=new Promise(r=>{function f(e){
          if(e.source===frame.contentWindow && e.origin===location.origin && e.data.type==='wasm-agent-component-ready-v1'){removeEventListener('message',f);frame.contentWindow.postMessage({type:'wasm-agent-component-connect-v1'},location.origin,[connected.port2]);r(true);}
        }addEventListener('message',f);});
        const channel=new MessageChannel(), received=[];
        const response=new Promise(r=>channel.port1.onmessage=e=>{received.push(e.data);if(received.length===2)r(received);});
        frame.contentWindow.postMessage({type:'wasm-agent-workspace-mount'},location.origin,[channel.port2]);
        const result=await Promise.race([Promise.all([response,ready,ack,clip]),new Promise((_,reject)=>setTimeout(()=>reject(Error('Missing scoped mount/ready')),5000))]);
        channel.port1.close();connected.port1.close();return [rules,...result];
      },pluginFrameGuard(shell,true,'Sample'));
      assert.deepEqual(result,["frame-src 'none'",[['null',true,3],'clipboard-relayed'],true,'connected',true]);
      const guest=page.frameLocator('iframe').frameLocator('iframe[data-plugin-guest]');
      if(!i){
        const violation=page.waitForEvent('console',{predicate:msg=>/frame-src/.test(msg.text()),timeout:5000});
        await guest.getByRole('link',{name:'Unavailable'}).click();
        await violation;
        assert(!routes.includes('/unavailable'));
      }else{
        await page.evaluate(()=>{
          const wrapper=document.querySelector('iframe');
          window.guardNavigated=false;
          addEventListener('message',event=>{
            if(event.source===wrapper.contentWindow && event.origin===location.origin &&
              event.data?.type==='wasm-agent-plugin-guard-navigated')window.guardNavigated=true;
          });
        });
        await guest.getByRole('link',{name:'Leave package'}).click();
        await page.waitForFunction(()=>window.guardNavigated===true,null,{timeout:5000});
        assert.equal(await page.frameLocator('iframe').locator('iframe[data-plugin-guest]').count(),0);
      }
    }
    console.log('PASS 2 strict mounts; opaque guest, package Blob resource, scoped mount/connect/clipboard port relays, blocked HTTP link with zero requests, and teardown after about:blank load');
  } finally {await browser?.close();server.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
