// Chromium UI + real WASM broker. Only the remote billing APIs are fixtures.
const assert = require('node:assert/strict');
module.exports = async ({ browser, origin, fixture }) => {
  for (const base of [
    'https://openrouter.ai/api/v1',
    'https://api.deepseek.com/v1',
    'https://openrouter.ai.invalid/api/v1',
    'https://inference.test/v1',
  ]) {
    const fix = fixture(base.slice(0, -3));
    const p = await browser.newPage({locale:'zh-TW', serviceWorkers: 'block' });
    const calls = [];
    p.on('console', (m) => {
      if (m.type() === 'error') console.log(m.text().slice(0, 180));
    });
    p.on('requestfailed', (r) => console.log(r.url(), r.failure()));

    let credits = 403;
    await p.addInitScript((v) => localStorage.setItem('wasm-agent/vault/v1', v), fix.vault);
    p.on('dialog', (d) => (d.message().includes(new URL(base).origin) ? d.accept() : d.dismiss()));
    await p.route(/^https:\/\//, (route) => {
      const r = route.request();
      if (r.url() === 'https://inference.test/v1/chat/completions') {
        calls.push(r.url());
        assert.equal(r.method(), 'POST');
        const stream =
          [{ role: 'assistant', content: 'LITE_OK' }, {}]
            .map(
              (delta, i) =>
                'data: ' +
                JSON.stringify({
                  id: 'test',
                  object: 'chat.completion.chunk',
                  choices: [{ index: 0, delta, finish_reason: i ? 'stop' : null }],
                }) +
                '\n\n',
            )
            .join('') + 'data: [DONE]\n\n';
        return route.fulfill({
          contentType: 'text/event-stream',
          headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Expose-Headers': 'x-litellm-key-max-budget, x-litellm-key-spend',
            'x-litellm-key-max-budget': '12.50',
            'x-litellm-key-spend': '10.25',
          },
          body: stream,
        });
      }
      assert.equal(r.method(), 'GET');
      assert.equal(r.headers().authorization, 'Bearer p5-fake-api-key');
      assert.equal(new URL(r.url()).origin, new URL(base).origin);
      const path = new URL(r.url()).pathname;
      calls.push(path);
      const headers = { 'Access-Control-Allow-Origin': '*' };
      if (path === '/api/v1/credits')
        return route.fulfill({
          status: credits,
          headers,
          json: { data: { total_credits: 100, total_usage: 44.5 } },
        });
      if (path === '/api/v1/key')
        return route.fulfill({
          headers,
          json: {
            data: {
              label: 'hidden-field',
              limit: 50,
              usage: 101,
              limit_remaining: 0,
              limit_reset: 'weekly',
              effective_budget: { scope: 'member', limit_usd: 40, remaining_usd: 0, spend_usd: 42 },
            },
          },
        });
      assert.equal(path, '/user/balance');
      return route.fulfill({
        headers,
        json: {
          balance_infos: [
            { currency: 'USD', total_balance: '0.002' },
            { currency: 'CNY', total_balance: '0' },
          ],
        },
      });
    });
    try {
      await p.goto(origin);
      await p.waitForSelector('html[data-client-ready=true]');
      await p.fill('#key', fix.recovery);
      await p.click('#recovery');
      await p.waitForSelector('#send:enabled');
      if (base.includes('inference.test')) {
        await p.fill('#prompt', 'verify gateway');
        await p.click('#send');
        await p.locator('#history').getByText('LITE_OK').waitFor();
        await p.click('.context-usage summary');
        const budget = p.locator('.context-usage .provider-budget');
        assert.match(await budget.innerText(), /LiteLLM.*12.50.*2.25.*10.25/);
        assert.deepEqual(calls, ['https://inference.test/v1/chat/completions']);
        console.log('PASS LiteLLM budget from streamed inference headers, no additional request');
        continue;
      }
      await p.click('#settings-toggle');
      const panel = p.locator('#settings .provider-budget');
      await panel.waitFor();
      assert.deepEqual(calls, []);
      if (base.includes('invalid')) {
        assert.equal(await panel.locator('button').count(), 0);
        assert.match(await panel.innerText(), /尚無/);
      } else {
        await panel.locator('button').click();
        await panel.locator('[role=status]').waitFor();
        const text = await panel.innerText();
        assert(!text.includes('p5-fake') && !text.includes('hidden-field'));
        if (base.includes('openrouter')) {
          assert.match(text, /生效預算.*member.*40.00.*0.00.*42.00/);
          assert.match(text, /每週.*50.00.*0.00/);
          assert.match(text, /無法取得帳戶餘額/);
          credits = 200;
          await p.click('#settings-close');
          await p.click('.context-usage summary');
          await p.click('.context-usage .provider-budget button');
          await p
            .locator('.context-usage .provider-budget')
            .getByText(/USD 55\.50/)
            .waitFor();
          assert.deepEqual(calls, [
            '/api/v1/key',
            '/api/v1/credits',
            '/api/v1/key',
            '/api/v1/credits',
          ]);
        } else {
          assert.match(text, /USD 0.002/);
          assert.match(text, /CNY 0.00/);
          assert.deepEqual(calls, ['/user/balance']);
        }
      }
      console.log('PASS budget', base, calls);
    } finally {
      await p.close();
    }
  }
};
