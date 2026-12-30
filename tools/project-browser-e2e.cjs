const assert = require('node:assert/strict');

module.exports = async ({ browser, origin, ready, fix }) => {
  const viewport = { width: 1366, height: 850 };
  const video = require('./e2e-video.cjs').recording('project', viewport);
  const page = await browser.newPage({ locale: 'zh-TW', viewport, ...video.options });
  const mark = (label, delay = 4500) => video.mark(page, label, delay);
  await mark('start', 0);
  page.setDefaultTimeout(process.env.E2E_VIDEO_DIR ? 90000 : 18000);
  const errors = [],
    calls = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  const path = 'apps/metrics/APP.md';
  const files = {
    'index.html':
      '<!doctype html><html><body><button id="go">Compute</button><button id="inspect">Review</button><output></output></body></html>',
    'theme.css': 'button { color: rgb(10, 20, 30) }',
    'main.js': `document.querySelector('button').onclick=async()=>{
      const output=document.querySelector('output');
      try {output.textContent=JSON.stringify(await wasmAgentApp.run('compute',{count:6}));}
      catch {output.textContent='denied';}
    };
    document.querySelector('#inspect').onclick=async()=>{
      document.querySelector('output').textContent=await wasmAgentApp.run('review','Delegate verification of result.txt to one sub-agent');
    }`,
    'compute.yaml': [
      'title: Compute',
      'description: Check data',
      'prompt: |-',
      '  ```javascript',
      "  const value=input.count*7; await tools.write_file({path:'result.txt',content:String(value)}); return {value};",
      '  ```',
      'parameters:',
      '- key: count',
      '  input_type: number',
      '  requirement: required',
      '  description: Size',
    ].join('\n'),
    'APP.md': [
      '# Metrics',
      '- [x] Compute total',
      '~~~mermaid',
      'flowchart LR',
      '  Input --> Compute --> Output',
      '~~~',
      '~~~actions',
      '{"compute":{"recipe":"compute.yaml"},"review":{"skill":"delegation"}}',
      '~~~',
      '{{include index.html}}',
      '{{include theme.css}}',
      '{{include main.js}}',
    ].join('\n'),
  };
  await page.addInitScript((v) => {
    if (top === window && !localStorage.getItem('wasm-agent/vault/v1'))
      localStorage.setItem('wasm-agent/vault/v1', v);
  }, fix.vault);
  await page.route('**/v1/chat/completions', (route) => {
    const file = Object.entries(files)[calls.length];
    calls.push(route.request().postDataJSON());
    let delta = file
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call' + calls.length,
              type: 'function',
              function: {
                name: 'write_file',
                arguments: JSON.stringify({ path: 'apps/metrics/' + file[0], content: file[1] }),
              },
            },
          ],
        }
      : { role: 'assistant', content: '`' + path + '`' };
    if (calls.length > 6) {
      const turn = calls.length - 7;
      const tool = (name, args) => ({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'nested' + turn,
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      });
      delta = [
        tool('delegate', { task: 'Read result.txt and report the value.' }),
        tool('read_file', { path: 'result.txt' }),
        { role: 'assistant', content: 'CHILD_CHECK_42' },
        { role: 'assistant', content: 'VERIFIED_42' },
      ][turn];
      if (!delta) return route.abort();
    }
    const event = {
      choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
    };
    return route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n',
    });
  });
  const unlock = async () => {
    await ready(page);
    await page.fill('#key', fix.recovery);
    await page.click('#recovery');
    await page.waitForSelector('#prompt');
    await page.evaluate(() => wasmAgentSetJavaScriptEnabled(true));
  };
  try {
    await page.goto(origin);
    await unlock();
    await page.fill('#prompt', '/mode auto');
    await page.press('#prompt', 'Enter');
    await page
      .getByText(/權限模式：auto|Permission mode: auto/i)
      .first()
      .waitFor();
    await page.fill('#prompt', '/skill mini-app 建立網頁，計算總數並顯示結果。');
    await mark('使用 mini-app 技能建立計算應用。Agent 將依次寫入五個檔案。');
    await page.click('#send');
    // Wait for all five file writes and the final assistant turn before opening the card.
    await page.waitForSelector('#send:enabled', { timeout: 90000 });
    await page.locator('.app-card').filter({ hasText: path }).last().locator('button').click();
    assert.match(JSON.stringify(calls[0]), /flowchart/);
    const frame = page.frameLocator('.app-window iframe').frameLocator('iframe[data-preview-guest]');
    await frame.locator('#go').waitFor();
    assert.equal(
      await frame.locator('#go').evaluate((el) => getComputedStyle(el).color),
      'rgb(10, 20, 30)',
    );
    await page.click('.project-plan');
    await mark('查看應用中的目標與流程，確認外部檔案已載入。');
    assert.match(await page.innerText('.project-outline'), /Compute total/);
    await page.click('.project-plan');
    await frame.locator('#go').click();
    await mark('試用時拒絕這次執行。');
    await page.locator('.project-review button').first().click();
    await frame.getByText('denied').waitFor();
    await mark('拒絕結果回到應用，再啟動正式工作階段。');
    await page.click('.launch-run');
    await page.locator('.app-run').waitFor();
    assert.equal(await page.locator('dialog.app-window').count(), 0);
    await frame.locator('#go').waitFor();
    await page.click('.app-close');
    await page.waitForSelector('#prompt');
    await mark('reload', 0);
    await page.reload();
    await unlock();
    await mark('重新開啟頁面，改用逐項授權。');
    await page.fill('#prompt', '/mode approve');
    await page.press('#prompt', 'Enter');
    await page
      .getByText(/權限模式：approve|Permission mode: approve/i)
      .last()
      .waitFor();
    await page.click('#local-sessions .shelf-open');
    await page.click('[data-app="' + path + '"]');
    await frame.locator('#go').click();
    await mark('這次允許執行 Recipe。腳本計算總和並寫入工作區。');
    await page.locator('.project-review button').last().click();
    const allow = page.locator('#permissions button[data-kind=allow_once]');
    await allow.click();
    const result = frame.getByText(/"value":42/);
    await Promise.race([result.waitFor(), allow.waitFor()]);
    if (await allow.isVisible()) await allow.click();
    await frame.getByText(/"value":42/).waitFor();
    assert.equal(
      await page.evaluate(async () => {
        let dir = await navigator.storage.getDirectory();
        for (const part of ['wasm-agent', 'workspace']) dir = await dir.getDirectoryHandle(part);
        return (await (await dir.getFileHandle('result.txt')).getFile()).text();
      }),
      '42',
    );
    await mark('畫面與工作區檔案都必須得到 42。');
    assert.equal(calls.length, 6);
    await page.click('.app-close');
    await page.fill('#prompt', '/mode auto');
    await page.press('#prompt', 'Enter');
    await page
      .getByText(/權限模式：auto|Permission mode: auto/i)
      .last()
      .waitFor();
    await page.click('#local-sessions .shelf-open');
    await page.click('[data-app="' + path + '"]');
    await mark('再次開啟應用，交給子代理獨立讀取結果。');
    await frame.locator('#inspect').click();
    await page.locator('.project-review button').last().click();
    // The parent chat's /mode auto must not grant permissions to a new run.
    await allow.click();
    const verified = frame.getByText('VERIFIED_42');
    await Promise.race([verified.waitFor(), allow.waitFor()]);
    if (await allow.isVisible()) await allow.click();
    await verified.waitFor({ timeout: 30000 });
    await mark('子代理讀回 42，主代理將查核結果交回應用。');
    assert.equal(calls.length, 10);
    assert.match(JSON.stringify(calls[6].messages), /Loaded Skill: delegation/);
    assert.match(JSON.stringify(calls[7].messages), /Read result.txt and report/);
    assert.match(JSON.stringify(calls[8].messages.at(-1)), /42/);
    assert.match(JSON.stringify(calls[9].messages), /CHILD_CHECK_42/);
    console.log(
      'PASS dynamic delegation, child reads recipe output using a tool and returns to the app',
    );
    assert.deepEqual(errors, []);
    console.log(
      'PASS create via Agent tools, include JS/CSS, plan, deny, reopen, run Recipe script and verify tool output',
    );
  } catch (e) {
    console.log(errors, calls.length, (await page.innerText('body')).slice(-1200));
    throw e;
  } finally {
    await page.close();
  }
};
