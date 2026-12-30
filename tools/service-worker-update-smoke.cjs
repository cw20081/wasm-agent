const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const http = require('node:http');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const {serviceWorkerFixture}=require('./service-worker-fixture.cjs');
const pwa = fs.readFileSync('app/js/pwa.js', 'utf8');
let version = 'old';
const server = http.createServer(async (req,res) => {
  res.setHeader('Cache-Control','no-store');
  if (req.url === '/service-worker.js') {
    res.setHeader('Content-Type','application/javascript');
    return res.end(await serviceWorkerFixture({version,assets:['./index.html','./app.js','./pwa.js'],stub:true}));
  }
  if (req.url === '/pwa/background.js') { res.setHeader('Content-Type','application/javascript'); return res.end('export function installBackground() {}'); }
  if (req.url === '/pwa.js') { res.setHeader('Content-Type','application/javascript'); return res.end(pwa); }
  if (req.url === '/app.js') { res.setHeader('Content-Type','application/javascript'); return res.end(`document.body.dataset.version=${JSON.stringify(version)}`); }
  res.setHeader('Content-Type','text/html');
  res.end('<html data-ui="html"><body><section id="auth"></section><script src="/app.js"></script><script src="/pwa.js"></script></body></html>');
});
(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox']});
  const url=`http://127.0.0.1:${server.address().port}/`;
  try {
    let context=await browser.newContext(), page=await context.newPage();
    await page.goto(url);
    await page.evaluate(()=>navigator.serviceWorker.ready);
    await page.waitForFunction(()=>navigator.serviceWorker.controller && document.body.dataset.version==='old');
    assert.equal(await page.locator('body').getAttribute('data-version'),'old');
    assert.equal(await page.locator('.pwa-update-notice').count(),0);
    await page.locator('#auth').evaluate(el=>el.remove());
    version='new';
    await page.evaluate(async()=>{const reg=await navigator.serviceWorker.getRegistration();await reg.update();});
    await page.waitForFunction(()=>document.body.dataset.version==='new',null,{timeout:15000});
    assert.equal(await page.locator('.pwa-update-notice').count(),0);
    await context.close();
    version='old'; context=await browser.newContext(); page=await context.newPage();
    await page.goto(url); await page.evaluate(()=>navigator.serviceWorker.ready); await page.waitForFunction(()=>navigator.serviceWorker.controller && document.body.dataset.version==='old');
    await page.locator('#auth').evaluate(el=>el.hidden=true);
    version='new';
    await page.evaluate(async()=>{const reg=await navigator.serviceWorker.getRegistration();await reg.update();});
    await page.locator('.pwa-update-notice').waitFor();
    assert.equal(await page.locator('body').getAttribute('data-version'),'old');
    await page.locator('.pwa-update-notice button').click();
    await page.waitForFunction(()=>document.body.dataset.version==='new');
    console.log('PASS first claim is silent, updates reload before mount and preserve mounted pages');
    await context.close();
  } finally { await browser.close(); server.closeAllConnections(); server.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
