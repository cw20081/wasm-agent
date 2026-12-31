"""Real Wllama browser inference. Only the host read-grant API is substituted.
Usage: python tools/tests/local-llm-real-browser.py engine-assets/ chat.gguf second.gguf [decision.gguf]
engine-assets provides pinned wllama/index.js and wllama/wllama.wasm. Set CHROMIUM_EXECUTABLE if needed.
"""
from pathlib import Path
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
import os, sys, shutil, json, threading
from playwright.sync_api import sync_playwright
root=Path(__file__).resolve().parents[2] / "examples/local-llm"
assets,a,b,*decision=map(lambda s: Path(s).resolve(),sys.argv[1:])
routes={"/":root/"index.html","/app.js":root/"app.js","/runtime.js":root/"runtime.js","/a.gguf":a,"/b.gguf":b,
        "/wllama/index.js":assets/"wllama/index.js","/wllama/wllama.wasm":assets/"wllama/wllama.wasm"}
if decision: routes["/d.gguf"]=decision[0]
class Handler(SimpleHTTPRequestHandler):
    def translate_path(self,path):return str(routes.get(path,root/"unknown"))
    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy","same-origin")
        self.send_header("Cross-Origin-Embedder-Policy","require-corp")
        super().end_headers()
server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
threading.Thread(target=server.serve_forever,daemon=True).start()
with sync_playwright() as pw:
    args=["--no-sandbox","--disable-dev-shm-usage"]
    if os.environ.get("CHROMIUM_SINGLE_PROCESS")=="1":args.append("--single-process")
    browser=pw.chromium.launch(executable_path=os.getenv("CHROMIUM_EXECUTABLE") or shutil.which("chromium"),args=args)
    page=browser.new_page()
    page.on("pageerror",lambda e:print("page:",e,flush=True))
    page.on("console",lambda m:print("console:",m.text[:220],flush=True) if m.type in ("error","warning") or m.text.startswith("TEST:") else None)
    page.goto("http://127.0.0.1:%s/"%server.server_port)
    if os.getenv("WLLAMA_EMBED_ONLY")=="1":
        result=page.evaluate("""async()=>{
          const {createHandler}=await import('./app.js'),d=await navigator.storage.getDirectory(),h=await d.getFileHandle('embed.gguf',{create:true});
          await (await fetch('/a.gguf')).body.pipeTo(await h.createWritable());
          globalThis.wasmAgentWorkspaceFiles={open:async path=>{if(path!=='/workspace/embed.gguf')throw Error('no grant');return h.getFile();}};
          const {handle,pool}=createHandler({models:[{id:'embed',modelPath:'/workspace/embed.gguf',mode:'embedding',nCtx:512,pooling:'mean'}]});
          const response=await handle({method:'POST',url:'http://local/v1/embeddings',body:new TextEncoder().encode(JSON.stringify({model:'embed',input:['The cat is sleeping','The cat is asleep','An airplane is taking off']}))});
          const v=await response.json();if(!response.ok)throw Error(JSON.stringify(v));
          const vectors=v.data.map(x=>x.embedding),dims=vectors.map(x=>x.length);
          const cosine=(a,b)=>a.reduce((s,x,i)=>s+x*b[i],0)/Math.sqrt(a.reduce((s,x)=>s+x*x,0)*b.reduce((s,x)=>s+x*x,0));
          const similar=cosine(vectors[0],vectors[1]),unrelated=cosine(vectors[0],vectors[2]);
          if(v.model!=='embed'||dims.some(x=>x!==384)||!(similar>unrelated))throw Error(JSON.stringify({dims,similar,unrelated}));
          pool.dispose();return {model:v.model,dims,similar,unrelated};
        }""")
    else: result=page.evaluate("""async native=>{
      const {createHandler}=await import('./app.js'), files=['a','b',...(native?['d']:[])];
      const decisionOnly=native==='only';
      if(decisionOnly)files.splice(0,2);
      const root=await navigator.storage.getDirectory();
      for(const id of files){
        const h=await root.getFileHandle(id+'.gguf',{create:true});
        await (await fetch('/'+id+'.gguf')).body.pipeTo(await h.createWritable());
        console.log('TEST: wrote OPFS',id,(await h.getFile()).size);
      }
      globalThis.wasmAgentWorkspaceFiles={open:async path=>{
        const id=files.find(x=>'/workspace/models/'+x+'.gguf'===path);if(!id)throw Error('no grant');
        return (await root.getFileHandle(id+'.gguf')).getFile();
      }};
      const config=files.map(id=>({id,modelPath:'/workspace/models/'+id+'.gguf',nCtx:id==='d'?2048:512,nParallel:id==='a'?2:1,mode:id==='d'?'decision':'chat'}));
      const {handle,pool}=createHandler({models:config,maxResidentModels:2});
      const req=(path,obj,signal)=>handle({method:'POST',url:'http://local'+path,signal,body:new TextEncoder().encode(JSON.stringify(obj))});
      const chat=(model,word,extra={},signal)=>req('/v1/chat/completions',{model,messages:[{role:'user',content:'Say '+word}],temperature:0,max_tokens:8,...extra},signal);
      const ok=async res=>{const body=await res.json();if(!res.ok||!body.choices?.length)throw Error(JSON.stringify(body));return {model:body.model,text:body.choices[0].message.content};};
      const chatTest=async()=>{const one=chat('a','hello').then(ok),two=chat('b','one').then(ok);
      const simultaneous=pool.status().models.filter(m=>m.active>0).map(m=>m.id);
      const results=await Promise.all([one,two]);console.log('TEST: two models',JSON.stringify(results));
      const markers=await Promise.all(['ALPHA','BRAVO'].map(async marker=>{
        const opts={max_tokens:32,response_format:{type:'json_schema',json_schema:{name:'isolation',strict:true,schema:{
          type:'object',properties:{marker:{type:'string',enum:[marker]}},required:['marker'],additionalProperties:false}}}};
        const res=await ok(await chat('a','Return the specified JSON marker',opts));return JSON.parse(res.text).marker;
      }));
      if(markers.join(' ')!=='ALPHA BRAVO')throw Error('same-model outputs crossed: '+markers);
      const ac=new AbortController(),resp=await chat('a','a long story',{stream:true,max_tokens:128},ac.signal);
      const reader=resp.body.getReader(),first=await reader.read();
      const peer=chat('a','blue').then(ok);const overlap=pool.status().models.find(m=>m.id==='a').active;
      ac.abort();try{await reader.cancel();}catch{}
      results.push(await peer);console.log('TEST: canceled one stream; sibling survived',JSON.stringify(results[2]));
      if(results.map(r=>r.model).join(' ')!=='a b a'||!first.value?.length||!results.every(r=>typeof r.text==='string'&&r.text.length)
        ||simultaneous.join(' ')!=='a b'||overlap!==2)throw Error(JSON.stringify({results,simultaneous,overlap}));
      return {results,simultaneous,overlap,markers,firstChunkBytes:first.value.length};};
      const out=decisionOnly?{}:await chatTest();
      let nativeDecision=null;
      if(native){
        const rr=await req('/systemone',{model:'d',state:'The parcel is blue.',questions:{color:{type:'choice',instructions:'What color is the parcel?',criteria:{blue:'blue',red:'red'}}}});
        nativeDecision=await rr.json();if(!rr.ok||!nativeDecision.native||nativeDecision.answers?.color?.choice!=='blue')throw Error('decision: '+JSON.stringify(nativeDecision));
      }
      pool.dispose();
      return {...out,nativeDecision};
    }""","only" if decision and os.environ.get("DECISION_ONLY")=="1" else bool(decision))
    print(json.dumps(result),flush=True)
    browser.close()
server.shutdown()
