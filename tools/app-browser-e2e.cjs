const assert = require('node:assert/strict');
const fs = require('node:fs');

function inventory(v2) {
  return `<!doctype html><html lang="zh-Hant"><meta charset="utf-8">
<title>倉庫補貨試算</title>
<style>
*{box-sizing:border-box}body{margin:0;font:16px system-ui;color:#163c36;background:#f2f5f0}
main{max-width:790px;margin:6vh auto;padding:20px}
header{display:flex;align-items:center;justify-content:space-between}
small{font-weight:bold;color:#49756a;letter-spacing:.12em}
section{padding:clamp(16px,4vw,40px);border-radius:22px;background:#113f38;color:#fff}
output{font-size:64px;display:block;font-weight:bold;color:#9fedc1}
label{display:block;margin:1rem 0}input{display:block;width:100%;accent-color:#65eebb}
button{background:#b6f7ce;border:0;padding:12px 18px;border-radius:12px;cursor:pointer;font:inherit}
aside{display:flex;gap:15px;flex-wrap:wrap;margin-top:18px}
aside div{flex:1;background:white;padding:20px;border-radius:15px}b{font-size:24px;display:block}
</style>
<main><small>北倉　／　採購計畫</small><header><h1>補貨試算</h1><button id="reset">重設</button></header>
<section>建議訂購量<output id="quantity"></output>
<label>目標庫存　<span id="target"></span> 件<input type="range" id="goal" min="100" max="500" step="10" value="200"></label>
${v2 ? '<label>安全庫存　<span id="margin"></span> 件<input type="range" id="reserve" min="0" max="100" step="10" value="20"></label>' : ''}
</section><aside><div>現有庫存<b>150 件</b></div><div>採購預算<b id="cost"></b></div></aside></main>
<script>
const el=id=>document.getElementById(id);
function calculate(){
const g=Number(el('goal').value), r=Number(el('reserve')?.value||0);
el('target').textContent=g;
if(el('margin'))el('margin').textContent=r;
const q=Math.max(0,g+r-150);
el('quantity').textContent=q+' 件';
el('cost').textContent='NT$ '+(q*25).toLocaleString('en-US');
}
document.oninput=calculate;
el('reset').onclick=()=>{el('goal').value=200;if(el('reserve'))el('reserve').value=20;calculate()};
calculate();
</script></html>`;
}

module.exports = async function ({ browser, origin, ready, fix }) {
  const page = await browser.newPage({ viewport: { width: 1366, height: 850 }, locale: 'zh-TW' });
  page.setDefaultTimeout(20000);
  const requests = [],
    errors = [],
    external = [];
  const path = 'apps/stock.html';
  const tool = (name, args) => ({
    role: 'assistant',
    tool_calls: [
      {
        index: 0,
        id: 'app' + requests.length,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
  const say = (content) => ({ role: 'assistant', content });
  const steps = [
    () => tool('load_skill', { name: 'mini-app' }),
    () => tool('write_file', { path, content: inventory(false) }),
    () => say('補貨試算已完成，單價 25 元，現有 150 件。\n\n`apps/stock.html`'),
    () => tool('read_file', { path }),
    () => tool('write_file', { path, content: inventory(true) }),
    () => say('已加入安全庫存滑桿，預設保留 20 件。\n\n`apps/stock.html`'),
    () =>
      say(
        '完成。\n\n```html\n<!DOCTYPE html><html><title>Inline</title><button onclick="this.textContent=42;wasmAgentState.save({count:42})">Test</button><script>if(wasmAgentState.load())document.querySelector("button").textContent=wasmAgentState.load().count;fetch("https://forbidden.invalid/data").catch(()=>{});</script></html>\n```',
      ),
    () => say('找不到 `apps/missing.html`，請檢查路徑。'),
  ];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (r) => {
    if (r.url().includes('forbidden.invalid')) external.push(r.url());
  });
  page.on('dialog', (d) => d.accept());
  await page.route('**/v1/chat/completions', (r) => {
    const next = steps[requests.length];
    requests.push(r.request().postDataJSON());
    if (!next) return r.abort();
    const delta = next();
    const chunk = {
      id: 'app',
      object: 'chat.completion.chunk',
      model: 'fixture',
      choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
    };
    return r.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n',
    });
  });
  await page.addInitScript((vault) => {
    if (window.top === window && !localStorage.getItem('wasm-agent/vault/v1'))
      localStorage.setItem('wasm-agent/vault/v1', vault);
  }, fix.vault);
  const unlock = async () => {
    await ready(page);
    await page.fill('#key', fix.recovery);
    await page.click('#recovery');
    await page.waitForSelector('#prompt');
  };
  const cards = page.locator('#history .app-card');
  const frame = page.frameLocator('.app-window iframe');
  const open = async (i) => cards.nth(i).locator('button').click();
  const close = async () => page.click('.app-close');
  const save = async (name) => {
    await page.click('.app-save');
    await page.fill('.save-version input[name=versionName]', name);
    await page.locator('.save-version details').waitFor();
    assert(!(await page.locator('.save-version pre').textContent()).includes('private-input'));
    await page.click('.save-version button[type=submit]');
    await page.locator('.app-window [role=status]').filter({ hasText: '已儲存' }).waitFor();
  };
  const resume = async (name) => {
    await page.fill('.app-sheet input[type=search]', name);
    await page.click('.resume-version');
  };
  const approve = async () => page.click('#permissions button[data-kind=allow_once]');
  const value = async (q) => {
    await frame.locator('#quantity').waitFor();
    assert.equal(await frame.locator('#quantity').innerText(), q + ' 件');
  };
  try {
    await page.goto(origin);
    await unlock();
    await page.click('.app-start');
    const fields=page.locator('.project-planner textarea:visible');
    await fields.first().fill('計算總數');
    await fields.last().fill('輸入\n計算\n顯示結果');
    assert.equal(await page.locator('.project-flow li').count(),3);
    await page.click('.project-planner button[type=submit]');

    assert((await page.inputValue('#prompt')).includes('網頁'));
    await page.fill('#prompt', '幫我做北倉補貨試算網頁，用滑桿調整目標庫存。現有 150 件，單價 25 元。');
    await page.click('#send');
    await approve();
    await open(0);
    await value(50);
    assert(JSON.stringify(requests[1].messages).includes('apps/<slug>.html'));
    assert.equal(await cards.count(), 1);
    assert.equal(await page.locator('.app-window iframe').getAttribute('sandbox'), 'allow-scripts');
    assert.equal(
      await frame.locator('body').evaluate(() => {
        try {
          return parent.document.title;
        } catch {
          return 'blocked';
        }
      }),
      'blocked',
    );
    await frame.locator('#goal').press('ArrowRight');
    await value(60);
    await page.click('.app-actions button:first-child');
    assert.match(await page.innerText('.app-window pre'), /calculate/);
    await page.click('.app-actions button:first-child');
    await value(60);
    await frame.locator('body').evaluate((body) => {
      for (const type of ['password', 'text', 'hidden', 'email']) {
        const input = document.createElement('input');
        input.type = type;
        input.value = 'private-input';
        body.append(input);
      }
    });
    await save('北倉 · 初版');
    await page.click('.app-revise');
    const draft = await page.inputValue('#prompt');
    assert(draft.includes(path));
    await page.fill('#prompt', draft + '加入安全庫存滑桿，預設 20 件。');
    await page.click('#send');
    await approve();
    await open(1);
    await value(70);
    await frame.locator('#reserve').press('End');
    await value(150);
    assert.equal(await frame.locator('#cost').innerText(), 'NT$ 3,750');
    await save('北倉 · 旺季');
    await page.click('.app-restart');
    await frame.getByText('70 件', { exact: true }).waitFor();
    const download = page.waitForEvent('download');
    await page.click('.app-actions button:nth-child(3)');
    const file = await download;
    assert.equal(file.suggestedFilename(), 'stock.html');
    assert.equal(fs.readFileSync(await file.path(), 'utf8'), inventory(true));
    await close();
    console.log(
      'PASS skill, two approved workspace writes, live controls, source, revise, reload and download',
    );
    await page.reload();
    await unlock();
    await page.click('#local-sessions .shelf-open');
    await resume('初版');
    await value(60);
    assert.equal(await frame.locator('#reserve').count(), 0);
    await close();
    await resume('旺季');
    await value(150);
    assert.equal(await frame.locator('#cost').innerText(), 'NT$ 3,750');
    await close();
    await page.click('.sheet-close');
    assert.equal(requests.length, 6);
    console.log('PASS encrypted versions after reload, restored both scenarios without inference');
    await page.setViewportSize({ width: 390, height: 780 });
    await open(0);
    await value(70);
    assert(await page.locator('.app-window').evaluate((el) => el.scrollWidth <= el.clientWidth));
    await frame.locator('#goal').press('Home');
    await value(0);
    await frame.locator('#reset').click();
    await value(70);
    await close();
    await page.fill('#prompt', '回傳完整 HTML');
    await page.click('#send');
    await open(2);
    await frame.locator('button').click();
    assert.equal(await frame.locator('button').innerText(), '42');
    assert.deepEqual(external, []);
    await save('計數器');
    await close();
    await page.fill('#prompt', '開啟不存在的檔案');
    await page.click('#send');
    await open(3);
    await page.locator('.app-window [role=alert]').waitFor();
    assert.equal(await page.locator('.app-window iframe').count(), 0);
    await close();
    await page.reload();
    await unlock();
    await page.setViewportSize({ width: 1366, height: 850 });
    await page.click('#local-sessions .shelf-open');
    await resume('計數器');
    assert.equal(await frame.locator('button').innerText(), '42');
    await close();
    await page.click('.remove-version');
    await page.locator('.resume-version').waitFor({ state: 'detached' });
    await page.fill('.app-sheet input[type=search]', '');
    assert.equal(await page.locator('.resume-version').count(), 2);
    const sealed = await page.evaluate(async () => {
      let dir = await navigator.storage.getDirectory();
      for (const part of ['wasm-agent', 'app-shelf']) dir = await dir.getDirectoryHandle(part);
      const records = [];
      for await (const file of dir.values()) records.push(await (await file.getFile()).text());
      return records;
    });
    assert.equal(sealed.length, 2);
    for (const record of sealed) assert(!/北倉|calculate|stock.html|private-input/.test(record));
    console.log('PASS custom state, deletion, private input exclusion and encrypted storage');
    assert.equal(requests.length, 8);
    assert.deepEqual(errors, []);
    console.log('PASS persisted current version, mobile, inline execution, blocked fetch, missing file');
  } catch (e) {
    if (process.env.APP_SCREENSHOT) await page.screenshot({ path: process.env.APP_SCREENSHOT });
    console.error('Requests', requests.length, errors, (await page.innerText('body')).slice(-700));
    throw e;
  } finally {
    await page.close();
  }
};
