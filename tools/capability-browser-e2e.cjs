const assert = require('node:assert/strict');
const installMath = require('./install-math-fixture.cjs');

async function installAudit(page) {
  await page.evaluate(async () => {
    wasmAgentSetJavaScriptEnabled(true);
    let root = await navigator.storage.getDirectory();
    for (const name of ['wasm-agent', 'workspace'])
      root = await root.getDirectoryHandle(name, { create: true });
    const write = async (dir, name, body) => {
      const writer = await (await dir.getFileHandle(name, { create: true })).createWritable();
      await writer.write(JSON.stringify(body));
      await writer.close();
    };
    await write(root, 'orders.json', [
      { id: 'PO-408', amount: 3200 },
      { id: 'PO-409', amount: 16500 },
      { id: 'PO-410', amount: 8200 },
    ]);
    const dir = await (
      await root.getDirectoryHandle('.goose', { create: true })
    ).getDirectoryHandle('recipes', { create: true });
    await write(dir, 'audit.json', {
      title: '採購金額檢核',
      description: '列出超過單筆核准上限的採購單。',
      parameters: [
        { key: 'orders', description: '採購清單', input_type: 'file', requirement: 'required' },
        {
          key: 'limit',
          description: '單筆核准上限',
          input_type: 'number',
          requirement: 'required',
          default: '10000',
        },
        {
          key: 'region',
          description: '部門',
          input_type: 'select',
          requirement: 'required',
          options: ['營運', '研發'],
        },
        {
          key: 'details',
          description: '顯示明細',
          input_type: 'boolean',
          requirement: 'required',
          default: 'true',
        },
      ],
      prompt: [
        '```javascript',
        'const rows = JSON.parse(input.orders);',
        'const flagged = rows.filter(row => row.amount > input.limit);',
        'return { region:input.region, count:flagged.length, orders:input.details ? flagged : [] };',
        '```',
      ].join('\n'),
    });
  });
}

// Optional live OpenAI-compatible endpoint. Use a disposable vault and
// synthetic requests, with no route interception or scripted model replies.
async function checkLiveRecipe({ page, origin, ready, base }) {
  const requests = [];
  page.on('request', (r) => {
    if (r.url() === base + '/chat/completions') requests.push(r.postDataJSON());
  });
  await page.goto(origin);
  await ready(page);
  await page.click('#create-vault');
  await page.click('#private-inference');
  await page.fill('#provider-url', base);
  await page.click('#inference-discover');
  await page.waitForSelector('#inference-models');
  const model = process.env.CAPABILITY_REAL_MODEL || (await page.inputValue('#provider-model'));
  assert(model, 'Select a model with CAPABILITY_REAL_MODEL');
  await page.selectOption('#inference-models', model);
  await page.check('#vault-key-only');
  await page.click('#provider-form button[type=submit]');
  await page.click('#close-recovery');
  await page.fill('#prompt', '報修工單');
  await page.selectOption('#mode', 'chat');
  await page.waitForFunction(
    () => document.querySelector('#mode').value === 'chat' && !document.querySelector('#send').disabled,
  );
  await page.fill('#prompt', '');
  await page.click('#empty-state .open-capabilities');
  await page.click('#cap-create');
  const title = '報修工單代號擷取';
  await page.fill('#cap-title', title);
  await page.fill('#cap-template', '從下列資料中找出工單代號，只回覆代號本身。\n{{ticket}}');
  await page.click('#cap-save');
  for (const [i, id] of ['IT-482', 'IT-730'].entries()) {
    if (i) {
      await page.keyboard.press('Control+k');
      await page.click('[data-category=recipe]');
      await page.locator('.cap-hit').filter({ hasText: title }).click();
    }
    const data = i
      ? '網路故障，工單代號 IT-730，資訊部處理。'
      : '辦公室空調異常，工單代號 IT-482，總務部處理。';
    await page.fill('#capabilities fieldset textarea', data);
    await page.click('#cap-review');
    await page.waitForSelector('#cap-preview');
    assert((await page.innerText('#cap-preview')).includes(data));
    assert.equal(requests.length, i);
    await page.click('#cap-run');
    const answer = page.locator('#history article[data-user=false]').nth(i);
    await answer.waitFor({ timeout: 300000 });
    assert((await answer.innerText()).includes(id), await answer.innerText());
    assert.equal(requests.length, i + 1);
    assert.equal(requests[i].model, model);
    assert(!requests[i].tools?.length);
    assert(JSON.stringify(requests[i].messages.at(-1)).includes(data));
    console.log('PASS live recipe', model, id);
  }
}

module.exports = async function ({ browser, origin, ready, fix }) {
  const viewport = { width: 1366, height: 850 };
  const page = await browser.newPage({ viewport, locale: 'zh-TW' });
  const errors = [],
    requests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('dialog', (dialog) => dialog.accept());
  page.setDefaultTimeout(20000);
  if (process.env.CAPABILITY_REAL_BASE) {
    try {
      await checkLiveRecipe({ page, origin, ready, base: process.env.CAPABILITY_REAL_BASE });
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
    return;
  }
  const select = (selector) => page.locator(selector);
  const click = (selector) => select(selector).click();
  const fill = (selector, text) => select(selector).fill(text);
  const press = (key) => page.keyboard.press(key);
  const open = async () => {
    await press('Control+k');
    await select('#cap-search').waitFor();
  };
  const search = async (term) => {
    await fill('#cap-search', term);
    await press('Enter');
  };
  const preview = async () => {
    await click('#cap-review');
    await select('#cap-preview').waitFor();
  };
  const unlock = async () => {
    await ready(page);
    await fill('#key', fix.recovery);
    await click('#recovery');
    await select('#prompt').waitFor();
  };
  const tool = (name, args) => ({
    role: 'assistant',
    tool_calls: [
      {
        index: 0,
        id: 'test-' + requests.length,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
  const add = 'wasm_ui_fixture_math__add';
  const title = '每週庫存盤點';
  const response = [
    () => tool('list_skills', { query: 'Add two integers' }),
    () => tool(add, { a: 129, b: 38 }),
    () => ({ role: 'assistant', content: '本週庫存共 167 件。' }),
    () => tool('list_skills', { query: '庫存盤點' }),
    () => ({ role: 'assistant', content: '找到每週庫存盤點流程，可填入倉庫與件數。' }),
  ];
  await page.route('**/v1/chat/completions', (r) => {
    const body = r.request().postDataJSON();
    const next = response[requests.length];
    requests.push(body);
    if (!next) return r.abort();
    const delta = next();
    const chunk = {
      id: 'demo',
      object: 'chat.completion.chunk',
      model: body.model,
      choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
    };
    return r.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n',
    });
  });
  await page.addInitScript((vault) => {
    if (window.top !== window) return;
    if (!localStorage.getItem('wasm-agent/vault/v1')) localStorage.setItem('wasm-agent/vault/v1', vault);
  }, fix.vault);
  try {
    await page.goto(origin);
    const english = process.env.CAPABILITY_LOCALE === 'en';
    if (english) {
      await ready(page);
      await select('#language-auth').selectOption('en');
    }
    await unlock();
    await installMath(page);
    const draft = '整理採購會議，列出決議和負責人。';
    await fill('#prompt', draft);
    await click('#empty-state .open-capabilities');
    await select('#cap-search').waitFor();
    assert.equal(await select('[data-kind=skill]').count(), 23);
    await search('會議');
    await preview();
    assert.match(await select('#cap-preview').innerText(), /Loaded Skill: meeting-notes/);
    await click('#cap-insert');
    assert.equal(await select('#prompt').inputValue(), '/skill meeting-notes ' + draft);
    assert.equal(requests.length, 0);
    console.log('PASS skill discovery, rendered preview and draft preservation');
    const task = '統計北倉的庫存，現有 129 件，今日入庫 38 件。請用加法工具核對。';
    await fill('#prompt', task);
    await open();
    await click('#cap-create');
    await fill('#cap-title', title);
    assert.equal(await select('#cap-template').inputValue(), task);
    await select('#cap-template').evaluate((el) => el.setSelectionRange(2, 4));
    await click('#cap-variable');
    assert.match(await select('#cap-template').inputValue(), /{{input_1}}/);
    await fill(
      '#cap-template',
      '統計{{warehouse}}的庫存，現有 {{count}} 件，今日入庫 38 件。請用加法工具核對。',
    );
    await select('#capabilities select').last().selectOption('number');
    await click('#cap-save');
    await select('#cap-review').waitFor();
    await fill('#capabilities fieldset textarea', '北倉');
    await fill('#capabilities fieldset input[type=number]', '128');
    await preview();
    assert.match(await select('#cap-preview').innerText(), /128/);
    await fill('#capabilities fieldset input[type=number]', '129');
    assert.equal(await select('#cap-insert').count(), 0);
    await preview();
    assert((await select('#cap-preview').innerText()).includes(task));
    await click('#cap-insert');
    assert(await select('.workflow-draft').isVisible());
    assert(await select('#prompt').isHidden());
    assert.match(await select('#prompt').inputValue(), /^\/recipe .*129/);
    assert.equal(requests.length, 0);
    console.log('PASS create a recipe from the draft, typed parameters and invalidating stale previews');
    await click('#send');
    const card = select('#permissions');
    await card.locator('.approval-tag').waitFor();
    assert.match(await card.innerText(), english ? /Approval required/ : /需要你的授權/);
    assert(!(await card.innerText()).includes('129'));
    if (english) {
      await page.setViewportSize({width:390,height:780});
      assert(await card.evaluate(el=>el.scrollWidth <= el.clientWidth));
      assert.match(await card.innerText(), /Always allow/);
    }
    assert.equal(await page.evaluate(()=>document.activeElement.dataset.kind), 'reject_once');
    await click('.approval-args summary');
    assert.match(await card.innerText(), /"a": 129/);
    await click('.approval-args summary');
    await select('#permissions')
      .filter({ hasText: add })
      .getByRole('button', { name: /Allow once|允許一次/ })
      .click();
    if (english) await page.setViewportSize(viewport);
    await select('#history').getByText('本週庫存共 167 件。', { exact: true }).waitFor();
    const command = select('#history .command-card').first();
    await command.waitFor();
    assert(!(await command.innerText()).includes('Source:'));
    await command.locator('summary').click();
    assert.match(await command.innerText(), /Source:|\/recipe/);
    await command.locator('summary').click();
    assert(JSON.stringify(requests[0].messages).includes(task));
    const result = (i) => requests[i].messages.filter((m) => m.role === 'tool').at(-1).content;
    assert(JSON.stringify(result(1)).includes(add));
    assert(JSON.stringify(result(2)).includes('167'));
    console.log('PASS agent query, real WASM tool with approval and verified tool result');
    await fill('#prompt', '找出我存過的庫存盤點流程。');
    await click('#send');
    await select('#history')
      .getByText('找到每週庫存盤點流程，可填入倉庫與件數。', { exact: true })
      .waitFor();
    assert(JSON.stringify(result(4)).includes(title + '.json'));
    assert(!JSON.stringify(result(4)).includes('今日入庫'));
    console.log('PASS agent recipe discovery excludes the task body');
    await open();
    await click('[data-category=tool]');
    await search('fixture_math');
    await click('#capabilities summary');
    assert.match(await select('#capabilities pre').innerText(), /required/);
    await fill('#cap-task', '統計本日入庫');
    await click('#cap-insert');
    assert((await select('#prompt').inputValue()).includes(add));
    await fill('#prompt', '');
    await installAudit(page);
    await open();
    await search('採購金額');
    const fields = '#capabilities fieldset ';
    await fill(fields + 'input:not([type=number])', 'missing.json');
    await select(fields + 'select')
      .first()
      .selectOption('研發');
    await click('#cap-review');
    await select('#capabilities [role=alert]').waitFor();
    assert.equal(await select('#cap-insert').count(), 0);
    await fill(fields + 'input:not([type=number])', 'orders.json');
    await preview();
    const code = await select('#cap-preview').innerText();
    assert(code.includes('rows.filter') && code.includes('PO-409'));
    assert.equal(requests.length, 5);
    await click('#cap-run');
    const audit = select('#history article[data-user=false]').filter({ hasText: 'audit.json' });
    const allow = select('#permissions').getByRole('button', { name: /Allow once|允許一次/ });
    await audit.or(allow).first().waitFor();
    if (await allow.isVisible()) await allow.click();
    await audit.waitFor();
    const report = await audit.innerText();
    assert.match(report, english ? /Workflow completed/ : /工作流程已完成/);
    assert.match(await audit.locator('table').innerText(), /PO-409/);
    assert(!report.includes('"orders"'));
    await audit.locator('.workflow-result summary').click();
    assert.match(await audit.innerText(), /"orders"/);
    await audit.locator('.workflow-result summary').click();
    assert(
      report.includes('PO-409') && !report.includes('PO-408') && !report.includes('PO-410'),
      report,
    );
    assert.equal(requests.length, 5);
    console.log(
      'PASS file, select and boolean, missing file recovery and real script without inference',
    );
    await page.reload();
    await unlock();
    await page.setViewportSize({ width: 390, height: 780 });
    await open();
    await click('[data-category=recipe]');
    await search(title);
    assert(await select('#cap-review').isVisible());
    const size = await select('#capabilities').evaluate((el) => [el.clientWidth, el.scrollWidth]);
    assert(size[0] >= size[1]);
    await click('#cap-back');
    await click('#cap-create');
    await fill('#cap-title', title);
    await fill('#cap-template', 'do not overwrite');
    await click('#cap-save');
    await select('#capabilities [role=alert]').waitFor();
    assert.match(await select('#capabilities [role=alert]').innerText(), /同名|already exists/);
    assert.equal(requests.length, 5);
    assert.deepEqual(errors, []);
    console.log('PASS plugin schema, mobile reuse after reload and duplicate protection');
  } catch (e) {
    console.error(
      'state',
      requests.length,
      errors,
      await select('[role=alert],#permissions').allTextContents(),
      (await page.innerText('body')).slice(-480),
    );
    if (process.env.CAPABILITY_SCREENSHOT)
      await page.screenshot({ path: process.env.CAPABILITY_SCREENSHOT });
    throw e;
  } finally {
    await page.close();
  }
};
