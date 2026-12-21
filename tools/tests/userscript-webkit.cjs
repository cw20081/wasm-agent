// WEBKIT_BROWSER=/path/to/MiniBrowser xvfb-run -a node tools/tests/userscript-webkit.cjs
// WebKitGTK with a Userscripts API shim. No Safari extension installation required.
const http = require('node:http');
const fs = require('node:fs');
const {spawn} = require('node:child_process');
const bundle = fs.readFileSync('userscript/wasm-agent.user.js');

function installManager() {
  window.GM = {
    info:{scriptHandler:'Userscripts'},
    getValue:async key=>key==='wasm-agent:allowedOrigins' ? [location.origin] : undefined,
    xmlHttpRequest(options) {
      const xhr=new XMLHttpRequest();
      xhr.open(options.method,options.url);
      for(const [name,value] of Object.entries(options.headers)) xhr.setRequestHeader(name,value);
      const snapshot=()=>({status:xhr.status,responseURL:xhr.responseURL,responseText:xhr.responseText,
        responseHeaders:xhr.getAllResponseHeaders()});
      xhr.onprogress=()=>{
        options.onprogress({loaded:1});
        if(options.url.endsWith('/rpc'))options.onprogress(snapshot());
      };
      xhr.onload=()=>{
        const response=snapshot();
        if(options.url.endsWith('/missing'))delete response.responseURL;
        options.onload(response);
      };
      xhr.onerror=options.onerror;
      xhr.send(options.data);
      return {abort:()=>xhr.abort()};
    },
  };
}

async function testBridge() {
  function request(path) {
    return new Promise((resolve,reject)=>{
      const {port1,port2}=new MessageChannel();
      const decoder=new TextDecoder();
      let text='',ready;
      port1.onmessage=({data})=>{
        if(data.error){port1.close();reject(Error(data.error));return;}
        if(data.type==='connected'){
          port1.postMessage({type:'http',payload:{route:'agent-rpc',url:location.origin+path,
            method:'POST',headers:[['content-type','application/json']],body:'{"jsonrpc":"2.0","id":1,"method":"ping"}'}});
          return;
        }
        if(data.type==='ready')ready=data;
        if(data.type==='chunk'){
          if(data.done){port1.close();resolve({ready,text:text+decoder.decode()});return;}
          text+=decoder.decode(new Uint8Array(data.bytes),{stream:true});
        }
        port1.postMessage({type:'pull'});
      };
      window.postMessage({type:'wasm-agent-userscript-connect-v1'},location.origin,[port2]);
    });
  }
  let result='PASS';
  try {
    const {ready,text}=await request('/rpc');
    const headers=new Map(ready.headers);
    if(ready.url!==location.origin+'/rpc'||headers.get('acp-connection-id')!=='one'||
       headers.get('mcp-session-id')!=='two'||headers.has('x-private')||
       JSON.parse(text).result!=='測試🌱')throw Error('bad RPC response');
    for(const route of ['/redirect','/missing']){
      const error=await request(route).then(()=>null,e=>e.message);
      if(error!=='auth.proxy.guest_redirect')throw Error('unexpected '+route+' outcome '+error);
    }
  }catch(error){result=String(error);}
  await fetch('/result',{method:'POST',body:result});
}

let browser,timer;
function finish(result){
  clearTimeout(timer);
  console.log(result);
  process.exitCode=result==='PASS'?0:1;
  server.close();
  server.closeAllConnections();
  browser?.kill();
}
const server=http.createServer(async(req,res)=>{
  if(req.url==='/')return res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'}).end('<script>('+installManager+')()</script><script src="/bundle.js"></script><script>('+testBridge+')()</script>');
  if(req.url==='/bundle.js')return res.writeHead(200,{'Content-Type':'text/javascript'}).end(bundle);
  if(req.url==='/redirect')return res.writeHead(307,{Location:'/rpc'}).end();
  if(req.url==='/rpc'||req.url==='/missing'){
    res.writeHead(200,{'Content-Type':'application/json','Acp-Connection-Id':'one','Mcp-Session-Id':'two','X-Private':'hidden'});
    res.write('{"jsonrpc":"2.0","id":1,"result":"測');
    return setTimeout(()=>res.end('試🌱"}'),100);
  }
  if(req.url==='/result'){
    let result='';
    for await(const chunk of req)result+=chunk;
    res.end();
    return finish(result);
  }
  res.writeHead(404).end();
});
server.listen(0,'127.0.0.1',()=>{
  browser=spawn(process.env.WEBKIT_BROWSER||'MiniBrowser',['-p','http://127.0.0.1:'+server.address().port+'/'],{stdio:'inherit'});
  browser.on('error',error=>finish(String(error)));
  timer=setTimeout(()=>finish('WebKit timeout'),20000);
});
