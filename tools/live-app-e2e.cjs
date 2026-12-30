// APP_REAL_LOG=<node --test spec output> APP_REAL_BASE=<loopback /v1> node tools/backup-browser-smoke.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');

module.exports = async ({ browser, origin, ready }) => {
  const base = process.env.APP_REAL_BASE || 'http://127.0.0.1:8080/v1';
  assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(base).hostname));
  const log = fs.readFileSync(process.env.APP_REAL_LOG, 'utf8');
  const page = await browser.newPage({ locale: 'zh-TW', viewport: { width: 1366, height: 850 } });
  const requests = [];
  page.on('dialog', (dialog) => dialog.accept());
  page.on('request', (r) => {
    if (r.url() === base + '/chat/completions') requests.push(r.postDataJSON());
  });
  try {
    await page.goto(origin);
    await ready(page);
    await page.click('#create-vault');
    await page.click('#private-inference');
    await page.fill('#provider-url', base);
    await page.click('#inference-discover');
    await page.waitForSelector('#inference-models', { timeout: 110000 });
    const model = process.env.APP_REAL_MODEL || (await page.inputValue('#provider-model'));
    assert(model, 'Select a model with APP_REAL_MODEL');
    await page.selectOption('#inference-models', model);
    await page.fill('#provider-max', '1800');
    await page.check('#vault-key-only');
    await page.click('#provider-form button[type=submit]');
    await page.click('#close-recovery');
    const report = process.env.APP_REAL_REPORT === '1';
    if (report) {
      const sample = log.split('\n').filter((line) => line.startsWith('✔ '))[1];
      await page.click('#empty-state .shelf-open');
      await page.click('[data-app="numeric-report"]');
      const reportFrame = page.frameLocator('.app-window iframe').frameLocator('iframe[data-preview-guest]');
      await reportFrame.locator(
        '.report-form [name=task]').fill(
        '找出 wasm-agent 通過但耗時最久的測試，按毫秒由大到小排序，可以調整門檻。',
      );
      await reportFrame.locator('.report-form [name=sample]').fill(sample);
      await reportFrame.locator('.report-form button[type=submit]').click();
      await page.locator('.app-save').waitFor({ timeout: 920000 });
      assert(requests.length >= 1 && requests.length <= 3);
      for (const request of requests) {
        assert.equal(request.model, model);
        assert(request.stream);
        const payload = request.messages.at(-1).content.split('ARGUMENTS: ').at(-1).split('\n<turn-context>')[0];
        assert.equal(JSON.parse(payload).sample, sample);
        assert(!JSON.stringify(request).includes(log.split('\n')[0]));
      }
      console.log('Live report attempts', requests.length);
    } else {
      const generate = async (task) => {
        await page.fill('#prompt', task);
        await page.selectOption('#mode', 'chat');
        await page.waitForFunction(
          () =>
            document.querySelector('#mode').value === 'chat' &&
            !document.querySelector('#send').disabled,
        );
        await page.click('#send');
        const card = page.locator('.app-card').first();
        await card.waitFor({ timeout: 1500000 });
        await card.locator('button').click();
      };
      // The input is a previous, unmodified model-generated page. Never include the log in the repair request.
      const source = fs
        .readFileSync(__dirname + '/tests/fixtures/ci-dashboard.html.txt', 'utf8')
        .trim();
      assert(source.includes('row.innerHTML'), 'Expected a CI dashboard with unsafe row rendering');
      await generate(`Fix a security bug in your wasm-agent CI dashboard below. Reply ONLY with one fenced html block with the complete corrected page from <!DOCTYPE html> to </html>. Preserve all styling and functionality, especially sort, threshold filter, total count, state load/save. Make only these changes:
1. Clear tableBody with tableBody.replaceChildren();
2. Replace row.innerHTML assignment with two calls to row.insertCell().textContent for match[1] and match[2] so test names like <b> display literally. Do not change any other logic.
/no_think
${source}`);
      await page.click('.app-actions button:first-child');
      const fixed = await page.locator('.app-window pre').textContent();
      assert(!fixed.includes('innerHTML'));
      assert(fixed.includes('wasmAgentState.load') && fixed.includes('wasmAgentState.save'));
      await page.click('.app-actions button:first-child');
    }
    const calls = requests.length;
    const frame = page.frameLocator('.app-window iframe').frameLocator('iframe[data-preview-guest]');
    const rows = log
      .split('\n')
      .filter((s) => s.startsWith('✔ '))
      .map((s) => {
        const p = s.lastIndexOf(' (');
        return [s.slice(2, p), Number(s.slice(p + 2, -3))];
      })
      .sort((a, b) => b[1] - a[1]);
    assert(rows.length > 0);
    assert.equal(rows.length, Number(log.match(/^ℹ pass (\d+)/m)?.[1]));
    const check = async (min) => {
      const expected = rows.filter((r) => r[1] >= min);

      if (expected.length)
        await frame
          .locator('tbody tr')
          .nth(expected.length - 1)
          .waitFor();
      const actual = await frame
        .locator('tbody tr')
        .evaluateAll((rs) =>
          rs.map((r) => [r.cells[0].textContent.trim(), parseFloat(r.cells[1].textContent)]),
        );
      assert.equal(Number(await frame.locator('#total').innerText()), rows.length);
      assert.deepEqual(actual, expected);
    };
    await frame.locator('#log').waitFor();
    const special = 'literal <b> & (nested) 文字';
    await frame.locator('#log').fill('✔ ' + special + ' (1.5ms)');
    assert.equal(await frame.locator('tbody td').first().textContent(), special);
    assert.equal(await frame.locator('tbody b').count(), 0);
    await frame.locator('#log').fill(log);
    await check(0);
    for (const min of [100, 1000]) {
      await frame.locator('#min').fill(String(min));
      await check(min);
    }
    if (report) {
      await frame.locator('#search').fill('unkernel');
      assert.equal(
        await frame.locator('tbody tr').count(),
        rows.filter(([name, n]) => name.toLowerCase().includes('unkernel') && n >= 1000).length,
      );
      await frame.locator('#search').fill('');
      await frame.locator('#sort').selectOption('asc');
      const ascending = await frame.locator('tbody td:nth-child(2)').allTextContents();
      assert.deepEqual(
        ascending.map(Number),
        rows
          .filter((r) => r[1] >= 1000)
          .map((r) => r[1])
          .reverse(),
      );
      await frame.locator('#sort').selectOption('desc');
    }
    await page.click('.app-save');
    await page.fill('.save-version input[name=versionName]', 'wasm-agent · CI 慢測試分析');
    await page.click('.save-version button[type=submit]');
    await page.locator('.app-window [role=status]').filter({ hasText: '已儲存' }).waitFor();
    await page.click('.app-close');
    await page.click('#new-session');await page.click('.session-ordinary');
    await page.click('#local-sessions .shelf-open');
    await page.click('.resume-version');
    await frame.locator('#log').waitFor();
    assert(
      (await frame.locator('#log').inputValue()) === log,
      'Saved log was not restored exactly',
    );
    assert.equal(await frame.locator('#min').inputValue(), '1000');
    await check(1000);
    await frame.locator('#min').fill('500');
    await check(500);
    assert.equal(requests.length, report ? calls : 1);
    assert.equal(requests[0].model, model);
    console.log(
      'PASS live model, complete ranked results, thresholds and saved state',
      model,
      rows.length,
      rows.slice(0, 3),
    );
  } finally {
    await page.close();
  }
};
