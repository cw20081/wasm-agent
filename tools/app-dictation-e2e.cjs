// Run with NODE_PATH pointing to Playwright and CHROMIUM_EXECUTABLE if needed.
// Real release UI, Worker, recording and WAV upload. Only loopback STT and
// the streaming model are doubles. No app files or UI are supplied by the test.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const dist = path.resolve(process.env.DIST || 'app/dist-release');
const output = path.resolve(process.env.OUTPUT || '../dictation-e2e');
fs.mkdirSync(output, { recursive: true });

const request = '建立三章 TOEIC 與 IELTS 練習 App，含聽力、跟讀、對話糾錯。';
const transcript = 'Use TTS. Score text matches only. Do not infer pronunciation from STT.';
const messages = [], uploads = [], errors = [];
const json = (res, body) => res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify(body));
const types = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.wasm':'application/wasm',
  '.json':'application/json','.webmanifest':'application/manifest+json','.svg':'image/svg+xml','.png':'image/png'};
async function serve(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (url.pathname === '/v1/audio/transcriptions') {
      const form = await new Response(body, {headers:{'Content-Type':req.headers['content-type']}}).formData();
      const wav = Buffer.from(await form.get('file').arrayBuffer());
      assert.equal(wav.toString('ascii',0,4), 'RIFF');
      assert.equal(wav.readUInt32LE(24),16000);
      assert(wav.length > 1000);
      assert.equal(form.get('model'), 'mock-stt');
      uploads.push(res); // Hold until the user has tried Enter or Cancel.
      return;
    }
    assert.equal(url.pathname, '/v1/chat/completions');
    const payload = JSON.parse(body);
    assert.equal(payload.model, 'mock-designer');
    const text = payload.messages.at(-1).content;
    messages.push(text);
    console.log('Mock HTTP model received', JSON.stringify({designer:text.includes('Destination: app/'),
      request:text.includes(request), transcript:text.includes(transcript)}));
    const delta = {role:'assistant',content:'Mock response. No app files were written.'};
    const chunk = {id:'mock',object:'chat.completion.chunk',model:payload.model,choices:[{index:0,delta,finish_reason:'stop'}]};
    return res.writeHead(200,{'Content-Type':'text/event-stream'}).end('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n');
  }
  if (url.pathname === '/v1/models') return json(res,{object:'list',data:[{id:'mock-designer',object:'model'}]});
  const file = path.resolve(dist, '.' + (url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)));
  if (!file.startsWith(dist + path.sep) || !fs.statSync(file,{throwIfNoEntry:false})?.isFile())
    return res.writeHead(404).end();
  res.writeHead(200,{'Content-Type':types[path.extname(file)] || 'application/octet-stream',
    'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp',
    'Cross-Origin-Resource-Policy':'same-origin'});
  fs.createReadStream(file).pipe(res);
}
const server = http.createServer((req,res)=>serve(req,res).catch(e=>{
  errors.push(e.message); console.error(e); res.writeHead(500).end();
}));
(async()=>{
  assert(fs.existsSync(path.join(dist,'version.json')), 'Run trunk build --release --dist ./dist-release in app first');
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin = 'http://127.0.0.1:'+server.address().port;
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',
      ...(process.env.MIC_WAV ? ['--use-file-for-fake-audio-capture='+path.resolve(process.env.MIC_WAV)] : [])]});
  try {
    const page = await browser.newPage({locale:'zh-TW',viewport:{width:1360,height:900}});
    page.setDefaultTimeout(30000);
    page.on('pageerror',e=>errors.push(e.message));
    const prompt = page.locator('#prompt:visible'), send = page.locator('#send:visible');
    const mic = page.locator('.composer .voice-button:visible').first();
    const shot = async name=>{
      await page.screenshot({path:path.join(output,name+'.png')});
      if (process.env.E2E_HOLD_MS) await page.waitForTimeout(Number(process.env.E2E_HOLD_MS));
    };
    await page.goto(origin);
    await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
    console.log('WASM ready', await page.locator('meta[name=wasm-agent-version]').getAttribute('content'));
    await page.click('#create-vault');
    await page.click('#private-inference');
    await page.fill('#provider-url',origin+'/v1');
    await page.fill('#provider-model','mock-designer');
    await page.fill('#provider-context-limit','24576');
    await page.check('#vault-key-only');
    await page.click('#provider-form button[type=submit]');
    await page.click('#close-recovery');
    await prompt.waitFor();
    await page.locator('#mode:enabled').waitFor();
    await page.click('#settings-toggle');
    await page.selectOption('#voice-stt-kind','remote');
    await page.fill('#voice-stt-endpoint',origin+'/v1/audio/transcriptions');
    await page.fill('#voice-stt-model','mock-stt');
    await page.fill('#voice-stt-language','en-US');
    await page.click('#voice-stt-save');
    await page.locator('#voice-settings fieldset').first().locator('[role=status]').waitFor();
    await page.click('#settings-close');
    await prompt.fill('/skill mini-app');
    await send.click();
    await page.locator('.design-composer #prompt:enabled').waitFor();
    await prompt.fill(request);
    await shot('01-designer');
    const record = async()=>{
      const n = uploads.length;
      await mic.click();
      await page.waitForTimeout(1050);
      const disabled = await send.isDisabled();
      await mic.click();
      for(let i=0;i<200 && uploads.length===n;i++) await page.waitForTimeout(50);
      assert.equal(uploads.length,n+1,'one STT upload');
      return disabled;
    };
    const recordingDisabled = await record();
    const processingDisabled = await send.isDisabled();
    await shot('02-awaiting-transcript');
    await prompt.press('Enter');
    // The pending network response is controlled by this test, not a clock.
    await page.waitForTimeout(600);
    assert.equal(await page.locator('.design-request').count(),0,'Enter created a Designer request before STT finished');
    await shot('03-enter');
    console.log(JSON.stringify({recordingDisabled,processingDisabled,modelCallsBeforeSTT:messages.length,
      submitted:await page.locator('.design-request').allTextContents()}));
    json(uploads[0],{text:transcript});
    assert.equal(messages.length,0,'Enter submitted an incomplete request before STT finished');
    assert(recordingDisabled && processingDisabled,'Send must stay disabled throughout dictation');
    await page.waitForFunction(t=>document.querySelector('#prompt').value===t,request+' '+transcript);
    await shot('04-review');
    assert.equal(messages.length,0,'STT completion must not auto-submit');
    await send.click();
    // This fixture intentionally returns text without writing APP.md; the
    // correct terminal state is a diagnosed incomplete build, never a fake
    // successful design reply. We still exercise the actual dictation/send.
    await page.locator('.design-log [role=alert]').waitFor();
    assert.equal(await page.locator('.design-reply').count(),0,'no manifest must not become a completed build');
    await send.waitFor({state:'visible'});
    assert.equal(messages.length,1);
    assert(messages[0].includes('Destination: app/') && messages[0].includes(request+' '+transcript));
    await shot('05-complete-request');
    await page.click('.design-back');
    await page.locator('.app-designer').waitFor({state:'detached'});
    await prompt.fill('/skill mini-app '+request);
    assert(await record());
    await prompt.press('Enter');
    assert(await send.isDisabled());
    await mic.click(); // cancel processing
    await page.locator('#send:enabled').waitFor();
    json(uploads[1],{text:transcript});
    await page.waitForTimeout(400);
    assert.equal(await prompt.inputValue(),'/skill mini-app '+request);
    assert.equal(await page.locator('.app-designer').count(),0);
    assert.equal(messages.length,1);
    assert.deepEqual(errors,[]);
    await shot('06-cancel');
    console.log('PASS Designer and ordinary chat dictation, manual send, cancel and late response');
  } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{
  server.close(); server.closeAllConnections();
});
