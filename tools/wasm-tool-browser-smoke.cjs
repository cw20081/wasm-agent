// Installer, two independently compiled WASM views, and the actual Goose tool loop.
const assert=require('node:assert/strict');
const cp=require('node:child_process');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const os=require('node:os');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');

const scope='/local/wasm-agent/';
const dist=path.resolve(process.env.TOOL_APP_DIST || 'app/dist');
const fixtureDir=fs.mkdtempSync(path.join(os.tmpdir(),'wasm-agent-tool-'));
if(process.env.REAL_PLUGIN_DIR) fs.cpSync(process.env.REAL_PLUGIN_DIR,path.join(fixtureDir,'real'),{recursive:true});
cp.execFileSync('sh',['tools/build-canvas-tool-example.sh',fixtureDir]);
let photocraftPath=null;
let sqlGuiPath=null;
if(process.env.SQLJS_TARBALL){
  sqlGuiPath=path.join(fixtureDir,'sqljs');
  fs.cpSync('tools/tests/sqljs-ui',sqlGuiPath,{recursive:true});
  cp.execFileSync('tar',['-xzf',process.env.SQLJS_TARBALL,'-C',sqlGuiPath,'--strip-components=2',
    'package/dist/sql-wasm.js','package/dist/sql-wasm.wasm']);
  const config={id:'sqlite_gui',name:'SQLite query panel',version:'1.13.0',
    methods:{js_query:{path:['queryPanel','execute'],arguments:['sql']}},
    tools:[{name:'js_query',description:'Run SQL and return the rows displayed in the SQLite panel.',
      inputSchema:{type:'object',properties:{sql:{type:'string',maxLength:1000}},required:['sql']},
      outputSchema:{type:'object',properties:{results:{type:'array',items:{type:'object',properties:{
        columns:{type:'array',items:{type:'string'}},
        values:{type:'array',items:{type:'array',items:{type:'integer'}}},
      },required:['columns','values']}}},required:['results']}}]};
  const file=path.join(fixtureDir,'sql-gui-config.json');
  fs.writeFileSync(file,JSON.stringify(config));
  cp.execFileSync('node',['tools/prepare-javascript-plugin.mjs',sqlGuiPath,file]);
}
if(process.env.PHOTOCRAFT_ZIP){
  const crypto=require('node:crypto');
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(process.env.PHOTOCRAFT_ZIP)).digest('hex'),
    '3a498eb517bca6cec89f9c6b1fc6448269a05428c8a3a4637c16817da157f03c');
  cp.execFileSync('unzip',['-q',process.env.PHOTOCRAFT_ZIP,'-d',fixtureDir]);
  photocraftPath=path.join(fixtureDir,'photocraft-web-0.23.1');
  fs.cpSync(path.join(photocraftPath,'snippets'),path.join(photocraftPath,'app','snippets'),{recursive:true});
  cp.execFileSync('node',['tools/prepare-canvas-plugin.mjs',photocraftPath,'photocraft','PhotoCraft','0.23.1','#photocraft_canvas','?webgl']);
}
fs.writeFileSync(path.join(fixtureDir,'unsupported.html'),'<!doctype html><title>Unsupported plugin</title>');
const componentWat=path.join(fixtureDir,'scalar.wat');
const componentWasm=path.join(fixtureDir,'scalar.wasm');
fs.writeFileSync(componentWat,`(component
  (core module $m
    (func (export "add") (param i32 i32) (result i32)
      local.get 0 local.get 1 i32.add)
    (func (export "invert") (param i32) (result i32) local.get 0 i32.eqz)
    (func (export "identity") (param i32) (result i32) local.get 0)
    (func (export "identity64") (param i64) (result i64) local.get 0))
  (core instance $i (instantiate $m))
  (func (export "add") (param "a" s32) (param "b" s32) (result s32)
    (canon lift (core func $i "add")))
  (func (export "invert") (param "value" bool) (result bool) (canon lift (core func $i "invert")))
  (func (export "identity") (param "value" u32) (result u32) (canon lift (core func $i "identity")))
  (func (export "signed-eight") (param "value" s8) (result s8) (canon lift (core func $i "identity")))
  (func (export "unsigned-eight") (param "value" u8) (result u8) (canon lift (core func $i "identity")))
  (func (export "signed-sixteen") (param "value" s16) (result s16) (canon lift (core func $i "identity")))
  (func (export "unsigned-sixteen") (param "value" u16) (result u16) (canon lift (core func $i "identity")))
  (func (export "signed-sixty-four") (param "value" s64) (result s64) (canon lift (core func $i "identity64")))
  (func (export "unsigned-sixty-four") (param "value" u64) (result u64) (canon lift (core func $i "identity64")))
  (func (export "character") (param "value" char) (result char) (canon lift (core func $i "identity"))))`);
cp.execFileSync('app/node_modules/.bin/jco',['parse',componentWat,'-o',componentWasm]);
const textComponentWat=path.join(fixtureDir,'text-component.wat');
const textComponentWasm=path.join(fixtureDir,'text-component.wasm');
fs.writeFileSync(textComponentWat,`(component
  (core module $m
    (memory (export "memory") 1 1)
    (func (export "realloc") (param i32 i32 i32 i32) (result i32) i32.const 1024)
    (func (export "noop"))
    (func (export "identity") (param i32) (result i32) local.get 0)
    (func (export "echo") (param $ptr i32) (param $len i32) (result i32)
      i32.const 0 local.get $ptr i32.store
      i32.const 4 local.get $len i32.store
      i32.const 0))
  (core instance $i (instantiate $m))
  (func (export "echo") (param "value" string) (result string)
    (canon lift (core func $i "echo") (memory (core memory $i "memory")) (realloc (core func $i "realloc"))))
  (func (export "echo-bytes") (param "value" (list u8)) (result (list u8))
    (canon lift (core func $i "echo") (memory (core memory $i "memory")) (realloc (core func $i "realloc"))))
  (func (export "echo-list") (param "value" (list u32)) (result (list u32))
    (canon lift (core func $i "echo") (memory (core memory $i "memory")) (realloc (core func $i "realloc"))))
  (func (export "echo-tuple") (param "value" (tuple u32 s32)) (result (tuple u32 s32))
    (canon lift (core func $i "echo") (memory (core memory $i "memory"))))
  (type $point (record (field "x" u32) (field "y" s32)))
  (func $echo-record (param "value" $point) (result $point)
    (canon lift (core func $i "echo") (memory (core memory $i "memory"))))
  (instance (export "test:composite/records@1.0.0")
    (export "point" (type $point))
    (export "echo-record" (func $echo-record)))
  (type $color (enum "red" "blue"))
  (type $flags (flags "read" "write" "execute"))
  (type $choice (variant (case "empty") (case "number" s32)))
  (func $enum (param "value" $color) (result $color)
    (canon lift (core func $i "identity")))
  (func $flags-func (param "value" $flags) (result $flags)
    (canon lift (core func $i "identity")))
  (func $variant (param "value" $choice) (result $choice)
    (canon lift (core func $i "echo") (memory (core memory $i "memory"))))
  (instance (export "test:composite/cases@1.0.0")
    (export "color" (type $color))
    (export "permissions" (type $flags))
    (export "choice" (type $choice))
    (export "echo-enum" (func $enum))
    (export "echo-flags" (func $flags-func))
    (export "echo-variant" (func $variant)))
  (func (export "echo-option") (param "value" (option s32)) (result (option s32))
    (canon lift (core func $i "echo") (memory (core memory $i "memory"))))
  (func (export "echo-result") (param "value" (result s32 (error s32))) (result (result s32 (error s32)))
    (canon lift (core func $i "echo") (memory (core memory $i "memory"))))
  (func (export "noop") (canon lift (core func $i "noop"))))`);
cp.execFileSync('app/node_modules/.bin/jco',['parse',textComponentWat,'-o',textComponentWasm]);
const pointerWat=path.join(fixtureDir,'pointer.wat');
const pointerWasm=path.join(fixtureDir,'pointer.wasm');
fs.writeFileSync(pointerWat,`(module
  (memory (export "memory") 1 1)
  (func (export "alloc") (param i32) (result i32) i32.const 0)
  (func (export "free") (param i32 i32))
  (func (export "echo") (param $ptr i32) (param $len i32) (result i64)
    i32.const 512 local.get $ptr local.get $len memory.copy
    local.get $len i64.extend_i32_u i64.const 32 i64.shl
    i64.const 512 i64.or))`);
cp.execFileSync('app/node_modules/.bin/wasm-as',[pointerWat,'-o',pointerWasm,'--enable-bulk-memory']);
const wasiFilesWat=path.join(fixtureDir,'wasi-files.wat');
const wasiFilesWasm=path.join(fixtureDir,'wasi-files.wasm');
fs.writeFileSync(wasiFilesWat,`(module
  (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1 1)
  (data (i32.const 128) "test.txt")
  (data (i32.const 144) "result.txt")
  (func (export "_start")
    i32.const 3 i32.const 0 i32.const 128 i32.const 8 i32.const 0 i64.const 2 i64.const 0 i32.const 0 i32.const 0 call $open
    if unreachable end
    i32.const 8 i32.const 256 i32.store
    i32.const 12 i32.const 100 i32.store
    i32.const 0 i32.load i32.const 8 i32.const 1 i32.const 16 call $read
    if unreachable end
    i32.const 12 i32.const 16 i32.load i32.store
    i32.const 1 i32.const 8 i32.const 1 i32.const 20 call $write
    if unreachable end
    i32.const 4 i32.const 0 i32.const 144 i32.const 10 i32.const 1 i64.const 64 i64.const 0 i32.const 0 i32.const 24 call $open
    if unreachable end
    i32.const 24 i32.load i32.const 8 i32.const 1 i32.const 20 call $write
    if unreachable end))`);
cp.execFileSync('app/node_modules/.bin/wasm-as',[wasiFilesWat,'-o',wasiFilesWasm]);
const extismWat=path.join(fixtureDir,'extism.wat');
const extismWasm=path.join(fixtureDir,'extism.wasm');
fs.writeFileSync(extismWat,`(module
  (import "extism:host/env" "input_offset" (func $offset (result i64)))
  (import "extism:host/env" "input_length" (func $length (result i64)))
  (import "extism:host/env" "output_set" (func $output (param i64 i64)))
  (func (export "echo") (result i32) call $offset call $length call $output i32.const 0))`);
cp.execFileSync('app/node_modules/.bin/wasm-as',[extismWat,'-o',extismWasm]);
let version='1.0.0';
const observed=[];
let snapshotSeen=false;
let photoSnapshotSeen=false;
const esmType={'.js':'text/javascript','.mjs':'text/javascript','.wasm':'application/wasm','.json':'application/json','.html':'text/html','.css':'text/css','.webmanifest':'application/manifest+json'};

function sendFile(res,root,file) {
  const filename=path.resolve(root,file);
  if(!filename.startsWith(root+path.sep)||!fs.existsSync(filename)||!fs.statSync(filename).isFile())return res.writeHead(404).end();
  res.setHeader('Content-Type',esmType[path.extname(filename)] || 'application/octet-stream');
  return fs.createReadStream(filename).pipe(res);
}
function headers(res) {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
  res.setHeader('Cross-Origin-Opener-Policy','same-origin');
  res.setHeader('X-Content-Type-Options','nosniff');
}
const tool=http.createServer((req,res)=>{
  headers(res);
  res.setHeader('Cross-Origin-Resource-Policy','cross-origin');
  res.setHeader('Access-Control-Allow-Origin','*');
  const target=new URL(req.url,'http://test').pathname;
  if(target==='/artifact-download') return res.writeHead(302,{Location:'/scalar.wasm'}).end();
  if(target==='/manifest-download') return res.writeHead(302,{Location:'/manifest.json'}).end();
  if(target==='/manifest.json'){
    const record=JSON.parse(fs.readFileSync(path.join(fixtureDir,'manifest.json'),'utf8'));
    record.version=version;
    if(version==='1.1.0')record.view='./v2/index.html';
    res.setHeader('Content-Type','application/json');
    return res.end(JSON.stringify(record));
  }
  res.setHeader('Content-Security-Policy',target.startsWith('/photocraft-web-0.23.1/')?
    "default-src 'self' blob: data:; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:":
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'");
  return sendFile(res,fixtureDir,target.replace(/^\/(?:v2\/)?/,''));
});

const source=http.createServer(async(req,res)=>{
  headers(res);
  const location=new URL(req.url,'http://test').pathname;
  if(location==='/v1/chat/completions'){
    let body='';
    for await(const chunk of req)body+=chunk;
    const request=JSON.parse(body);
    const withoutImage=message=>!Array.isArray(message.content) || !message.content.some(part=>part.type==='image_url');
    const user=request.messages.findLast(message=>message.role==='user' && withoutImage(message))?.content || '';
    const latest=request.messages.findLast(withoutImage);
    snapshotSeen ||= JSON.stringify(request.messages).includes('data:image/jpeg;base64,');
    const photoRequest=request.messages.findLastIndex(message=>message.role==='user' && String(message.content).includes('PHOTO SNAPSHOT'));
    if(photoRequest>=0) photoSnapshotSeen ||= JSON.stringify(request.messages.slice(photoRequest+1)).includes('data:image/jpeg;base64,');
    const operation = /TOOL (SNAPSHOT|CLICK|DRAG|SCROLL)/.exec(String(user))?.[1]?.toLowerCase();
    const name=String(user).includes('SQL GUI')?'wasm_ui_sqlite_gui__js_query':String(user).includes('PHOTO SNAPSHOT')?'wasm_ui_photocraft__canvas_snapshot':String(user).includes('PHOTO CLICK')?'wasm_ui_photocraft__canvas_click':String(user).includes('OFFICIAL HEADLESS')?'wasm_ui_official_extism__echo':String(user).includes('CORE HEADLESS')?'wasm_ui_core_math__add':String(user).includes('EDITOR')?'wasm_ui_text_editor__open':
      'wasm_ui_canvas_math__'+(operation?'canvas_'+operation:'sum');
    const exposed=request.tools?.some(def=>def.function.name===name) || false;
    observed.push({name,exposed,role:latest.role});
    const call=latest.role!=='tool' && exposed;
    const argumentsByOperation = {
      snapshot:{}, click:{x:0.5,y:0.5}, scroll:{x:0,y:100},
      drag:{from:{x:0.25,y:0.25},to:{x:0.75,y:0.75}},
    };
    const args=name==='wasm_ui_sqlite_gui__js_query'?{sql:'SELECT 6 * 7 AS answer'}:name==='wasm_ui_photocraft__canvas_snapshot'?{}:name==='wasm_ui_photocraft__canvas_click'?{x:0.18,y:0.072}:name==='wasm_ui_official_extism__echo'?{input:'Official plugin test'}:name.endsWith('__open')?{path:'plugin-test.md'}:argumentsByOperation[operation]??{a:21,b:26};
    // The model receives third-party output inside an untrusted-data fence.
    // Check the actual payload and keep the fixture reply readable.
    const payload=String(latest.content).match(/^<untrusted_tool_output tool="([^"]+)">\n([\s\S]*?)\n<\/untrusted_tool_output>/);
    if (payload) assert.equal(payload[1],name);
    const delta=call?{tool_calls:[{index:0,id:'tool-a',type:'function',function:{name,arguments:JSON.stringify(args)}}]}:
      {content:exposed?'Result '+(payload?.[2]??latest.content):'Tool missing'};
    res.setHeader('Content-Type','text/event-stream');
    const send=(delta,reason)=>res.write('data: '+JSON.stringify({
      id:'tool-test',object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason:reason}],
    })+'\n\n');
    send({role:'assistant',...delta},null);
    send({},call?'tool_calls':'stop');
    return res.end('data: [DONE]\n\n');
  }
  if(!location.startsWith(scope))return res.writeHead(404).end();
  const file=location.slice(scope.length)||'index.html';
  if(file.endsWith('.html')){
    const external='http://127.0.0.1:'+tool.address().port;
    res.setHeader('Content-Security-Policy',`default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; img-src 'self' data: blob:; connect-src 'self' ${external} https://api.github.com https://github.com; frame-src 'self' ${external}; frame-ancestors ${file==='editor.html'?"'self'":"'none'"}`);
  }
  return sendFile(res,dist,file);
});

(async()=>{
  let browser;
  await Promise.all([source,tool].map(server=>new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))));
  try{
    const origin='http://127.0.0.1:'+source.address().port;
    const external='http://127.0.0.1:'+tool.address().port;
    const fixture=JSON.parse(cp.execFileSync('cargo',['run','--quiet','--offline','-p','broker','--example','ui_fixture','--',origin+'/v1','gpt-4o'],{encoding:'utf8'}));
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox','--use-angle=swiftshader','--enable-unsafe-swiftshader']});
    const viewport={width:1440,height:1000};
    const video=require('./e2e-video.cjs').recording('tools',viewport);
    const context=await browser.newContext({locale:'zh-TW',viewport,...video.options});
    await context.addInitScript(value=>{
      if(!sessionStorage.getItem('seeded')){
        localStorage.setItem('wasm-agent/vault/v1',value);
        localStorage.setItem('wasm-agent-renderer','webgl');
        sessionStorage.setItem('seeded','1');
      }
    },fixture.vault);
    const page=await context.newPage();
    if (process.env.E2E_VIDEO_DIR) page.setDefaultTimeout(90000);
    const mark=(label,hold)=>video.mark(page,label,hold);
    await mark('start');
    if(process.env.TOOL_TRACE)page.on('console',message=>console.error(message.type(),message.text()));
    await page.goto(origin+scope);
    await page.waitForFunction(()=>!!navigator.serviceWorker.controller);
    const unlock=async()=>{
      await page.locator('#key').fill(fixture.recovery);
      await page.locator('#recovery').click();
      await page.locator('#prompt').waitFor();
    };
    await unlock();
    // Only approve the routed fixtures and this test's separate tool origin.
    const grantFixture=dialog=>dialog.type()==='confirm' &&
      [external,'https://api.github.com','https://github.com'].some(url=>dialog.message().includes(url))
      ? dialog.accept() : dialog.dismiss();
    page.on('dialog',grantFixture);
    await page.evaluate(async ({componentBytes,textComponentBytes,pointerBytes,wasiFilesBytes,extismBytes,officialExtismBytes})=>{
      const dir=await (await (await navigator.storage.getDirectory()).getDirectoryHandle('wasm-agent')).getDirectoryHandle('workspace',{create:true});
      const save=async(name,content)=>{
        const writer=await (await dir.getFileHandle(name,{create:true})).createWritable();
        await writer.write(content);
        await writer.close();
      };
      const bytes=Uint8Array.of(0,97,115,109,1,0,0,0,1,7,1,96,2,127,127,1,127,3,2,1,0,
        7,7,1,3,97,100,100,0,0,10,9,1,7,0,32,0,32,1,106,11);
      const hex=buffer=>Array.from(new Uint8Array(buffer),b=>b.toString(16).padStart(2,'0')).join('');
      const manifest={manifestVersion:1,id:'core_math',name:'Core Math',version:'1.0.0',
        runtime:{type:'core',entry:'math.wasm'},interface:{profile:'wasm-core',export:'add',description:'Add integers.',
          params:[{name:'a',type:'s32'},{name:'b',type:'s32'}],result:'s32'},
        integrity:{sha256:hex(await crypto.subtle.digest('SHA-256',bytes))}};
      const tool=async(name,args,revision='builtin:plugin-management:1')=>JSON.parse(await wasmAgentUiTools(
        JSON.stringify({action:'call',name,revision,arguments:args}),new AbortController().signal));
      const install=source=>tool('wasm_ui_plugin__install',{source:'/workspace/'+source});
      const expectError=async(operation,message)=>{
        let error;
        try { await operation(); } catch (caught) { error=caught; }
        if (!(error?.message===message || error?.message?.startsWith(message+': '))) throw Error('Expected '+message+', received '+error);
      };
      await save('math.wasm',bytes);
      await save('bad-hash.json',JSON.stringify({...manifest,integrity:{sha256:'0'.repeat(64)}}));
      await expectError(()=>install('bad-hash.json'),'ui.tools.integrity');
      await save('wrong-abi.json',JSON.stringify({...manifest,interface:{...manifest.interface,result:'f64'}}));
      await expectError(()=>install('wrong-abi.json'),'ui.tools.call_failed');
      await save('math.json',JSON.stringify(manifest));
      if ((await install('math.json')).runtime!=='core') throw Error('Core plugin missing');
      const entries=JSON.parse(await wasmAgentUiTools('{"action":"list"}',new AbortController().signal));
      const {name,revision}=entries.find(entry=>entry.name==='wasm_ui_core_math__add');
      if (await tool(name,{a:21,b:26},revision)!==47) throw Error('Incorrect Core result');
      if (document.querySelector('.workspace-editor-panel')) throw Error('Headless plugin opened a panel');
      await expectError(()=>tool(name,{a:2**31,b:1},revision),'ui.tools.invalid');
      await tool('wasm_ui_plugin__stop',{id:'core_math'});
      await expectError(()=>tool(name,{a:1,b:2},revision),'ui.tools.unavailable');
      await tool('wasm_ui_plugin__uninstall',{id:'core_math'});
      const pointer=Uint8Array.from(pointerBytes);
      await save('pointer.wasm',pointer);
      await save('pointer.json',JSON.stringify({...manifest,id:'pointer_echo',runtime:{type:'core',entry:'pointer.wasm'},
        interface:{profile:'pointer-length',export:'echo',alloc:'alloc',free:'free',description:'Echo UTF-8 text.'},
        integrity:{sha256:hex(await crypto.subtle.digest('SHA-256',pointer))}}));
      await install('pointer.json');
      const echo=JSON.parse(await wasmAgentUiTools('{"action":"list"}',new AbortController().signal))
        .find(entry=>entry.name==='wasm_ui_pointer_echo__echo');
      if (await tool(echo.name,{input:'WASM 中文測試'},echo.revision)!=='WASM 中文測試') throw Error('Incorrect pointer ABI result');
      await tool('wasm_ui_plugin__uninstall',{id:'pointer_echo'});
      const extism=Uint8Array.from(extismBytes);
      await save('extism.wasm',extism);
      const invalidExtism=extism.slice();
      const original=new TextEncoder().encode('input_offset');
      const position=invalidExtism.findIndex((_,index)=>original.every((byte,offset)=>invalidExtism[index+offset]===byte));
      if(position<0) throw Error('Missing Extism import fixture');
      invalidExtism[position+original.length-1]='X'.charCodeAt(0);
      await save('invalid-extism.wasm',invalidExtism);
      await save('invalid-extism.json',JSON.stringify({...manifest,id:'invalid_extism',runtime:{type:'extism',entry:'invalid-extism.wasm'},
        interface:{profile:'extism',export:'echo',description:'Invalid Extism import.'},
        integrity:{sha256:hex(await crypto.subtle.digest('SHA-256',invalidExtism))}}));
      await expectError(()=>install('invalid-extism.json'),'ui.tools.call_failed');
      await save('extism.json',JSON.stringify({...manifest,id:'extism_echo',runtime:{type:'extism',entry:'extism.wasm'},
        interface:{profile:'extism',export:'echo',description:'Echo text using Extism ABI.'},
        integrity:{sha256:hex(await crypto.subtle.digest('SHA-256',extism))}}));
      await install('extism.json');
      const extismEntries=JSON.parse(await wasmAgentUiTools('{"action":"list"}',new AbortController().signal));
      const extismTool=extismEntries.find(entry=>entry.name==='wasm_ui_extism_echo__echo');
      if(!extismTool) throw Error('Extism tool missing '+JSON.stringify(extismEntries));
      if(await tool(extismTool.name,{input:'Extism 中文'},extismTool.revision)!=='Extism 中文') throw Error('Incorrect Extism result');
      await tool('wasm_ui_plugin__uninstall',{id:'extism_echo'});
      if(officialExtismBytes) {
        const official=Uint8Array.from(officialExtismBytes);
        if(hex(await crypto.subtle.digest('SHA-256',official))!=='be3ceb1aa841a35d5402863c13f2a32321a57a76319b2b20deab19a4232676fe') throw Error('Official fixture hash mismatch');
        await save('official-echo.wasm',official);
        await save('official-echo.json',JSON.stringify({...manifest,id:'official_extism',runtime:{type:'extism',entry:'official-echo.wasm'},
          interface:{profile:'extism',export:'echo',description:'Official Extism echo plugin.'},
          integrity:{sha256:hex(await crypto.subtle.digest('SHA-256',official))}}));
        await install('official-echo.json');
        const entry=JSON.parse(await wasmAgentUiTools('{"action":"list"}',new AbortController().signal))
          .find(item=>item.name==='wasm_ui_official_extism__echo');
        const value='Official Extism 中文 🦆';
        const result=await tool(entry.name,{input:value},entry.revision);
        if(result!==value) throw Error('Official Extism returned an incorrect result: '+JSON.stringify(result));
        await tool('wasm_ui_plugin__uninstall',{id:'official_extism'});
      }
      const loop=Uint8Array.of(...bytes.slice(0,30),10,12,1,10,0,3,64,12,0,11,65,0,15,11);
      await save('loop.wasm',loop);
      await save('loop.json',JSON.stringify({...manifest,id:'loop_math',runtime:{type:'core',entry:'loop.wasm'},
        integrity:{sha256:hex(await crypto.subtle.digest('SHA-256',loop))},
        limits:{timeoutMs:500}}));
      await install('loop.json');
      const loopTool=JSON.parse(await wasmAgentUiTools('{"action":"list"}',new AbortController().signal))
        .find(entry=>entry.name==='wasm_ui_loop_math__add');
      await expectError(()=>tool(loopTool.name,{a:1,b:2},loopTool.revision),'ui.tools.timeout');
      const cancelled=expectError(()=>tool(loopTool.name,{a:1,b:2},loopTool.revision),'ui.tools.cancelled');
      await tool('wasm_ui_plugin__stop',{id:'loop_math'});
      await cancelled;
      await tool('wasm_ui_plugin__uninstall',{id:'loop_math'});
      const encode=text=>[...new TextEncoder().encode(text)];
      const string=text=>[text.length,...encode(text)];
      const section=(id,values)=>[id,values.length,...values];
      const body=[0,65,1,65,0,65,1,65,8,16,0,26,11];
      const data=[16,0,0,0,3,0,0,0,...new Array(8).fill(0),...encode('ok\n')];
      const command=Uint8Array.of(...bytes.slice(0,8),
        ...section(1,[2,96,4,127,127,127,127,1,127,96,0,0]),
        ...section(2,[1,...string('wasi_snapshot_preview1'),...string('fd_write'),0,0]),
        ...section(3,[1,1]),...section(5,[1,1,1,1]),
        ...section(7,[2,...string('memory'),2,0,...string('_start'),0,1]),
        ...section(10,[1,body.length,...body]),...section(11,[1,0,65,0,11,data.length,...data]));
      await save('command.wasm',command);
      await save('command.json',JSON.stringify({...manifest,id:'example_command',
        runtime:{type:'wasi',entry:'command.wasm'},interface:{profile:'wasi-command',description:'Run the sample command.'},
        integrity:{sha256:hex(await crypto.subtle.digest('SHA-256',command))}}));
      if ((await install('command.json')).runtime!=='wasi') throw Error('WASI plugin missing');
      const commands=JSON.parse(await wasmAgentUiTools('{"action":"list"}',new AbortController().signal));
      const cli=commands.find(entry=>entry.name==='wasm_ui_example_command__run');
      const result=await tool(cli.name,{argv:['test'],stdin:'input'},cli.revision);
      if (result.exitCode!==0 || result.stdout!=='ok\n' || result.stderr!=='')
        throw Error('Incorrect WASI result '+JSON.stringify(result));
      await tool('wasm_ui_plugin__uninstall',{id:'example_command'});
      const fileCommand=Uint8Array.from(wasiFilesBytes);
      await save('files.wasm',fileCommand);
      await save('files.json',JSON.stringify({...manifest,id:'files_command',runtime:{type:'wasi',entry:'files.wasm'},
        interface:{profile:'wasi-command',description:'Read an isolated input file.'},
        integrity:{sha256:hex(await crypto.subtle.digest('SHA-256',fileCommand))}}));
      await install('files.json');
      const filesTool=JSON.parse(await wasmAgentUiTools('{"action":"list"}',new AbortController().signal))
        .find(entry=>entry.name==='wasm_ui_files_command__run');
      const fileResult=await tool(filesTool.name,{files:[{name:'test.txt',content:'隔離檔案'}]},filesTool.revision);
      if(fileResult.stdout!=='隔離檔案') throw Error('Incorrect isolated VFS result '+JSON.stringify(fileResult));
      if(fileResult.files?.[0]?.name!=='result.txt' || atob(fileResult.files[0].content)!==String.fromCharCode(...new TextEncoder().encode('隔離檔案')))
        throw Error('Incorrect output VFS result '+JSON.stringify(fileResult));
      await expectError(()=>tool(filesTool.name,{files:[{name:'../outside',content:'x'}]},filesTool.revision),'ui.tools.call_failed');
      await tool('wasm_ui_plugin__uninstall',{id:'files_command'});
      const component=Uint8Array.from(componentBytes);
      await save('scalar.wasm',component);
      const discovery=await tool('wasm_ui_plugin__inspect',{source:'/workspace/scalar.wasm'});
      if (!discovery.witFunctions?.some(func=>func.name==='add' && func.scalarProfile))
        throw Error('Missing discovered WIT signature '+JSON.stringify(discovery));
      await save('scalar.json',JSON.stringify({...manifest,id:'scalar_component',
        runtime:{type:'component',entry:'scalar.wasm'},
        interface:{...manifest.interface,type:'wit',discovery:'binary'},
        integrity:{sha256:hex(await crypto.subtle.digest('SHA-256',component))}}));
      if ((await install('scalar.json')).runtime!=='component') throw Error('Component missing');
      const components=JSON.parse(await wasmAgentUiTools('{"action":"list"}',new AbortController().signal));
      const scalar=components.find(entry=>entry.name==='wasm_ui_scalar_component__add');
      if (await tool(scalar.name,{a:21,b:26},scalar.revision)!==47) throw Error('Incorrect Component result');
      await tool('wasm_ui_plugin__uninstall',{id:'scalar_component'});
      for (const [id,exportName,type,input,expected] of [['bool_component','invert','bool',true,false],['u32_component','identity','u32',4294967295,4294967295],
        ['s8_component','signed-eight','s8',-128,-128],['u8_component','unsigned-eight','u8',255,255],
        ['s16_component','signed-sixteen','s16',-32768,-32768],['u16_component','unsigned-sixteen','u16',65535,65535],
        ['s64_component','signed-sixty-four','s64','-9223372036854775808','-9223372036854775808'],
        ['u64_component','unsigned-sixty-four','u64','18446744073709551615','18446744073709551615'],
        ['char_component','character','char','🦆','🦆']]) {
        await save(id+'.json',JSON.stringify({...manifest,id,runtime:{type:'component',entry:'scalar.wasm'},
          interface:{type:'wit',discovery:'binary',export:exportName,name:'test_value',description:'Test WIT scalar.',params:[{name:'value',type}],result:type},
          integrity:{sha256:hex(await crypto.subtle.digest('SHA-256',component))}}));
        await install(id+'.json');
        const entry=JSON.parse(await wasmAgentUiTools('{"action":"list"}',new AbortController().signal))
          .find(item=>item.name==='wasm_ui_'+id+'__test_value');
        if (await tool(entry.name,{value:input},entry.revision)!==expected) throw Error('Incorrect WIT '+type+' result');
        await tool('wasm_ui_plugin__uninstall',{id});
      }
      const textComponent=Uint8Array.from(textComponentBytes);
      await save('text-component.wasm',textComponent);
      await save('text-component.json',JSON.stringify({...manifest,id:'text_component',runtime:{type:'component',entry:'text-component.wasm'},
        interface:{type:'wit',discovery:'binary',export:'echo',description:'Echo WIT text.',params:[{name:'value',type:'string'}],result:'string'},
        integrity:{sha256:hex(await crypto.subtle.digest('SHA-256',textComponent))}}));
      await install('text-component.json');
      const textEntry=JSON.parse(await wasmAgentUiTools('{"action":"list"}',new AbortController().signal))
        .find(item=>item.name==='wasm_ui_text_component__echo');
      if (await tool(textEntry.name,{value:'WIT 中文'},textEntry.revision)!=='WIT 中文') throw Error('Incorrect WIT string result');
      await tool('wasm_ui_plugin__uninstall',{id:'text_component'});
      await save('bytes-component.json',JSON.stringify({...manifest,id:'bytes_component',runtime:{type:'component',entry:'text-component.wasm'},
        interface:{type:'wit',discovery:'binary',export:'echo-bytes',name:'echo_bytes',description:'Echo WIT bytes.',params:[{name:'value',type:'list<u8>'}],result:'list<u8>'},
        integrity:{sha256:hex(await crypto.subtle.digest('SHA-256',textComponent))}}));
      await install('bytes-component.json');
      const bytesEntry=JSON.parse(await wasmAgentUiTools('{"action":"list"}',new AbortController().signal))
        .find(item=>item.name==='wasm_ui_bytes_component__echo_bytes');
      if (JSON.stringify(await tool(bytesEntry.name,{value:[0,128,255]},bytesEntry.revision))!=='[0,128,255]') throw Error('Incorrect WIT bytes result');
      await tool('wasm_ui_plugin__uninstall',{id:'bytes_component'});
      const compositeDiscovery=await tool('wasm_ui_plugin__inspect',{source:'/workspace/text-component.wasm'});
      for (const [name,type,value,other] of [
        ['echo-list',{list:'u32'},[4294967295,0,42]],
        ['echo-tuple',{tuple:['u32','s32']},[42,-8]],
        ['echo-record',{record:{x:'u32',y:'s32'}},{x:42,y:-8}],
        ['echo-enum',{enum:['red','blue']},'blue'],
        ['echo-flags',{flags:['read','write','execute']},['read','execute']],
        ['echo-variant',{variant:[['empty',null],['number','s32']]},{number:-42},{empty:null}],
        ['echo-option',{option:'s32'},{some:42},{none:null}],
        ['echo-result',{result:{err:'s32',ok:'s32'}},{ok:42},{err:-42}],
        ['noop','void',null],
      ]) {
        const signature=compositeDiscovery.witFunctions?.find(func=>func.name===name);
        if (!signature?.scalarProfile || JSON.stringify(signature.results[0] ?? 'void') !== JSON.stringify(type))
          throw Error('Incorrect discovered WIT type for '+name);
        await save('composite.json',JSON.stringify({...manifest,id:'wit_composite',
          runtime:{type:'component',entry:'text-component.wasm'},interface:{type:'wit',discovery:'binary',
            export:name,name:'run',interfaceId:signature.interfaceId ?? undefined,description:'Exercise the discovered WIT signature.',
            params:type==='void'?[]:[{name:'value',type}],result:type},
          integrity:{sha256:hex(await crypto.subtle.digest('SHA-256',textComponent))}}));
        await install('composite.json');
        const entry=JSON.parse(await wasmAgentUiTools('{"action":"list"}',new AbortController().signal))
          .find(item=>item.name==='wasm_ui_wit_composite__run');
        const result=await tool(entry.name,type==='void'?{}:{value},entry.revision);
        if (JSON.stringify(result)!==JSON.stringify(value)) throw Error('Incorrect WIT round trip for '+name);
        if (other && JSON.stringify(await tool(entry.name,{value:other},entry.revision))!==JSON.stringify(other))
          throw Error('Incorrect WIT alternate case for '+name);
        if (name==='echo-tuple') await expectError(()=>tool(entry.name,{value:[42]},entry.revision),'ui.tools.invalid');
        if (name==='echo-flags') await expectError(()=>tool(entry.name,{value:['read','read']},entry.revision),'ui.tools.invalid');
        if (name==='echo-result') await expectError(()=>tool(entry.name,{value:{ok:1,err:2}},entry.revision),'ui.tools.invalid');
        await tool('wasm_ui_plugin__uninstall',{id:'wit_composite'});
      }
      const artifacts=await (await (await navigator.storage.getDirectory()).getDirectoryHandle('wasm-agent')).getDirectoryHandle('plugin-artifacts');
      for await (const file of artifacts.values()) throw Error('Uninstall retained '+file.name);
    },{componentBytes:[...fs.readFileSync(componentWasm)],textComponentBytes:[...fs.readFileSync(textComponentWasm)],pointerBytes:[...fs.readFileSync(pointerWasm)],
      wasiFilesBytes:[...fs.readFileSync(wasiFilesWasm)],extismBytes:[...fs.readFileSync(extismWasm)],
      officialExtismBytes:process.env.OFFICIAL_EXTISM_WASM?[...fs.readFileSync(process.env.OFFICIAL_EXTISM_WASM)]:null});
    await page.evaluate(async()=>{
      let dir=await navigator.storage.getDirectory();
      for(const part of ['wasm-agent','workspace'])dir=await dir.getDirectoryHandle(part,{create:true});
      const file=await dir.getFileHandle('plugin-test.md',{create:true});
      const writer=await file.createWritable();await writer.write('# Standalone editor test');await writer.close();
    });
    await page.evaluate(async url=>{
      let dir=await navigator.storage.getDirectory();
      for(const part of ['wasm-agent','workspace'])dir=await dir.getDirectoryHandle(part);
      const manifest=await (await fetch(url+'/manifest.json')).json();manifest.view=new URL(manifest.view,url+'/manifest.json').href;
      for(const [name,content] of [['inspect.wasm',new Uint8Array([0,97,115,109,1,0,0,0])],['plugin.json',JSON.stringify(manifest)],['plugin.wit','package wasm-agent:ui-plugin@1.0.0; interface tool { invoke: func(); } world plugin { export tool; }']]){
        const file=await dir.getFileHandle(name,{create:true}),writer=await file.createWritable();await writer.write(content);await writer.close();
      }
    },external);
    if(process.env.REAL_PLUGIN_DIR) {
      const actual=await page.evaluate(async base=>{
        const signal=new AbortController().signal;
        const call=async(name,args,revision='builtin:plugin-management:1')=>JSON.parse(await wasmAgentUiTools(JSON.stringify({action:'call',name,revision,arguments:args}),signal));
        const execute=async(id,args)=>{
          const tool=JSON.parse(await wasmAgentUiTools('{"action":"list"}',signal)).find(t=>t.name===`wasm_ui_${id}__${id==='vowels'?'count_vowels':id==='loop'?'loop_forever':'run'}`);
          if(!tool)throw Error('Missing tool '+id);
          return call(tool.name,args,tool.revision);
        };
        const results={};
        for(const [id,file,profile,exportName,argv] of [
          ['vowels','count_vowels.wasm','extism','count_vowels',null],
          ['qjs','qjs-wasi.wasm','wasi-command',null,['-e','console.log(6*7)']],
          ['python','python.wasm','wasi-command',null,['-c','print(6*7)']],
        ]) {
          try {
            await call('wasm_ui_plugin__install',{source:`${base}/real/${file}`,profile,id,...(exportName?{exportName}:{})});
            if(id==='vowels'){
              results[id]=[JSON.parse(await execute(id,{input:'hello ae'})),JSON.parse(await execute(id,{input:'hello ae'}))];
            }else results[id]=await execute(id,{argv});
            await call('wasm_ui_plugin__uninstall',{id});
          }catch(error){results[id]={error:String(error.message)};}
        }
        for(const [id,file,exportName,input] of [
          ['memory','memory.wasm','alloc_memory','{"bytes":1024}'],
          ['loop','loop_forever.wasm','loop_forever',''],
        ]) {
          try {
            await call('wasm_ui_plugin__install',{source:`${base}/real/${file}`,profile:'extism',id,exportName});
            const entry=JSON.parse(await wasmAgentUiTools('{"action":"list"}',signal)).find(t=>t.name===`wasm_ui_${id}__${exportName}`);
            if(id==='loop') {
              try {
                await wasmAgentUiTools(JSON.stringify({action:'call',name:entry.name,revision:entry.revision,arguments:{input}}),AbortSignal.timeout(500));
                throw Error('Infinite loop unexpectedly finished');
              } catch(error) { if(error.message!=='ui.tools.cancelled')throw error;results.loop='cancelled'; }
            } else results.memory=await call(entry.name,{input},entry.revision);
            await call('wasm_ui_plugin__uninstall',{id});
          }catch(error){results[id]={error:String(error.message)};}
        }
        try { await call('wasm_ui_plugin__install',{source:`${base}/real/reflect.wasm`,profile:'extism',id:'reflect',exportName:'reflect'}); results.reflect='unexpectedly installed'; }
        catch(error) { results.reflect=error.message; }
        if (await fetch(`${base}/real/unkernel.wasm`,{method:'HEAD'}).then(r=>r.ok)) {
          try {
            await call('wasm_ui_plugin__install',{source:`${base}/real/unkernel.wasm`,profile:'wasi-command',id:'unkernel'});
            results.unkernel='unexpectedly installed';
            await call('wasm_ui_plugin__uninstall',{id:'unkernel'});
          } catch(error) { results.unkernel=error.message; }
        }
        return results;
      },external);
      console.log('REAL PLUGINS',JSON.stringify(actual));
      if (actual.unkernel) assert.notEqual(actual.unkernel,'unexpectedly installed');
      assert.equal(actual.vowels?.[0]?.count,4);assert.equal(actual.vowels?.[1]?.total,8);
      assert.equal(actual.qjs?.exitCode,0);assert.match(actual.qjs?.stdout,/42/);
      assert.equal(actual.python?.exitCode,0);assert.match(actual.python?.stdout,/42/);
      assert.equal(actual.memory,'');assert.equal(actual.loop,'cancelled');assert.match(actual.reflect,/extism:host\/user\.host_reflect/);
    }
    if(process.env.OFFICIAL_EXTISM_WASM) {
      const officialUrl='https://github.com/extism/plugins/releases/download/v1.1.1/echo.wasm';
      await context.route(officialUrl,route=>route.fulfill({status:200,body:fs.readFileSync(process.env.OFFICIAL_EXTISM_WASM),headers:{'access-control-allow-origin':'*','content-type':'application/wasm'}}));
      await page.evaluate(async source=>{
        const signal=new AbortController().signal;
        const call=async(name,args,revision='builtin:plugin-management:1')=>JSON.parse(await wasmAgentUiTools(JSON.stringify({action:'call',name,revision,arguments:args}),signal));
        const inspected=await call('wasm_ui_plugin__inspect',{source});
        if(!inspected.extism || !inspected.exports.some(e=>e.name==='echo')) throw Error('Official Extism discovery failed');
        const installed=await call('wasm_ui_plugin__install',{source,profile:'extism',exportName:'echo',id:'extism_echo_direct'});
        if(installed.sha256!=='be3ceb1aa841a35d5402863c13f2a32321a57a76319b2b20deab19a4232676fe') throw Error('Wrong installed binary');
        const entry=JSON.parse(await wasmAgentUiTools('{"action":"list"}',signal)).find(e=>e.name==='wasm_ui_extism_echo_direct__echo');
        if(!entry) throw Error('Directly installed tool missing');
        const input='Direct official echo 中文 🦆';
        if(await call(entry.name,{input},entry.revision)!==input) throw Error('Direct official echo failed');
        await call('wasm_ui_plugin__uninstall',{id:installed.id});
        // Preserve the official executable and add a valid custom section to exercise
        // the actual workspace, inspection, installer and worker paths above 16 MiB.
        const original=new Uint8Array(await (await fetch(source)).arrayBuffer());
        const leb=n=>{const out=[];do{let b=n%128;n=Math.floor(n/128);if(n)b|=128;out.push(b);}while(n);return out;};
        const payload=17*1024*1024, header=Uint8Array.of(0,...leb(payload));
        const large=new Uint8Array(original.length+header.length+payload);
        large.set(original);large.set(header,original.length); // first payload byte is an empty custom section name
        let dir=await navigator.storage.getDirectory();
        for(const part of ['wasm-agent','workspace'])dir=await dir.getDirectoryHandle(part);
        const writer=await (await dir.getFileHandle('large-echo.wasm',{create:true})).createWritable();
        await writer.write(large);await writer.close();
        const local='/workspace/large-echo.wasm';
        const result=await call('wasm_ui_plugin__inspect',{source:local});
        if(!result.valid||!result.extism||result.bytes<=16*1024*1024) throw Error('Large WASM inspection failed');
        const big=await call('wasm_ui_plugin__install',{source:local,profile:'extism',exportName:'echo',id:'large_echo'});
        const bigTool=JSON.parse(await wasmAgentUiTools('{"action":"list"}',signal)).find(e=>e.name==='wasm_ui_large_echo__echo');
        if(!bigTool || await call(bigTool.name,{input:'Large WASM 測試'},bigTool.revision)!=='Large WASM 測試') throw Error('Large WASM execution failed');
        await call('wasm_ui_plugin__uninstall',{id:big.id});
      },officialUrl);
      await context.unroute(officialUrl);
    }
    await context.route('https://api.github.com/repos/example/project',route=>route.fulfill({json:{default_branch:'main'},headers:{'access-control-allow-origin':'*'}}));
    await context.route('https://api.github.com/repos/example/project/git/trees/main*',route=>route.fulfill({json:{tree:[{type:'blob',path:'wit/plugin.wit'},{type:'blob',path:'web/index.html'}]},headers:{'access-control-allow-origin':'*'}}));
    const inspection=await page.evaluate(async external=>{
      const signal=new AbortController().signal;
      const invoke=async(name,source)=>JSON.parse(await wasmAgentUiTools(JSON.stringify({action:'call',name,revision:'builtin:plugin-management:1',arguments:{source}}),signal));
      const list=JSON.parse(await wasmAgentUiTools(JSON.stringify({action:'list'}),signal));
      const binary=await invoke('wasm_ui_plugin__inspect','/workspace/inspect.wasm');
      const wit=await invoke('wasm_ui_plugin__inspect','/workspace/plugin.wit');
      const repo=await invoke('wasm_ui_plugin__inspect','https://github.com/example/project');
      const remoteBinary=await invoke('wasm_ui_plugin__inspect',external+'/artifact-download');
      const remoteManifest=await invoke('wasm_ui_plugin__inspect',external+'/manifest-download');
      const manifest=await invoke('wasm_ui_plugin__inspect','/workspace/plugin.json');
      const installed=await invoke('wasm_ui_plugin__install','/workspace/plugin.json');
      await wasmAgentUiTools(JSON.stringify({action:'call',name:'wasm_ui_plugin__uninstall',revision:'builtin:plugin-management:1',arguments:{id:installed.id}}),signal);
      const remoteInstalled=await invoke('wasm_ui_plugin__install',external+'/manifest-download');
      return {names:list.map(x=>x.name),binary,wit,repo,remoteBinary,remoteManifest,manifest,installed,remoteInstalled};
    },external);
    assert(inspection.names.includes('wasm_ui_plugin__inspect'));
    assert.equal(inspection.binary.kind,'core-module');assert.equal(inspection.binary.valid,true);
    assert.equal(inspection.wit.requiredPackage,true);assert.equal(inspection.wit.invoke,true);
    assert(inspection.repo.evidence.includes('wit/plugin.wit'));
    assert.equal(inspection.remoteBinary.kind,'component');
    assert.match(inspection.remoteBinary.sha256,/^[a-f0-9]{64}$/);
    assert.equal(inspection.remoteManifest.manifestValid,true);
    assert.equal(inspection.remoteInstalled.id,'canvas_math');
    assert.equal(inspection.manifest.manifestValid,true);assert.equal(inspection.installed.id,'canvas_math');
    await page.evaluate(()=>wasmAgentUiTools(JSON.stringify({action:'call',name:'wasm_ui_plugin__uninstall',
      revision:'builtin:plugin-management:1',arguments:{id:'canvas_math'}}),new AbortController().signal));
    await page.evaluate(async url=>{
      const dir=await (await (await navigator.storage.getDirectory()).getDirectoryHandle('wasm-agent')).getDirectoryHandle('workspace');
      const manifest=await (await fetch(url+'/manifest.json')).json();
      manifest.id='unsupported';manifest.view=url+'/unsupported.html';
      const writer=await (await dir.getFileHandle('unsupported.json',{create:true})).createWritable();
      await writer.write(JSON.stringify(manifest));await writer.close();
      let error;
      try { await wasmAgentUiTools(JSON.stringify({action:'call',name:'wasm_ui_plugin__install',revision:'builtin:plugin-management:1',
        arguments:{source:'/workspace/unsupported.json'}}),new AbortController().signal); } catch(caught) { error=caught; }
      if(error?.message!=='ui.tools.protocol') throw Error('Unsupported UI was not rejected: '+error);
      const list=JSON.parse(await wasmAgentUiTools('{"action":"list"}',new AbortController().signal));
      if(list.some(item=>item.name.startsWith('wasm_ui_unsupported__'))) throw Error('Unsupported UI was registered');
    },external);
    await mark('安裝、檢查與移除已完成。接著從設定頁安裝互動式 WASM 插件。', 4400);
    const settings=async()=>{
      await page.locator('#settings-toggle').click();
      await page.getByRole('tab',{name:'擴充功能'}).click();
    };
    await settings();
    // Exercise the settings-UI install as a stranger-domain flow: the API
    // install above already granted this origin, so revoke that grant and
    // require the native confirm dialog before the manifest is fetched.
    await page.evaluate(()=>localStorage.removeItem('wasm-agent-agent-network-grants-v1'));
    page.off('dialog',grantFixture);
    let installDialog='';
    page.once('dialog',async dialog=>{installDialog=dialog.message();await dialog.accept();});
    await page.getByLabel('Manifest 網址').fill(external+'/manifest.json');
    await mark('從測試站載入插件清單，連到新來源必須先取得授權。',4400);
    await page.getByRole('button',{name:'安裝',exact:true}).click();
    await page.getByText('Canvas Math',{exact:true}).waitFor();
    assert(installDialog.includes(external),'settings UI install must ask before connecting to a stranger origin');
    await page.waitForFunction(el=>el.value==='',await page.getByLabel('Manifest 網址').elementHandle());
    await page.locator('#settings-close').click();
    await page.locator('#editor-toggle').click();
    await page.getByLabel('選擇 WASM Plugin').selectOption('canvas_math');
    const panel=page.locator('.workspace-editor-panel iframe');
    const view=page.frameLocator('.workspace-editor-panel iframe');
    assert.equal(await panel.getAttribute('sandbox'),'allow-scripts');
    await view.locator('output').getByText('42',{exact:true}).waitFor();
    const remoteFrame=page.frames().find(frame=>frame.url().startsWith(external));
    assert.equal(await remoteFrame.evaluate(()=>{
      try{void parent.document;return false;}catch{ return true; }
    }),true);
    await mark('插件在沙箱內運行，不能讀取主頁面。先展示預設計算結果。',4100);
    await view.locator('input[type=file]').setInputFiles({name:'nums.json',mimeType:'application/json',buffer:Buffer.from('[31,4]')});
    await view.locator('output').getByText('35',{exact:true}).waitFor();
    await mark('匯入含有 31 和 4 的檔案。插件計算結果為 35。',4400);
    await page.getByRole('button',{name:'關閉編輯器面板',exact:true}).click();

    const start=async text=>{
      await page.locator('#prompt').fill(text);
      await mark('透過對話操作　'+text,2600);
      await page.locator('#send').click();
    };
    const finished=async text=>{
      await page.waitForFunction(value=>document.querySelector('#history').textContent.includes(value),text);
      await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    };
    const approve=async()=>{
      const allow=page.locator('#permissions button[data-kind=allow_once]');
      await allow.waitFor();
      await mark('只授權這次呼叫，觀察右側插件和對話中的回覆。',3400);
      await allow.click();
    };

    if(process.env.OFFICIAL_EXTISM_WASM){
      await page.evaluate(async()=>wasmAgentUiTools(JSON.stringify({action:'call',name:'wasm_ui_plugin__install',
        revision:'builtin:plugin-management:1',arguments:{source:'/workspace/official-echo.json'}}),new AbortController().signal));
      await start('OFFICIAL HEADLESS');
      await approve();
      await finished('Official plugin test');
      assert.equal(await panel.count(),0,'official headless Goose tool call opens no panel');
      await page.evaluate(async()=>wasmAgentUiTools(JSON.stringify({action:'call',name:'wasm_ui_plugin__uninstall',
        revision:'builtin:plugin-management:1',arguments:{id:'official_extism'}}),new AbortController().signal));
    }

    await page.evaluate(async()=>wasmAgentUiTools(JSON.stringify({action:'call',name:'wasm_ui_plugin__install',
      revision:'builtin:plugin-management:1',arguments:{source:'/workspace/math.json'}}),new AbortController().signal));
    await start('CORE HEADLESS');
    await approve();
    await finished('Result 47');
    assert.equal(await panel.count(),0,'headless Goose tool call does not open a panel');
    await page.evaluate(async()=>wasmAgentUiTools(JSON.stringify({action:'call',name:'wasm_ui_plugin__uninstall',
      revision:'builtin:plugin-management:1',arguments:{id:'core_math'}}),new AbortController().signal));

    await start('TOOL SUM denied');
    await page.locator('#permissions button[data-kind=reject_once]').click();
    await finished('The user denied this action');
    assert.equal(await panel.count(),0,'denial never opened the tool');
    await start('TOOL SUM');
    await approve();
    await view.locator('output').getByText('47',{exact:true}).waitFor();
    await finished('{"sum":47}');

    await start('TOOL CLICK');
    await approve();
    await view.locator('output').getByText('Canvas clicked',{exact:true}).waitFor();
    await finished('{"sent":true}');
    for (const [command,label] of [['DRAG','Canvas drag'],['SCROLL','Canvas scroll 100']]) {
      await start('TOOL '+command);
      await approve();
      await view.locator('output').getByText(label,{exact:true}).waitFor();
      await finished('{"sent":true}');
    }
    await start('TOOL SNAPSHOT');
    await approve();
    await finished('Canvas preview');
    assert(snapshotSeen,'Goose forwarded the preview image to the provider');

    await mark('點擊、拖曳、滾動和畫面擷取完成。已核對模型收到影像。',4600);
    version='1.1.0';
    await settings();
    const plugin=page.locator('[data-plugin-block=canvas_math]');
    await plugin.getByRole('button',{name:'更新 manifest',exact:true}).click();
    await plugin.getByText('1.1.0',{exact:true}).waitFor();
    assert.match(await panel.getAttribute('src'),/\/v2\/index\.html/);
    await plugin.getByText('啟用',{exact:true}).click();
    await page.locator('#settings-close').click();
    await start('TOOL SUM disabled');
    await finished('Tool missing');
    assert.equal(observed.at(-1).exposed,false);

    await mark('停用後工具已從清單消失。重新載入以驗證設定。',4100);
    await mark('reload');
    await page.reload();
    await unlock();
    await mark('再次檢查版本與啟用狀態，然後讓 Agent 打開工作區檔案。',3200);
    await settings();
    await plugin.getByText('1.1.0',{exact:true}).waitFor();
    assert.equal(await plugin.getByRole('switch',{name:'啟用'}).isChecked(),false);
    await plugin.getByText('啟用',{exact:true}).click();
    await page.locator('#settings-close').click();

    await start('TOOL EDITOR');
    await approve();
    await view.locator('.cm-content').filter({hasText:'Standalone editor test'}).waitFor({timeout:30000});
    await finished('{"path":"plugin-test.md"}');
    const editor=page.frames().find(frame=>frame.url().includes('editor.html'));
    assert(editor);
    await mark('已在 CodeMirror 核對實際檔案內容，下一步移除剛安裝的插件。',4700);
    assert.equal(await editor.evaluate(()=>crossOriginIsolated),true,'trusted editor maintains SharedArrayBuffer context');

    await settings();
    page.once('dialog',dialog=>dialog.message().includes('Canvas Math')?dialog.accept():dialog.dismiss());
    await plugin.getByRole('button',{name:'移除',exact:true}).click();
    await page.getByText('Canvas Math',{exact:true}).waitFor({state:'detached'});
    await page.locator('#settings-close').click();
    await start('TOOL SUM removed');
    await finished('Tool missing');
    assert.equal(observed.at(-1).exposed,false);
    if(sqlGuiPath){
      await page.evaluate(async url=>{
        const dir=await (await (await navigator.storage.getDirectory()).getDirectoryHandle('wasm-agent')).getDirectoryHandle('workspace');
        const source=url+'/sqljs/wasm-agent-plugin.json';
        const manifest=await (await fetch(source)).json();manifest.view=new URL(manifest.view,source).href;
        const run=request=>wasmAgentUiTools(JSON.stringify(request),new AbortController().signal);
        const install=async (filename,value)=>{
          const writer=await (await dir.getFileHandle(filename,{create:true})).createWritable();
          await writer.write(JSON.stringify(value));await writer.close();
          return run({action:'call',name:'wasm_ui_plugin__install',revision:'builtin:plugin-management:1',
            arguments:{source:'/workspace/'+filename}});
        };
        const mismatch={...manifest,id:'sqlite_mismatch',tools:[{...manifest.tools[0],name:'js_missing'}]};
        try {
          await install('sqlite-mismatch.json',mismatch);
          throw Error('Manifest with an unadvertised JavaScript method was accepted');
        } catch (error) {
          if (error.message !== 'ui.tools.protocol') throw error;
        }
        const entries=JSON.parse(await run({action:'list'}));
        if (entries.some(entry=>entry.name.startsWith('wasm_ui_sqlite_mismatch__')))
          throw Error('A rejected JavaScript plugin registered tools');
        await install('sqlite-gui-plugin.json',manifest);
      },external);
      if(!await page.locator('.workspace-editor-panel').count()) await page.locator('#editor-toggle').click();
      await page.getByLabel('選擇 WASM Plugin').selectOption('sqlite_gui');
      const sqlFrame=page.frameLocator('.workspace-editor-panel iframe');
      await sqlFrame.getByRole('button',{name:'Run query'}).click();
      assert.match(await sqlFrame.locator('#result').textContent(), /"columns":\["version"\]/);
      await start('SQL GUI');
      await approve();
      await sqlFrame.locator('#result').filter({hasText:'"values":[[42]]'}).waitFor();
      await finished('Result {"results":[{"columns":["answer"],"values":[[42]]}]}');
      console.log('PASS real SQL.js WASM installed through host, called by Goose, and rendered in UI');
    }
    if(photocraftPath){
      await page.evaluate(async url=>{
        const dir=await (await (await navigator.storage.getDirectory()).getDirectoryHandle('wasm-agent')).getDirectoryHandle('workspace');
        const manifest=await (await fetch(url+'/photocraft-web-0.23.1/wasm-agent-plugin.json')).json();
        manifest.view=new URL(manifest.view,url+'/photocraft-web-0.23.1/wasm-agent-plugin.json').href;
        const writer=await (await dir.getFileHandle('photocraft-plugin.json',{create:true})).createWritable();
        await writer.write(JSON.stringify(manifest));await writer.close();
        await wasmAgentUiTools(JSON.stringify({action:'call',name:'wasm_ui_plugin__install',revision:'builtin:plugin-management:1',
          arguments:{source:'/workspace/photocraft-plugin.json'}}),new AbortController().signal);
      },external);
      if(!await page.locator('.workspace-editor-panel').count()) await page.locator('#editor-toggle').click();
      await page.getByLabel('選擇 WASM Plugin').selectOption('photocraft');
      const photoFrame=page.frameLocator('.workspace-editor-panel iframe');
      await photoFrame.locator('#photocraft_canvas').waitFor({timeout:60000});
      await photoFrame.locator('#photocraft_loading').waitFor({state:'detached',timeout:60000});
      const before=await photoFrame.locator('#photocraft_canvas').screenshot();
      await start('PHOTO CLICK');
      await approve();
      await finished('{"sent":true}');
      const after=await photoFrame.locator('#photocraft_canvas').screenshot();
      if(before.equals(after)){fs.writeFileSync('/tmp/photocraft-before.png',before);fs.writeFileSync('/tmp/photocraft-after.png',after);}
      assert.notDeepEqual(after,before,'Agent click must change the real PhotoCraft canvas');
      photoSnapshotSeen=false;
      await start('PHOTO SNAPSHOT');
      await approve();
      await page.waitForFunction(()=>!document.querySelector('#send').disabled);
      assert(photoSnapshotSeen,'Goose did not forward the PhotoCraft image to its provider');
      console.log('PASS official PhotoCraft WASM installed via plugin host and operated by Goose canvas click');
    }
    await mark('插件移除後，模型列出的可用工具也不再包含它。',4700);
    await context.close();
    console.log('PASS Core WASM, Component and WASI lifecycle, approved Goose calls, canvas capture and input, CodeMirror file open, update and removal');
  } finally {
    await browser?.close();
    for(const server of [source,tool]){server.closeAllConnections();server.close();}
    fs.rmSync(fixtureDir,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
