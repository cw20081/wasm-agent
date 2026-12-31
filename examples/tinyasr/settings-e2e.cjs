// Full wasm-agent Trunk distribution, fresh real test vault, unmodified Settings,
// real getUserMedia/MediaRecorder with synthetic OS microphone, real worker.
// Seed only model bytes in this clean OPFS workspace, not plugin settings/grants.
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict'),{createHash}=require('node:crypto'),{execFileSync}=require('node:child_process');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
const read=n=>JSON.parse(fs.readFileSync(path.join(__dirname,n))),manifest=read('manifest.json'),sample=read('manifest-en.json');
const dist=path.resolve(process.env.DIST||'app/dist-release'),assets=path.resolve(process.env.TINYASR_ASSETS),out=path.resolve(process.env.OUTPUT||'../tiny-settings-e2e');
fs.mkdirSync(out,{recursive:true});assert(fs.existsSync(path.join(dist,'index.html')),'Build full distribution first.');
const i18n=read('../../crates/ui-i18n/locales/zh-Hant.json'),seed='en-es-it-pt.tzf.gz',chosen='/workspace/models/english-test.tzf.gz';
const mic=path.join(out,'test-mic.wav');
execFileSync('ffmpeg',['-nostdin','-v','error','-y','-f','lavfi','-i',"flite=text='Please open the window and read the next sentence':voice=slt",'-af','apad=pad_dur=0.8','-ar','44100','-ac','1','-c:a','pcm_s16le',mic]);
for(const a of [...manifest.workspaceAssets,sample.workspaceAssets.find(a=>a.path===seed)]){
 const f=path.join(a.url.startsWith('https:')?assets:__dirname,a.path);assert.equal(createHash('sha256').update(fs.readFileSync(f)).digest('hex'),a.sha256);
}
const denied=[],grants=[],external=[],audioUploads=[],actual=[];
let seedReads=0;
const server=http.createServer((req,res)=>{
 const u=new URL(req.url,'http://localhost');
 if(u.pathname.includes('/audio/'))audioUploads.push(u.pathname);
 res.setHeader('Cross-Origin-Opener-Policy','same-origin');res.setHeader('Cross-Origin-Embedder-Policy','require-corp');res.setHeader('Cross-Origin-Resource-Policy','same-origin');
 if(u.pathname==='/fixture/manifest.json'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({...manifest,workspaceAssets:manifest.workspaceAssets.map(a=>({...a,url:a.path}))}));}
 if(u.pathname==='/v1/models'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({object:'list',data:[{id:'e2e'}]}));}
 let f;
 if(u.pathname==='/seed'){seedReads++;f=path.join(assets,seed);}
 else if(u.pathname.startsWith('/fixture/')){
   const a=manifest.workspaceAssets.find(a=>u.pathname==='/fixture/'+a.path);if(a)f=path.join(a.url.startsWith('https:')?assets:__dirname,a.path);
 }else{const target=path.resolve(dist,decodeURIComponent(u.pathname).slice(1)||'index.html');if(target.startsWith(dist+path.sep))f=target;}
 if(!f||!fs.existsSync(f)||!fs.statSync(f).isFile()){res.statusCode=404;return res.end();}
 res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.wasm':'application/wasm','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.webmanifest':'application/manifest+json'})[path.extname(f)]||'application/octet-stream');
 res.setHeader('Content-Length',fs.statSync(f).size);fs.createReadStream(f).pipe(res);
});
(async()=>{let browser,page;try{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox','--disable-dev-shm-usage','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--use-file-for-fake-audio-capture='+mic,'--autoplay-policy=no-user-gesture-required',...(process.env.CHROMIUM_SINGLE_PROCESS==='1'?['--single-process','--disable-gpu']:[])]});
 const ctx=await browser.newContext({locale:'zh-TW',viewport:{width:1360,height:960},deviceScaleFactor:1});page=await ctx.newPage();page.setDefaultTimeout(30000);
 await ctx.route(/^https?:\/\//,route=>{if(new URL(route.request().url()).origin!==origin){external.push(route.request().url());return route.abort();}return route.continue();});
 let grantAction='accept';
 page.on('dialog',async d=>{if(d.type()==='confirm' && d.message().includes(chosen)){(grantAction==='accept'?grants:denied).push(d.message());return grantAction==='accept'?d.accept():d.dismiss();}
   if(d.type()==='confirm'&&/TinyASR/i.test(d.message()))return d.accept();return d.dismiss();});
 const shot=n=>page.screenshot({path:path.join(out,n+'.png')});
 await page.goto(origin);await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true',null,{timeout:120000});
 if(await page.locator('#language-auth').isVisible())await page.selectOption('#language-auth','zh-Hant');
 await page.click('#create-vault');await page.click('#private-inference');await page.fill('#provider-url',origin+'/v1');await page.fill('#provider-model','e2e');await page.fill('#provider-max','2048');await page.fill('#provider-context-limit','24576');await page.check('#vault-key-only');await page.click('#provider-form button[type=submit]');await page.click('#close-recovery');await page.locator('#prompt:visible').waitFor();
 // Provide the file the owner would have put in the workspace. All subsequent grants go through the actual UI.
 await page.evaluate(async()=>{let d=await navigator.storage.getDirectory();for(const name of ['wasm-agent','workspace','models'])d=await d.getDirectoryHandle(name,{create:true});const h=await d.getFileHandle('english-test.tzf.gz',{create:true});const r=await fetch('/seed');if(!r.ok)throw Error('fixture unavailable');await r.body.pipeTo(await h.createWritable());});
 await page.click('#settings-toggle');await page.getByRole('tab',{name:i18n['ui.settings.extensions'],exact:true}).click();
 await page.getByLabel(i18n['ui.tools.manifest_url'],{exact:true}).fill(origin+'/fixture/manifest.json');
 await page.getByRole('button',{name:i18n['ui.tools.install'],exact:true}).click();
 const row=page.locator('[data-plugin-block="tinyasr"]'),launch=row.getByRole('button',{name:i18n['ui.tools.launch_settings'],exact:true});
 await launch.waitFor({timeout:90000});await launch.click();
 const launchText=row.getByRole('textbox',{name:i18n['ui.tools.launch_settings'],exact:true}),save=row.getByRole('button',{name:i18n['ui.tools.launch_save'],exact:true});
 await launchText.fill(JSON.stringify({modelPath:chosen},null,2));await launchText.scrollIntoViewIfNeeded();await shot('01-TinyASR-工作區模型路徑');
 grantAction='deny';await save.click();assert.equal(denied.length,1);await launchText.waitFor();grantAction='accept';await save.click();await launch.waitFor();
 assert.equal(grants.length,1);assert(grants[0].includes(chosen));assert.equal(grants[0].split('/workspace/').length,2);
 await launch.click();assert.equal(JSON.parse(await launchText.inputValue()).modelPath,chosen);await shot('02-TinyASR-已授權的模型');
 await page.getByRole('tab',{name:i18n['ui.settings.models'],exact:true}).click();
 await page.selectOption('#voice-stt-kind','plugin');const options=await page.locator('#voice-stt-plugin option').evaluateAll(e=>e.map(o=>({v:o.value,t:o.textContent})));const p=options.find(o=>/TinyASR/i.test(o.t));assert(p);await page.selectOption('#voice-stt-plugin',p.v);await page.fill('#voice-stt-language','en-US');await page.click('#voice-stt-save');
 await page.locator('#voice-settings').scrollIntoViewIfNeeded();await shot('03-TinyASR-語音供應商');
 await page.click('#settings-close');const micro=page.locator('.composer .voice-button:visible').first();await micro.click();
 await page.waitForTimeout(7900);await micro.click();const prompt=page.locator('#prompt:visible');await page.waitForFunction(()=>/open the window/i.test(document.querySelector('#prompt')?.value||''),null,{timeout:120000});
 actual.push(await prompt.inputValue());await shot('04-TinyASR-聊天實際轉錄');
 assert.equal(seedReads,1);assert.deepEqual(audioUploads,[]);
 const report={passed:true,language:'zh-Hant',workspaceSnapshot:chosen,grantDialogs:grants,declinedFirst:denied.length,transcript:actual,seedReads,audioUploads,blockedExternal:external};
 fs.writeFileSync(path.join(out,'settings-report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
 }catch(e){if(page){await page.screenshot({path:path.join(out,'failure.png')}).catch(()=>{});console.error((await page.locator('body').innerText().catch(()=>'' )).replace(/\b[0-9a-fA-F]{16,}\b/g,'[redacted]').slice(-1000));}console.error(e);process.exitCode=1;}
 finally{await browser?.close();server.close();}
})();
