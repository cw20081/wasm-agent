// Exercise the generated worker under a Pages-style subdirectory where
// dotfiles are unavailable, using an actual browser and the production builder.
const {spawnSync} = require('node:child_process');
const {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync} = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');

const root = mkdtempSync(path.join(os.tmpdir(), 'pwa-pages-'));
mkdirSync(path.join(root, 'runtime'));
mkdirSync(path.join(root, 'pwa'));
writeFileSync(path.join(root, 'runtime/.gitkeep'), '');
writeFileSync(path.join(root, 'pwa/background.js'), 'export function installBackground() {}');
writeFileSync(path.join(root, 'pwa/plugin-web-gateway.js'), readFileSync('app/pwa/plugin-web-gateway.js'));
writeFileSync(path.join(root, 'index.html'), `<!doctype html><html><head></head><body>pending
<script>navigator.serviceWorker.register('./service-worker.js').then(()=>navigator.serviceWorker.ready)
.then(r=>document.body.textContent='READY:'+new URL(r.scope).pathname)
.catch(e=>document.body.textContent='ERROR:'+e.message)</script></body></html>`);
const build = spawnSync('python3', ['tools/build-pwa.py'], {env:{...process.env, TRUNK_STAGING_DIR:root}, encoding:'utf8'});
assert.equal(build.status, 0, build.stderr);
assert(!readFileSync(path.join(root, 'service-worker.js'), 'utf8').includes('runtime/.gitkeep'));
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (!pathname.startsWith('/wasm-agent/') || pathname.split('/').some(p=>p.startsWith('.'))) { res.writeHead(404); return res.end(); }
  const file = path.join(root, pathname.slice('/wasm-agent/'.length) || 'index.html');
  try { res.setHeader('Content-Type', file.endsWith('.js') ? 'application/javascript' : 'text/html'); res.end(readFileSync(file)); }
  catch { res.writeHead(404); res.end(); }
});
(async()=>{
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox']});
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/wasm-agent/`);
    await page.waitForFunction(() => document.body.textContent.startsWith('READY:'), {timeout:15000});
    assert.equal(await page.locator('body').innerText(), 'READY:/wasm-agent/');
    console.log('PASS: generated service worker installs under /wasm-agent/ when dotfiles return 404');
  } finally { await browser.close(); server.close(); rmSync(root, {recursive:true, force:true}); }
})().catch(error => { console.error(error); process.exitCode=1; server.close(); rmSync(root, {recursive:true, force:true}); });
