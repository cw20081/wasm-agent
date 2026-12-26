// Drive the built WASM application from WebKitGTK without a Playwright binary.
const {spawn}=require('node:child_process');

async function drive(key){
  const wait=async (label,test)=>{
    for(let i=0;i<200;i++){
      const result=test();
      if(result)return result;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    throw Error('Timeout during '+label);
  };
  try {
    await wait('boot',()=>document.documentElement.dataset.clientReady==='true');
    document.querySelector('#key').value=key;
    if(sessionStorage.entered)throw Error('reloaded during key entry');
    sessionStorage.entered='1';
    await wait('service worker',()=>navigator.serviceWorker.controller);
    if(document.querySelector('#key').value!==key)throw Error('lost recovery key');
    document.querySelector('#recovery').click();
    const session=await wait('list',()=>Array.from(document.querySelectorAll('#remote-session-items button')).find(b=>b.textContent==='Session 0'));
    session.click();
    await wait('load',()=>session.getAttribute('aria-current')==='true'&&!document.querySelector('#send').disabled);
    const prompt=document.querySelector('#prompt');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(prompt,'Hello 世界');
    prompt.dispatchEvent(new Event('input',{bubbles:true}));
    document.querySelector('#send').click();
    await wait('response',()=>document.querySelector('#history').textContent.includes('DELEGATED_0'));
    await fetch('/result',{method:'POST',body:'PASS'});
  }catch(error){await fetch('/result',{method:'POST',body:String(error)});}
}

module.exports=async function runWebKit(server,url,fixture,manager,bundle){
  const bootstrap='localStorage.setItem("wasm-agent/vault/v1",'+JSON.stringify(fixture.vault)+');\n('+manager+')(true);\n'+bundle+'\n;('+drive+')('+JSON.stringify(fixture.recovery)+');';
  const browser=spawn(process.env.WEBKIT_BROWSER,['-p',url],{stdio:'inherit'});
  let timer;
  try {
    await new Promise((resolve,reject)=>{
      timer=setTimeout(()=>reject(Error('WebKit timeout')),80000);
      browser.once('error',reject);
      browser.once('exit',()=>reject(Error('WebKit exited')));
      server.prependListener('request',(req,res)=>{
        if(req.url==='/test.js')res.writeHead(200,{'Content-Type':'text/javascript;charset=utf-8'}).end(bootstrap);
        if(req.url==='/result'){
          let result='';
          req.on('data',chunk=>result+=chunk);
          req.on('end',()=>{
            res.end();
            if(result==='PASS')resolve();
            else reject(Error(result));
          });
          res.writeHead(200);
        }
      });
    });
  } finally {clearTimeout(timer);browser.kill();}
};
