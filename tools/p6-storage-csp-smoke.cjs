const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const cp=require('node:child_process');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const assert=require('node:assert/strict');
const root=path.resolve(process.env.P6_DIST || 'app/dist');
const prefix=process.env.P6_PUBLIC_PATH || '/';
const csp=cp.execFileSync('python3',['tools/generate-csp.py',path.join(root,'index.html')],{encoding:'utf8'}).trim();
const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.wasm':'application/wasm','.json':'application/json','.ttf':'font/ttf'};
const server=http.createServer((req,res)=>{
  res.setHeader('Content-Security-Policy',csp);
  res.setHeader('Cross-Origin-Opener-Policy','same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
  let name; try { name=decodeURIComponent(new URL(req.url,'http://localhost').pathname); } catch {res.writeHead(400).end();return;}
  if(!name.startsWith(prefix)){res.writeHead(404).end();return;}
  const relative=name.slice(prefix.length);
  const file=path.resolve(root,relative || 'index.html');
  if(!file.startsWith(root+path.sep)){res.writeHead(403).end();return;}
  fs.readFile(file,(error,data)=>{if(error){res.writeHead(404).end();return;}res.setHeader('Content-Type',types[path.extname(file)]||'application/octet-stream');res.end(data);});
});
(async()=>{
  const fixture=JSON.parse(cp.execFileSync('cargo',['run','--quiet','--offline','-p','broker','--example','ui_fixture','--','http://127.0.0.1:18882/v1'],{encoding:'utf8'}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
  try {
    const context=await browser.newContext();
    await context.addInitScript(({vault})=>{localStorage.setItem('wasm-agent/vault/v1',vault);navigator.storage.estimate=async()=>({usage:900,quota:1000});},fixture);
    const page=await context.newPage(), errors=[];
    page.on('pageerror',error=>errors.push(String(error)));
    await page.goto(`http://127.0.0.1:${server.address().port}${prefix}?ui=html`);
    await page.locator('#key').fill(fixture.recovery);
    await page.locator('#recovery').click();
    await page.locator('#prompt').waitFor({state:'visible',timeout:30000});
    assert.equal(await page.evaluate(()=>crossOriginIsolated),true);
    assert.equal(await page.locator('.storage-warning').count(),0);
    await page.locator('#settings-toggle').click();
    assert.equal(await page.locator('.storage-estimate').count(),0);
    assert.deepEqual(errors,[]);
    console.log('PASS CSP isolation, HTML unlock, WASM worker and no speculative quota');
    await context.close();
  } finally {await browser.close();server.close();}
})().catch(error=>{console.error(error);server.close();process.exitCode=1;});
