const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Only the model stream is simulated. The Agent, file tools, approval UI,
// sandbox, run snapshots and session navigation use the production build.
function project(version) {
  const title = version === 3 ? '雙路電源規劃' : version === 4 ? '單路檢查' : '電源預算';
  const steps = [
    { kind: 'ui', label: '調整負載功率' },
    { kind: 'script', label: '計算剩餘功率' },
  ];
  if (version >= 2)
    steps.push(
      { kind: 'condition', label: '是否超過 80 W？', branches: { 是: 4, 否: 5 } },
      { kind: 'sub-agent', label: '按需委派風險審查', action: 'review' },
    );
  steps.push({ kind: 'result', label: '顯示剩餘容量' });
  const action = version >= 2 ? ['~~~actions', '{"review":{"skill":"delegation"}}', '~~~'] : [];
  const entry = [
    '# ' + title,
    '- [x] 試算 100 W 的供電餘裕',
    '~~~flow',
    JSON.stringify(steps),
    '~~~',
    ...action,
    '{{include index.html}}',
    '{{include theme.css}}',
    '{{include main.js}}',
  ].join('\n');
  const html =
    '<!doctype html><html lang="zh-Hant"><body><main><small>硬體設計　 /　 100 W</small><h1>' +
    title +
    '</h1><section>剩餘功率<output></output><div><i></i></div></section><label for="power">' +
    (version === 3 ? '第一路' : '負載') +
    '功率</label><b></b><input type="range" id="power" min="0" max="100" value="60">' +
    (version === 3 ? '<p>第二路預留 10 W</p>' : '') +
    (version >= 2
      ? '<aside hidden>負載超過 80 W，請檢查安全餘裕。<button>委派審查</button></aside>'
      : '') +
    '</main></body></html>';
  const css =
    '*{box-sizing:border-box}body{background:#f2f5f1;color:#143e37;font:16px system-ui;margin:0}main{max-width:620px;margin:auto;padding:clamp(16px,5vw,52px)}small{color:#387163;font-weight:600}h1{font-size:1.75rem;margin:8px 0 20px}section{padding:24px;background:#123e39;color:#e0f3ea;border-radius:19px;margin-bottom:24px}output{display:block;font-size:3.2rem;font-weight:650;color:#acffca;margin-bottom:14px}section div{background:#315f57;border-radius:6px}i{display:block;height:8px;border-radius:6px;background:#8ce6b4}b,button{float:right}input{width:100%;accent-color:#147559;margin:18px 0}aside{background:#ffebc9;color:#773d00;padding:18px;border-radius:12px;line-height:2;display:flow-root}aside[hidden]{display:none}button{color:white;background:#6b4200;border:0;border-radius:9px;padding:8px 12px;cursor:pointer}';
  const js = `const state=wasmAgentState.load(), el=s=>document.querySelector(s), input=el('input');
 if(state) input.value=${version === 3 ? 'state.channels[0]' : 'state.watts'};
 function render(){
   const watts=Number(input.value), available=${version === 3 ? 90 : 100}-watts;
   el('b').textContent=watts+' W';el('output').textContent=available+' W';
   el('i').style.width=Math.max(0,available)+'%';
   if(el('aside'))el('aside').hidden=watts<=80;
 }
 input.oninput=()=>{render();wasmAgentState.save(${version === 3 ? '{channels:[Number(input.value),10]}' : '{watts:Number(input.value)}'})};
 if(el('button'))el('button').onclick=async()=>{try{el('aside').textContent=await wasmAgentApp.run('review','請檢查負載達 '+input.value+' W 時的供電風險。')}catch{el('button').textContent='重新審查'}};
 render();`;
  return { 'index.html': html, 'theme.css': css, 'main.js': js, 'APP.md': entry };
}

module.exports = async ({ chromium, origin, ready, fix }) => {
  const dir = process.env.DESIGN_VIDEO;
  if (dir) fs.mkdirSync(dir, { recursive: true });
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_EXECUTABLE,
    args: ['--no-sandbox'],
  });
  const viewport = { width: 1440, height: 900 };
  const video = require('./e2e-video.cjs').recording('design', viewport);
  const context = await browser.newContext({
    locale: 'zh-TW',
    viewport,
    recordVideo: dir ? { dir, size: viewport } : video.options.recordVideo,
  });
  const page = await context.newPage();
  const start = Date.now();
  await video.mark(page, 'start');
  const mark = async (name) => {
    if (!dir) return video.mark(page, name, 4800);
    await page.waitForTimeout(600);
    console.log('MARK', name, (Date.now() - start) / 1000);
    await page.screenshot({ path: path.join(dir, name + '.png') });
    await page.waitForTimeout(name === '07-flow' ? 10500 : 6800);
  };
  const errors = [],
    destinations = [];
  let injectOutputLimit=false, limitedRequests=0, mixedRevision=false, mixedObserved=false, mixedSent=0;
  const progress='我會先更新畫面，再檢查電源規劃。';
  let version = 0,
    cursor = 0;
  page.setDefaultTimeout(process.env.E2E_VIDEO_DIR ? 75000 : 32000);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  let recovery=fix?.recovery;
  if (!fix) await page.addInitScript(()=>{
    addEventListener('DOMContentLoaded',()=>{
      const style=document.createElement('style');
      style.textContent='#new-recovery{visibility:hidden!important}#key{-webkit-text-security:disc!important}';
      document.head.append(style);
    },{once:true});
  });
  if (fix) await page.addInitScript((v) => {
    if (top === window && !localStorage.getItem('wasm-agent/vault/v1'))
      localStorage.setItem('wasm-agent/vault/v1', v);
  }, fix.vault);
  await page.route('**/v1/chat/completions', async (route) => {
    const body = route.request().postDataJSON();
    if (injectOutputLimit) {
      limitedRequests++;
      assert.match(JSON.stringify(body.messages.at(-1)),/TOEIC.*IELTS/);
      return route.fulfill({contentType:'text/event-stream',body:fs.readFileSync(
        path.join(__dirname,'../crates/agent/tests/fixtures/openai-reasoning-length.sse'),'utf8')});
    }
    if (mixedRevision && cursor>0 && body.messages.some(m=>m.role==='assistant' && JSON.stringify(m.content??'').includes(progress))) mixedObserved=true;
    if (!cursor) {
      const text = JSON.stringify(body.messages);
      const dest = [...text.matchAll(/Destination: (app\/[a-f0-9-]+\/APP\.md)/g)].at(-1)?.[1];
      if (!dest || !text.includes('mini-app') || version >= 4) {
        errors.push('Missing design destination');
        return route.abort();
      }
      destinations.push(dest);
      version++;
      const turn = JSON.stringify(body.messages.at(-1));
      if (version === 3) {
        assert(!turn.includes('box-sizing:border-box') && !turn.includes('state.watts'));
        assert(turn.includes('App index:') && turn.includes('main.js'));
        const index = JSON.parse(
          body.messages.at(-1).content.split('App index: ').at(-1).split('\n')[0],
        );
        assert.equal(index.steps.find((step) => step.id === 2).kind, 'script');
        assert.equal(index.focus, 2);
      }
    }
    const files = Object.entries(project(version)).filter(
      ([name]) => version === 1 || name !== 'theme.css',
    );
    if (version === 3) files.unshift(['main.js']);
    if (version === 3 && cursor === 1) assert.match(JSON.stringify(body.messages.at(-1)), /state.watts/);
    const file = files[cursor++];
    const delta = file
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'design' + version + cursor,
              type: 'function',
              function: {
                name: file.length === 1 ? 'read_file' : 'write_file',
                arguments: JSON.stringify({
                  path: destinations.at(-1).replace('APP.md', file[0]),
                  content: file[1],
                }),
              },
            },
          ],
        }
      : {
          role: 'assistant',
          content: [
            '可以拖動滑桿，查看還剩多少功率。',
            '已加上負載警示。超過 80 W 時，可以委派子代理審查。',
            '新版已將兩路功率分開記錄。第二路預留 10 W。',
            '已改回單路負載。',
          ][version - 1],
        };
    if (mixedRevision && file && cursor===1) mixedSent++;
    const progressChunk=mixedRevision && file && cursor===1
      ? 'data: '+JSON.stringify({choices:[{index:0,delta:{role:'assistant',content:progress},finish_reason:null}]})+'\n\n' : '';
    if (!file) cursor = 0;
    const chunk = { choices: [{ index: 0, delta, finish_reason: file ? 'tool_calls' : 'stop' }] };
    return route.fulfill({
      contentType: 'text/event-stream',
      body: progressChunk + 'data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n',
    });
  });
  const unlock = async (page) => {
    await ready(page);
    if (!recovery) {
      await page.click('#create-vault'); await page.click('#private-inference');
      await page.fill('#provider-url',new URL('/v1',origin).href);
      await page.fill('#provider-model','designer-replay');
      await page.fill('#provider-max','4096'); await page.fill('#provider-context-limit','24576');
      await page.check('#vault-key-only'); await page.click('#provider-form button[type=submit]');
      await page.waitForFunction(()=>Boolean(document.querySelector('#new-recovery')?.textContent.trim()));
      recovery=(await page.locator('#new-recovery').textContent()).trim();
      assert(recovery);
      await page.click('#close-recovery');
    } else {
      await page.fill('#key',recovery);
      await page.click('#recovery');
    }
    await page.waitForSelector('#workspace:visible');
  };
  const preview = page.frameLocator('.design-canvas iframe').frameLocator('iframe[data-preview-guest]');
  const active = page.frameLocator('.app-run iframe').frameLocator('iframe[data-preview-guest]');
  const message = page.locator('.design-discussion textarea:visible');
  async function revise(request, stage) {
    if (dir) await message.pressSequentially(request, { delay: 75 });
    else await message.fill(request);
    await mark(stage + '-request');
    await page.click('.design-send');
    const reply = page.locator('.design-reply').last();
    const end = Date.now() + (process.env.E2E_VIDEO_DIR ? 180000 : 65000);
    while (Date.now() < end) {
      const permission = page.locator('#permissions button[data-kind=allow_once]');
      if (await permission.isVisible()) await permission.click();
      if (await page.locator('.design-log [role=alert]').count())
        throw Error(await page.innerText('.design-log'));
      if ((await reply.isVisible()) && !(await message.isDisabled())) break;
      await page.waitForTimeout(120);
    }
    await reply.waitFor();
    await page.waitForSelector('.design-launch:enabled');
    assert.doesNotMatch(await page.innerText('.app-designer'), /\.html|\.js|\.css|APP\.md|工作台/);
    // Real write_file notifications from the WASM agent, attached to the
    // current build (not a plan declaration). Detail and arguments are folded.
    const panel=page.locator('.design-request').last().locator('xpath=following-sibling::*[1]');
    assert.match(await panel.locator(':scope > summary').innerText(),/工具與思考紀錄/);
    assert.equal(await panel.evaluate(el=>el.open),false);
    await panel.locator(':scope > summary').click();
    const write=panel.locator('details[data-id="design'+version+'1"]');
    await write.waitFor(); assert.equal(await write.evaluate(el=>el.open),false);
    assert.match(await write.locator('summary').innerText(),/完成/);
    await write.locator('summary').click();
    assert.match(await write.locator('pre').innerText(),/write_file|read_file/);
    await write.locator('summary').click(); await panel.locator(':scope > summary').click();
  }
  try {
    await page.goto(origin);
    await unlock(page);
    await page.locator('#prompt').waitFor();
    if (dir) fs.writeFileSync(path.join(dir,'video-safe-start.json'),JSON.stringify({seconds:(Date.now()-start)/1000+1}));
    if (process.env.APP_DESIGN_TRACE_TEST) {
      await page.click('#settings-toggle');
      await page.getByRole('tab',{name:'應用程式',exact:true}).click();
      await page.locator('label[for=debug-enabled]').click();
      await page.waitForFunction(()=>document.querySelector('#debug-enabled').checked);
      await page.click('#debug-level'); await page.getByRole('option',{name:/Trace/}).click();
      await page.waitForFunction(()=>document.querySelector('#debug-level').value.includes('Trace'));
      await page.click('#settings-close');
    }
    assert.equal(await page.locator('.project-create,.app-start').count(), 0);
    await page.click('#new-session');
    await mark('01-choices');
    await page.click('.session-ordinary');
    await page.waitForSelector('#prompt');
    await page.click('#local-sessions .shelf-open');
    await mark('02-library');
    await page.click('.project-create');
    await message.waitFor();
    await revise('幫我做一個 100 W 電源預算工具。用滑桿調整負載，顯示剩餘功率。', '03');
    await preview.getByText('40 W', { exact: true }).waitFor();
    assert.equal(await page.locator('.pwa-update-notice').count(), 0);
    assert((await page.locator('.app-designer header').boundingBox()).y >= 0);
    await mark('04-preview');
    if (process.env.APP_DESIGN_ACTIVITY_E2E) {
      // Same real Designer and already validated preview; only the provider
      // HTTP body is a synthetic, sanitized replay of a reasoning-only limit.
      injectOutputLimit=true;
      const failedRequest='建立 TOEIC 與 IELTS 互動英語教學平台，依章節安排跟讀與發音評分。';
      await message.fill(failedRequest);
      await page.click('.design-send');
      const alert=page.locator('.design-log [role=alert]');
      await alert.filter({hasText:'模型已達輸出長度上限'}).waitFor();
      assert.doesNotMatch(await alert.innerText(),/WASM_AGENT_MODEL_OUTPUT_LIMIT/);
      await page.waitForSelector('.design-launch:enabled'); // persisted safe failure status, previous preview ready
      assert.equal(await message.inputValue(),failedRequest);
      await preview.getByText('40 W',{exact:true}).waitFor();
      assert.equal(limitedRequests,1); assert.equal(version,1);
      if (process.env.APP_DESIGN_TRACE_TEST) {
        await page.waitForFunction(async()=>{
          let root=await navigator.storage.getDirectory();
          try { for (const name of ['wasm-agent','workspace','.wasm-agent-debug']) root=await root.getDirectoryHandle(name); }
          catch(e){ if (e.name==='NotFoundError') return false; throw e; }
          let found=false;
          try { for await(const handle of root.values()){
            const data=await (await handle.getFile()).text();
            if (/TOEIC|IELTS|designer-replay|WASM_AGENT_MODEL_OUTPUT_LIMIT|reasoning_content|DESIGN-/.test(data))
              throw Error('debug log exposed provider or prompt content');
            const rows=data.trim().split('\n').filter(Boolean).map(JSON.parse);
            found ||= rows.some(r=>r.component==='designer' && r.operation==='turn' && r.status==='failed' && r.reason==='length' && r.level==='error');
          }} catch(e){ if (e.name==='NotFoundError') return false; throw e; }
          return found;
        },null,{timeout:10000});
        console.log('PASS exact Designer failed turn, reason=length, on-disk trace without model content');
      }
      assert.equal(await page.locator('.design-reply').count(),1,'no fabricated success after a failed request');
      const failedPanel=page.locator('.design-request').last().locator('xpath=following-sibling::*[1]');
      assert.equal(await failedPanel.evaluate(el=>el.open),false);
      await failedPanel.locator(':scope > summary').click();
      await failedPanel.getByText('建置狀態 · 失敗',{exact:true}).waitFor();
      assert.equal(await failedPanel.locator('summary').filter({hasText:'寫入檔案'}).count(),0);
      await alert.scrollIntoViewIfNeeded();
      await mark('05-reasoning-only-limit');
      await page.reload(); await unlock(page);
      await page.locator('.design-muted').filter({hasText:'模型已達輸出長度上限'}).waitFor();
      await preview.getByText('40 W',{exact:true}).waitFor();
      assert.equal(await message.inputValue(),failedRequest);
      const first=page.locator('.design-request').first().locator('xpath=following-sibling::*[1]');
      assert.match(await first.locator(':scope > summary').innerText(),/工具與思考紀錄/);
      assert.equal(await first.evaluate(el=>el.open),false);
      await first.locator(':scope > summary').click();
      const expanded=first.locator('details[data-id="design11"] summary');
      await expanded.click(); await expanded.evaluate(el=>el.scrollIntoView({block:'start'}));
      await mark('06-reopened-tool-record');
      assert.equal(limitedRequests,1,'reload must not dispatch another provider call');
      assert.deepEqual(errors,[]);
      if (process.env.APP_DESIGN_MIXED_OUTPUT_TEST) {
        await first.locator(':scope > summary').click();
        injectOutputLimit=false; mixedRevision=true;
        await revise('更新電源規劃，負載過高時顯示警告。','07');
        assert.equal(mixedSent,1); assert(mixedObserved);
        console.log('Intermediate text forwarded in next provider request:',mixedObserved);
        assert.equal(await page.locator('.design-reply').count(),2,'failed build remains distinct from successful revision');
        await page.locator('.design-launch:enabled').waitFor();
        console.log('PASS successful design revision after intermediate assistant progress + tool + final answer');
      }
      await page.locator('.design-back:enabled').click();
      await page.locator('.app-designer').waitFor({state:'detached'});
      await page.click('#new-session'); await page.click('.session-ordinary');
      await page.click('#local-sessions .shelf-open'); await page.click('.project-create');
      injectOutputLimit=true;
      await message.fill(failedRequest); await page.click('.design-send');
      await page.locator('.design-log [role=alert]').filter({hasText:'尚未產生可用的預覽'}).waitFor();
      await page.locator('.design-back:enabled').waitFor();
      assert.equal(limitedRequests,2);
      assert.equal(await message.inputValue(),failedRequest);
      assert.equal(await page.locator('.design-launch').isDisabled(),true);
      assert.equal(await page.locator('.design-canvas iframe').count(),0);
      await page.locator('.design-empty').getByText('成功建置後，可以在這裡預覽應用。',{exact:true}).waitFor();
      assert.equal(await page.locator('.design-log [data-id="design11"]').count(),0);
      const newFailure=page.locator('.design-log .turn-activity').filter({has:page.locator('details[data-id^="designer-failure-"]')});
      assert.equal(await newFailure.evaluate(el=>el.open),false);
      await newFailure.locator(':scope > summary').click();
      await newFailure.getByText('建置狀態 · 失敗',{exact:true}).click();
      await newFailure.locator('details[data-id^="designer-failure-"] pre').scrollIntoViewIfNeeded();
      await mark('08-new-english-app-no-preview');
      console.log('PASS actual PWA Designer: real write_file grouped and folded; synthetic reasoning-only length through WASM; localized actionable error; retained draft, preview and session history after reload.');
      return;
    }
    await revise('超過 80 W 時顯示警告，並提供按鈕委派子代理檢查風險。', '05');
    if (dir) {
      for (let i = 0; i < 4; i++) {
        await preview.locator('input').press('PageUp');
        await page.waitForTimeout(650);
      }
    }
    await preview.locator('input').press('End');
    await preview.getByText('委派審查').waitFor();
    await mark('06-change');
    await preview.locator('button').click();
    await preview.getByText('重新審查').waitFor();
    assert.equal(await page.locator('.project-review').count(), 0);
    await page.click('.design-flow');
    assert.equal(await page.locator('.workflow-map li').count(), 5);
    assert.match(await page.innerText('.workflow-map'), /Script[\s\S]+條件判斷[\s\S]+子代理/);
    await mark('07-flow');
    await page.click('.design-test');
    const test = page.frameLocator('dialog.app-window iframe').frameLocator('iframe[data-preview-guest]');
    await test.locator('input').press('End');
    await mark('08-test');
    for (let attempt = 0; attempt < 3; attempt++) {
      await test.locator('button').hover();
      await test.locator('button').click();
      console.log('Test action', attempt);
      await page.locator('.project-review').waitFor();
      if (attempt === 0) await mark('08b-review');
      await page.locator('.project-review button').first().click();
      await page.locator('.project-review').waitFor({ state: 'detached' });
      await test.getByText('重新審查').waitFor();
    }
    await page.click('.app-close');
    await page.click('.design-launch');
    await active.locator('input').press('End');
    await active.getByText('0 W', { exact: true }).waitFor();
    await page.waitForTimeout(350);
    await page.locator('.app-run [data-progress=saved]').waitFor();
    const first = await page.getAttribute('.app-run', 'data-session');
    await mark('09-original');
    // Separate local session in another tab, sharing the same workspace.
    // Hold an actual Agent request in flight while editing the original.
    let running, release;
    if (!dir) {
      running = await page.context().newPage();
      await video.mark(running, 'start');
      running.setDefaultTimeout(50000);
      const held = new Promise((resolve) => (release = resolve));
      let signal;
      const started = new Promise((resolve) => (signal = resolve));
      await running.route('**/v1/chat/completions', async (route) => {
        signal();
        await held;
        return route.fulfill({
          contentType: 'text/event-stream',
          body:
            'data: ' +
            JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', content: 'REVIEW_OLD_100' },
                  finish_reason: 'stop',
                },
              ],
            }) +
            '\n\ndata: [DONE]\n\n',
        });
      });
      await running.goto(origin);
      await unlock(running);
      await video.mark(running, 'second-open', 2800);
      await running.click('#local-sessions .shelf-open');
      await running.click('[data-app="' + destinations[0] + '"]');
      const live = running.frameLocator('.app-run iframe').frameLocator('iframe[data-preview-guest]');
      await live.locator('input').press('End');
      assert.notEqual(await running.getAttribute('.app-run', 'data-session'), first);
      await video.mark(running, 'second-request', 3800);
      await live.locator('button').click();
      await running.locator('.project-review button').last().click();
      await Promise.race([
        started,
        running.waitForTimeout(20000).then(() => {
          throw Error('request never started');
        }),
      ]);
      await video.mark(running, 'second-wait', 3300);
      await page.bringToFront();
    }
    await page.click('.run-edit');
    await message.waitFor();
    await page.click('.design-flow');
    await page.click('[data-kind=script] .step-select');
    await page.locator('.design-focus').filter({ hasText: '計算剩餘功率' }).waitFor();
    await mark('09b-focus');
    await revise('改成雙路電源規劃，第二路固定預留 10 W，改用陣列記錄兩路功率。', '10');
    assert.equal(await page.locator('.design-focus').count(), 0);
    assert.match(await page.innerText('.design-tag'), /計算剩餘功率/);
    if (running) {
      await video.mark(page, 'second-release', 3500);
      await running.bringToFront();
      release();
      const live = running.frameLocator('.app-run iframe').frameLocator('iframe[data-preview-guest]');
      await live.getByText('REVIEW_OLD_100').waitFor();
      await live.getByText('0 W', { exact: true }).waitFor();
      await video.mark(running, 'second-return', 5000);
      await live.locator('input').press('Home');
      await live.getByText('100 W', { exact: true }).waitFor();
      await video.mark(running, 'second-change', 3700);
      await running.close();
      console.log(
        'PASS concurrent run returned under its original schema after a second session edited the project',
      );
    }
    await preview.getByText('30 W', { exact: true }).waitFor();
    assert.equal(await preview.locator('main').evaluate((el) => getComputedStyle(el).maxWidth), '620px');
    await mark('11-revision');
    assert.equal(destinations[0], destinations[1]);
    assert.notEqual(destinations[1], destinations[2]);
    await page.click('.design-launch');
    await active.getByText('30 W', { exact: true }).waitFor();
    assert.equal(await active.locator('input').inputValue(), '60');
    await mark('12-fresh');
    await page.click('#local-session-items [data-title="電源預算"]');
    await active.getByText('0 W', { exact: true }).waitFor();
    assert.equal(await page.getAttribute('.app-run', 'data-session'), first);
    await mark('13-return');
    await video.mark(page, 'reload');
    console.log('BeforeReload', (Date.now() - start) / 1000);
    await page.reload();
    await unlock(page);
    await active.getByText('0 W', { exact: true }).waitFor();
    await mark('13b-reloaded');
    await page.click('#new-session');
    await mark('13c-pick');
    await page.click('.session-choose');
    for (const dest of destinations) await page.locator('[data-app="' + dest + '"]').waitFor();
    await mark('14-library');
    await page.click('[data-app="' + destinations[0] + '"]');
    await active.getByText('40 W', { exact: true }).waitFor();
    assert.notEqual(await page.getAttribute('.app-run', 'data-session'), first);
    await mark('15-reset');
    console.log('VideoEnd', (Date.now() - start) / 1000);
    await page.locator('#local-session-items [data-title="新增應用"]').first().click();
    await preview.getByText('40 W', { exact: true }).waitFor();
    await revise('將負載規劃保留為單路，命名為單路檢查。', '16');
    assert.notEqual(destinations[3], destinations[0]);
    await message.fill('尚未送出的設計草稿');
    await video.mark(page, 'draft', 4200);
    await page.waitForTimeout(1000);
    await video.mark(page, 'reload');
    await page.reload();
    await unlock(page);
    assert.equal(await message.inputValue(), '尚未送出的設計草稿');
    await video.mark(page, 'draft-return', 4500);
    await page.click('#local-session-items [data-title="電源預算"]');
    await active.getByText('0 W', { exact: true }).waitFor();
    await page.click('.run-edit');
    await message.waitFor();
    await page.setViewportSize({ width: 390, height: 780 });
    await page.click('.design-flow');
    assert(await page.locator('.app-designer').evaluate((el) => el.scrollWidth <= el.clientWidth));
    const bottom = await page
      .locator('.app-designer > header button')
      .evaluateAll((buttons) =>
        Math.max(...buttons.map((button) => button.getBoundingClientRect().bottom)),
      );
    assert(bottom <= (await page.locator('.design-body').boundingBox()).y);
    await video.mark(page, 'mobile', 5000);
    if (dir || video.options.recordVideo)
      await page.screenshot({ path: path.join(dir || video.options.recordVideo.dir, 'mobile.png') });
    assert.equal(version, 4);
    assert.deepEqual(errors, []);
    console.log(
      'PASS new chat chooser, Agent design turns, live previews, flow, sandbox denial, incompatible versions, pinned sessions, restart, workspace folders and mobile',
    );
  } catch (e) {
    console.log('failure', version, cursor, errors, (await page.innerText('body')).slice(-1200));
    await page.screenshot({ path: '/tmp/design-failure.png' });
    throw e;
  } finally {
    await context.close();
    await browser.close();
  }
};
