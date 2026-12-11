// Run against an isolated Headscale DERP and a native userspace node. The
// HTTP echo service below must run on that native node's machine.
const fs = require('node:fs');
const http = require('node:http');
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const wasm = process.env.TAILSCALE_BRIDGE_WASM;
const runtime = process.env.GO_WASM_EXEC;
const key = process.env.TAILSCALE_TEST_AUTH_KEY;
const control = process.env.TAILSCALE_TEST_CONTROL;
const peer = process.env.TAILSCALE_TEST_PEER;
if (![wasm, runtime, key, control, peer].every(Boolean)) throw Error('Missing Tailscale bridge test configuration');
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
(async () => {
  const echo = http.createServer((req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
      res.writeHead(201, { 'content-type': 'application/octet-stream', 'x-test-method': req.method, 'x-test-request': req.headers['x-test'] || '' });
      res.end(Buffer.concat(chunks));
    });
  });
  await listen(echo);
  const web = http.createServer((req, res) => {
    if (req.url === '/runtime.js') { res.setHeader('Content-Type', 'text/javascript'); fs.createReadStream(runtime).pipe(res); }
    else if (req.url === '/client.wasm') { res.setHeader('Content-Type', 'application/wasm'); fs.createReadStream(wasm).pipe(res); }
    else res.end('<script src="/runtime.js"></script>');
  });
  await listen(web);
  // Local-only test isolation: the test Headscale lacks production CORS/TLS.
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE, args: ['--no-sandbox', '--ignore-certificate-errors', '--disable-web-security'] });
  try {
    const page = await browser.newPage();
    page.on('console', message => { if (process.env.TAILSCALE_TEST_VERBOSE) console.log('browser:', message.text()); });
    page.on('pageerror', error => console.error('page error:', error.message));
    await page.goto(`http://127.0.0.1:${web.address().port}`);
    const result = await page.evaluate(async ({key, control, peer, port}) => {
      const go = new Go(); const instance = await WebAssembly.instantiateStreaming(fetch('/client.wasm'), go.importObject); go.run(instance.instance);
      const ipn = newIPN({controlURL: control, authKey: key, hostname: 'bridge-e2e'});
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Tailscale login timeout')), 90000);
        ipn.run({notifyState: s => { if (s === 'NeedsLogin') setTimeout(() => ipn.login(), 0); if (s === 'Running') { clearTimeout(timer); resolve(); } }, notifyNetMap: () => {}, notifyBrowseToURL: () => {}, notifyPanicRecover: e => reject(Error(e))});
      });
      const url = `http://${peer}:${port}/`;
      let response, last;
      for (let n = 0; n < 30; n++) { try { response = await ipn.request(url, {method: 'POST', headers: [['x-test','bridge']], body: new Uint8Array([0, 127, 128, 255])}); break; } catch (e) { last = e; await new Promise(r => setTimeout(r, 1000)); } }
      if (!response) throw Error(String(last));
      const conn = await ipn.dialTCP(`${peer}:${port}`);
      const data = new TextEncoder().encode(`GET / HTTP/1.0\r\nHost: ${peer}\r\n\r\n`);
      const count = await conn.write(data); const read = await conn.read(); conn.close();
      return {status: response.status, headers: response.headers, body: Array.from(response.body), tcpWrite: count, tcp: new TextDecoder().decode(read)};
    }, {key, control, peer, port: echo.address().port});
    if (result.status !== 201 || JSON.stringify(result.body) !== '[0,127,128,255]' || !result.headers.some(h => h[0].toLowerCase() === 'x-test-request' && h[1] === 'bridge') || !result.tcp.includes('201 Created')) throw Error(`Unexpected result: ${JSON.stringify(result)}`);
    console.log(JSON.stringify({magicDNS: peer, httpPost: 'PASS', binary: 'PASS', headers: 'PASS', tcp: 'PASS'}));
  } finally { await browser.close(); web.close(); echo.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
