const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function assignmentInput(body) {
  const text = body.messages.at(-1).content;
  assert.match(text, /campaign-role/);
  return JSON.parse(text.slice(text.indexOf('{"brief"'), text.lastIndexOf('}') + 1));
}

function streamReply(route, content) {
  const event = { choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] };
  return route.fulfill({
    contentType: 'text/event-stream',
    body: 'data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n',
  });
}

module.exports = async ({ browser, origin, ready }) => {
  const { stages } = await import('../app/projects/campaign/logic.mjs');
  const recovery = process.env.CAMPAIGN_RECOVERY === '1';
  const base = process.env.CAMPAIGN_BASE;
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname));
  const viewport = { width: 1366, height: 850 };
  const dir = process.env.CAMPAIGN_OUTPUT;
  if (dir) fs.mkdirSync(dir, { recursive: true });
  const start = Date.now(),
    events = [],
    calls = [];
  const page = await browser.newPage({
    locale: 'zh-TW',
    viewport,
    recordVideo: dir && { dir, size: viewport },
  });
  const mark = async (label) => {
    events.push({
      label,
      time: (Date.now() - start) / 1000,
      mode: recovery ? '模擬服務中斷' : '本機模型',
    });
    if (dir) {
      console.log('VIDEO', JSON.stringify(events.at(-1)));
      await page.waitForTimeout(5100);
    }
  };
  page.on('dialog', (d) => d.accept());
  page.on('request', (r) => {
    if (r.url() === base + '/chat/completions') calls.push(r.postDataJSON());
  });
  page.on('pageerror', (err) => console.error(err.message));
  if (!recovery) {
    page.on('requestfailed', (req) => {
      if (req.url() === base + '/chat/completions') console.error('Inference failed', req.failure());
    });
  }
  const brief =
    'English. Recruit enterprise IT leads for a wasm-agent pilot. Browser workspace with a self-hosted LLM. Users review selected excerpts before sending them to their approved endpoint. Focus on one document Q&A trial. Use only the stated workflow facts.';
  const draft = 'Get 100% secure workflows and guaranteed savings today.';
  const cta = 'Request a pilot';
  const terms = 'secure, savings, faster, more accurate';
  const budget = 36001;
  try {
    if (recovery)
      await page.route(base + '/models', (r) =>
        r.fulfill({ json: { data: [{ id: 'campaign-test' }] } }),
      );
    await page.goto(origin);
    await ready(page);
    await page.click('#create-vault');
    await page.click('#private-inference');
    await page.fill('#provider-url', base);
    await page.click('#inference-discover');
    await page.waitForSelector('#inference-models', { timeout: 110000 });
    const model = process.env.CAMPAIGN_MODEL || (await page.inputValue('#provider-model'));
    assert(model);
    await page.selectOption('#inference-models', model);
    await page.fill('#provider-max', '192');
    await page.check('#vault-key-only');
    await page.click('#provider-form button[type=submit]');
    await page.click('#close-recovery');
    page.setDefaultTimeout(dir ? 90000 : 30000);
    await page.waitForSelector('#empty-state .shelf-open');
    // A CPU-only run may exceed the default vault idle interval. Set a
    // finite interval explicitly on this new test vault, never fake activity.
    if (process.env.CAMPAIGN_IDLE_MINUTES) {
      const minutes = process.env.CAMPAIGN_IDLE_MINUTES;
      assert(['1', '5', '15', '30', '60'].includes(minutes));
      await page.click('#settings-toggle');
      await page.getByRole('tab', { name: '驗證' }).click();
      await page.selectOption('#idle', minutes);
      await page.waitForFunction((v) => document.querySelector('#idle')?.value === v, minutes);
      await page.keyboard.press('Escape');
      await page.waitForSelector('#empty-state .shelf-open');
      console.log('Vault idle minutes', minutes);
    }
    await page.waitForTimeout(800);
    await mark('全新金鑰庫 · 啟動行銷團隊');
    await page.click('#empty-state .shelf-open');
    await page.click('[data-app="campaign"]');
    const teamFrame = page.frameLocator('.app-window iframe').frameLocator('iframe[data-preview-guest]');
    for (const [name, value] of Object.entries({ brief, draft, budget, cta, terms }))
      await teamFrame.locator('.team-form [name=' + name + ']').fill(String(value));
    await mark('企業試用專案 · 送審文案與預算');
    if (recovery) {
      // Simulate pausing while the first request is in flight, then losing the network once.
      let seen = 0;
      await page.route(base + '/chat/completions', async (route) => {
        seen++;
        if (seen === 1) {
          await teamFrame.locator('#pause').click();
          return streamReply(route, 'Request a pilot for document Q&A.');
        }
        if (seen === 2) return route.abort();
        const input = assignmentInput(route.request().postDataJSON());
        const content = input.assignment.startsWith('Paid media')
          ? '55'
          : input.assignment.startsWith('Strategist')
            ? '3'
            : 'Document Q&A ' + seen;
        return streamReply(route, content);
      });
    }
    await teamFrame.locator('.team-form button[type=submit]').click();
    await teamFrame.getByText(/原稿含禁用詞/).waitFor();
    if (recovery) {
      await teamFrame.locator('.team-resume').waitFor();
      assert.equal(calls.length, 1);
      assert.equal(await teamFrame.locator('.team-run section').count(), 1);
      await mark('已暫停。第一個角色的成果仍保留，接著模擬斷線。');
      await teamFrame.locator('.team-resume').click();
      await teamFrame.locator('.team-resume').waitFor();
      assert.equal(calls.length, 2);
      assert.equal(await teamFrame.locator('.team-run section').count(), 1);
      await mark('網路失敗後從第二個角色繼續，第一個角色不重跑。');
      await teamFrame.locator('.team-resume').click();
      await teamFrame.locator('.team-open').waitFor({ timeout: dir ? 360000 : 150000 });
    }
    const outputs = {};
    let cursor = 0;
    const locked = page
      .locator('#recovery')
      .waitFor({ timeout: 0 })
      .then(() => {
        throw Error('Vault locked during campaign');
      });
    for (const { id, needs, assignment } of stages) {
      const row = teamFrame.locator('.team-run [data-role=' + id + ']');
      const failure = teamFrame.locator('#error[role=alert]').filter({ hasText: /\S/ });
      const timeout = Number(process.env.CAMPAIGN_ROLE_TIMEOUT_MS || 940000);
      await Promise.race([row.or(failure).first().waitFor({ timeout }), locked]);
      if (await failure.isVisible())
        throw Error('Rejected stage ' + id + ': ' + (await failure.innerText()));
      const text = await row.locator('p').last().textContent();
      const label = await row.locator('p').first().innerText();
      console.log(id, text);
      if (dir) await row.scrollIntoViewIfNeeded();
      await mark(label + ' · 交接完成');
      const stepCalls = [];
      while (cursor < calls.length) {
        const req = calls[cursor];
        const input = assignmentInput(req);
        if (input.assignment !== assignment) break;
        assert.equal(req.model, model);
        assert(req.stream && req.tools?.length);
        assert.equal(input.brief, brief);
        assert.equal(input.cta, cta);
        assert.deepEqual(input.handoffs, Object.fromEntries(needs.map((key) => [key, outputs[key]])));
        if (id === 'review') {
          assert.equal(input.source.draft, draft);
          assert.deepEqual(input.source.violations, ['secure', 'savings']);
        } else assert(!input.source);
        stepCalls.push(req);
        cursor++;
      }
      assert(stepCalls.length >= 1 && stepCalls.length <= 3, id);
      assert(text.trim().length);
      if (id === 'strategy') assert(brief.includes(text));
      if (id === 'media') {
        const amounts = text.match(/\d+/g).map(Number);
        assert.equal(amounts.length, 2);
        assert.equal(amounts[0] + amounts[1], budget);
        outputs[id] = JSON.stringify({ search: amounts[0], linkedin: amounts[1] });
      } else outputs[id] = text;
    }
    assert.equal(cursor, calls.length);
    const channelText = ['copy', 'seo', 'social', 'crm', 'pr'].map((id) =>
      outputs[id].toLowerCase().trim(),
    );
    assert.equal(new Set(channelText).size, channelText.length);
    for (const text of channelText.slice(1)) assert(!text.includes(channelText[0]));
    await teamFrame.locator('.team-open').click();
    const frame = page.frameLocator('.app-window iframe').frameLocator('iframe[data-preview-guest]');
    await frame.locator('header b').waitFor();
    const result = await frame.locator('body').innerText();
    assert(!/secure|savings|faster|more accurate/i.test(result));
    assert.notEqual(outputs.seo.toLowerCase(), outputs.creative.toLowerCase());
    assert.deepEqual(await frame.locator('b').allTextContents(), [cta, cta, cta]);
    for (const [id, value] of Object.entries(outputs))
      if (!['review', 'media'].includes(id))
        assert(result.replace(/\s/g, '').includes(value.replace(/\s/g, '')), id);
    await mark('檢查各渠道文案與投放預算');
    if (dir) {
      for (const fraction of [0.4, 0.8, 1]) {
        await frame
          .locator('body')
          .evaluate(
            (el, part) => window.scrollTo({ top: el.scrollHeight * part, behavior: 'smooth' }),
            fraction,
          );
        await page.waitForTimeout(4500);
      }
      const download = page.waitForEvent('download');
      await page.locator('.app-actions').getByRole('button', { name: '下載', exact: true }).click();
      await (await download).saveAs(path.join(dir, 'campaign.html'));
    }
    await page.click('.app-save');
    await page.fill('.save-version input[name=versionName]', 'wasm-agent · B2B pilot');
    await page.click('.save-version button[type=submit]');
    await page.locator('.app-window [role=status]').filter({ hasText: '已儲存' }).waitFor();
    await page.click('.app-close');
    await page.keyboard.press('Escape');
    await teamFrame.locator('.team-run').waitFor({ state: 'detached' });
    await page.click('#new-session');
    await page.click('.session-ordinary');
    await page.click('#local-sessions .shelf-open');
    await page.click('.resume-version');
    await frame.locator('header b').waitFor();
    assert.equal(await frame.locator('body').innerText(), result);
    assert.equal(calls.length, cursor);
    await mark('跨對話重開，核對提案與交接成果');
    console.log('PASS', recovery ? 'simulated recovery' : model, stages.length, cursor);
  } finally {
    const video = page.video();
    await page.close();
    if (dir && video)
      fs.writeFileSync(
        path.join(dir, 'markers.json'),
        JSON.stringify({ events, path: await video.path(), elapsed: (Date.now() - start) / 1000 }),
      );
  }
};
