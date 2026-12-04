const {chromium}=require('playwright');
const http=require('node:http');
const fs=require('node:fs');
const assert=require('node:assert/strict');

(async()=>{
  const server=http.createServer((req,res)=>{
    res.setHeader('Content-Type','text/html');
    res.end(req.url==='/plugin-frame.html'?fs.readFileSync('app/generated/plugin-frame.html'):'<iframe sandbox="allow-scripts" src="/plugin-frame.html"></iframe>');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
  try {
    const page=await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const result=await page.evaluate(async()=>{
      const frame=document.querySelector('iframe');
      const channel=new MessageChannel();
      const ready=new Promise((resolve,reject)=>{channel.port1.onmessage=e=>e.data.ok?resolve():reject(Error(e.data.error));});
      const script=`<script type="module">
        const out=[];
        for(const options of [{method:'HEAD'},{headers:{Range:'bytes=2-5'}},{headers:{Range:'bytes=-3'}},{headers:{Range:'bytes=20-30'}}]) {
          const r=await fetch('./disk.img',options);
          out.push({status:r.status,length:r.headers.get('content-length'),range:r.headers.get('content-range'),body:await r.text()});
        }
        parent.postMessage(out,'*');
      <\/script>`;
      const results=new Promise(resolve=>addEventListener('message',e=>resolve(e.data),{once:true}));
      frame.contentWindow.postMessage({type:'wasm-agent-workspace-mount',entry:'index.html',files:[
        {path:'index.html',file:new Blob([script],{type:'text/html'})},
        {path:'disk.img',file:new Blob(['0123456789'])},
      ]},'*',[channel.port2]);
      await ready;
      return results;
    });
    assert.deepEqual(result,[
      {status:200,length:'10',range:null,body:''},
      {status:206,length:'4',range:'bytes 2-5/10',body:'2345'},
      {status:206,length:'3',range:'bytes 7-9/10',body:'789'},
      {status:416,length:null,range:'bytes */10',body:''},
    ]);
    console.log('PASS isolated plugin package HEAD and byte ranges');
    const storage=await page.evaluate(async()=>{
      const frame=document.createElement('iframe');
      frame.sandbox='allow-scripts allow-same-origin';
      frame.src='/plugin-frame.html';
      document.body.append(frame);
      await new Promise(resolve=>frame.onload=resolve);
      const channel=new MessageChannel();
      const ready=new Promise((resolve,reject)=>{channel.port1.onmessage=e=>e.data.ok?resolve():reject(Error(e.data.error));});
      const output=new Promise(resolve=>addEventListener('message',e=>resolve(e.data),{once:true}));
      const script=`<script type="module">
        const open=indexedDB.open('wasm-agent-plugin-smoke',1);
        open.onupgradeneeded=()=>open.result.createObjectStore('items');
        open.onsuccess=()=>{const tx=open.result.transaction('items','readwrite');tx.objectStore('items').put('ok','key');tx.oncomplete=()=>{open.result.close();parent.postMessage('saved','*')}};
        open.onerror=()=>parent.postMessage('error: '+open.error,'*');
      <\/script>`;
      frame.contentWindow.postMessage({type:'wasm-agent-workspace-mount',entry:'index.html',files:[{path:'index.html',file:new Blob([script])}]},'*',[channel.port2]);
      await ready;
      return output;
    });
    assert.equal(storage,'saved');
    await page.reload();
    const restored=await page.evaluate(()=>new Promise((resolve,reject)=>{
      const request=indexedDB.open('wasm-agent-plugin-smoke',1);
      request.onerror=()=>reject(request.error);
      request.onsuccess=()=>{const db=request.result;const tx=db.transaction('items');const get=tx.objectStore('items').get('key');get.onsuccess=()=>{resolve(get.result);db.close();};get.onerror=()=>reject(get.error);};
    }));
    assert.equal(restored,'ok');
    console.log('PASS trusted same-origin plugin IndexedDB persists after reload');
  } finally {await browser.close();server.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
