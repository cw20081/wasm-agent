const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const cp = require('node:child_process');
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const dist = path.resolve(process.env.SESSION_DIST || '/tmp/wasm-agent-session-fix');
const server = http.createServer((req, res) => {
  const name = decodeURIComponent(new URL(req.url, 'http://localhost').pathname.replace(/^\/local\/wasm-agent\//, '')) || 'index.html';
  const file = path.resolve(dist, name);
  if (!file.startsWith(dist + path.sep) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  res.setHeader('Content-Type', file.endsWith('.wasm') ? 'application/wasm' : file.endsWith('.js') ? 'text/javascript' : file.endsWith('.html') ? 'text/html' : 'application/octet-stream');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.end(fs.readFileSync(file));
});
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const fixture = JSON.parse(cp.execFileSync('cargo', ['run', '--quiet', '--offline', '-p', 'broker', '--example', 'ui_fixture', '--', origin + '/v1'], { encoding: 'utf8' }));
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE, args: ['--no-sandbox'] });
    const page = await browser.newPage({ serviceWorkers: 'block' });
    await page.goto(origin + '/local/wasm-agent/');
    await page.waitForFunction(() => document.documentElement.dataset.clientReady === 'true');
    await page.evaluate(v => localStorage.setItem('wasm-agent/vault/v1', v), fixture.vault);
    const execute = async action => page.evaluate(async ({ recovery, action }) => {
      const module = await import('./runtime/browser_client.js'); await module.default();
      const c = await module.AcpClient.unlockRecoveryLocal(recovery);
      const request = async (method, params) => JSON.parse(await c.request(method, JSON.stringify(params)));
      let result;
      if (action === 'delete') {
        const first = JSON.parse(c.state()).active;
        const second = (await request('session/new', { backend: 'local', cwd: '/workspace', mcpServers: [] })).sessionId;
        await request('_wasm_agent/session/delete', { sessionId: first });
        if (JSON.parse(c.state()).active !== second) throw Error('deleting another session changed selection');
        await request('_wasm_agent/session/delete', { sessionId: second });
        result = { deleted: second, active: JSON.parse(c.state()).active };
      } else result = JSON.parse(c.state());
      await c.close(); c.free(); return result;
    }, { recovery: fixture.recovery, action });
    const deleted = await execute('delete');
    assert.notEqual(deleted.active, deleted.deleted);
    await page.reload();
    const reopened = await execute('reopen');
    assert.equal(reopened.active, deleted.active);
    console.log('PASS delete active/inactive local sessions, reload, unlock and restore replacement');
    const staleFixture = JSON.parse(cp.execFileSync('cargo', ['run', '--quiet', '--offline', '-p', 'broker', '--example', 'ui_fixture', '--', origin + '/v1', 'model', '--stale-session'], { encoding: 'utf8' }));
    const stalePage = await browser.newPage({ serviceWorkers: 'block' });
    await stalePage.goto(origin + '/local/wasm-agent/');
    await stalePage.waitForFunction(() => document.documentElement.dataset.clientReady === 'true');
    await stalePage.evaluate(v => localStorage.setItem('wasm-agent/vault/v1', v), staleFixture.vault);
    const unlockStale = () => stalePage.evaluate(async recovery => {
      const module = await import('./runtime/browser_client.js'); await module.default();
      const c = await module.AcpClient.unlockRecoveryLocal(recovery);
      const active = JSON.parse(c.state()).active;
      await c.close(); c.free(); return active;
    }, staleFixture.recovery);
    const recovered = await unlockStale();
    assert(recovered && recovered !== 'local:deleted-session');
    await stalePage.reload();
    assert.equal(await unlockStale(), recovered, 'recovery persists the replacement');
    console.log('PASS previously saved deleted session is recovered and stays fixed after reload');
  } finally { if (browser) await browser.close(); server.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
