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
  let version = 0,
    cursor = 0;
  page.setDefaultTimeout(process.env.E2E_VIDEO_DIR ? 75000 : 32000);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.addInitScript((v) => {
    if (top === window && !localStorage.getItem('wasm-agent/vault/v1'))
      localStorage.setItem('wasm-agent/vault/v1', v);
  }, fix.vault);
  await page.route('**/v1/chat/completions', async (route) => {
    const body = route.request().postDataJSON();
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
    if (!file) cursor = 0;
    const chunk = { choices: [{ index: 0, delta, finish_reason: file ? 'tool_calls' : 'stop' }] };
    return route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n',
    });
  });
  const unlock = async (page) => {
    await ready(page);
    await page.fill('#key', fix.recovery);
    await page.click('#recovery');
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
  }
  try {
    await page.goto(origin);
    await unlock(page);
    await page.locator('#prompt').waitFor();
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
