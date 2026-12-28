const assert = require('node:assert/strict');

module.exports = async function cloudSessions(a, b, provider, secret, fault) {
  async function settings({ page }) {
    await page.click('#settings-toggle');
    await page.getByRole('tab', { name: '應用程式' }).click();
  }
  async function action(device, selector, gated = false) {
    const { page } = device;
    try {
      await Promise.all([
        page.waitForEvent('domcontentloaded', { timeout: 20000 }),
        page.click(selector),
      ]);
      await device.unlock(gated);
    } catch (e) {
      console.error(selector, (await page.innerText('body')).slice(-550));
      throw e;
    }
  }
  async function enroll(device) {
    await settings(device);
    const picker = device.page.locator('#workspace-sync-provider');
    if (await picker.count()) await picker.selectOption(provider);
    await device.page.click('#workspace-sync-edit');
    await device.page.click('#' + provider + '-sync .sync-manual > summary');
  }
  await enroll(a);
  await action(a, '#cloud-' + provider);
  const blob = await a.page.evaluate(() => localStorage.getItem('wasm-agent/cloud-session/v2'));
  assert(blob && !blob.includes(secret));
  await a.page.reload();
  await a.unlock();
  await enroll(b);
  const manual =
    provider === 's3'
      ? b.page.locator('#sync-now')
      : b.panel.getByText('同步並重開', { exact: true });
  await manual.click();
  await b.page
    .locator('#connections > pre')
    .filter({ hasText: 'exclusive cloud session' })
    .waitFor();
  await b.page.click('#cloud-' + provider);
  await b.page.getByText('其他裝置正在使用此雲端工作區').waitFor();
  assert.equal(await b.page.locator('#prompt').count(), 0);
  // Declining recovery must leave the waiting device free to disconnect.
  const handlers = b.page.listeners('dialog');
  b.page.removeAllListeners('dialog');
  b.page.once('dialog', dialog => dialog.dismiss());
  await b.page.click('#cloud-recover');
  await b.page.waitForSelector('#cloud-open:enabled');
  for (const handler of handlers) b.page.on('dialog',handler);
  assert(await b.page.isVisible('#cloud-detach'));
  await a.file('exclusive one');
  await settings(a);
  await fault(true);
  await a.page.click('#cloud-release');
  await a.page.waitForSelector('#cloud-open:enabled');
  await fault(false);
  await a.page.reload();
  await a.unlock(true);
  await a.page.getByText('重試交接').waitFor();
  await b.page.click('#cloud-open');
  await b.page.getByText('其他裝置正在使用此雲端工作區').waitFor();
  await action(a, '#cloud-open', true);
  await action(b, '#cloud-open');
  assert.equal(await b.file(), 'exclusive one');
  await b.file('exclusive two');
  // Hold the real broker's response until the UI has asked to hand off.
  const started = b.page.waitForRequest('**/v1/chat/completions'),
    finish = Promise.withResolvers();
  let requests = 0;
  await b.page.route('**/v1/chat/completions', async (route) => {
    requests++;
    await finish.promise;
    await route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: {"choices":[{"delta":{"content":"HANDOFF-COMPLETE"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    });
  });
  await b.page.fill('#prompt', 'HANDOFF-QUESTION');
  await b.page.click('#send');
  await started;
  await settings(b);
  await b.page.click('#cloud-release');
  await b.page.waitForSelector('#cloud-draining');
  assert.equal(await b.page.isDisabled('#send'), true);
  await a.page.click('#cloud-open');
  await a.page.getByText('其他裝置正在使用此雲端工作區').waitFor();
  const done = b.page.waitForEvent('domcontentloaded');
  finish.resolve();
  await done;
  await b.unlock(true);
  assert.equal(requests, 1);
  await action(a, '#cloud-open');
  const reply = a.page.getByText('HANDOFF-COMPLETE', { exact: true }).first();
  if (!(await reply.isVisible()))
    await a.page
      .locator('#local-session-items')
      .getByText('HANDOFF-QUESTION', { exact: false })
      .first()
      .click();
  await reply.waitFor();
  console.log('PASS', provider, 'in-flight task drained once and final reply synced');
  assert.equal(await a.file(), 'exclusive two');
  const address = a.page.url();
  await a.page.goto('about:blank');
  await b.page.click('#cloud-open');
  await b.page.getByText('其他裝置正在使用此雲端工作區').waitFor();
  await action(b, '#cloud-recover');
  await a.page.goto(address);
  await a.unlock(true);
  await a.page.getByText('工作階段已更換，請重新開啟工作區。').waitFor();
  assert.equal(await a.page.locator('#prompt').count(), 0);
  await a.page.click('#cloud-open');
  await a.page.getByText('其他裝置正在使用此雲端工作區').waitFor();
  assert.equal(await b.file(), 'exclusive two');
  await settings(b);
  await action(b, '#cloud-release', true);
  await action(b, '#cloud-detach');
  assert.equal(
    await b.page.evaluate(() => localStorage.getItem('wasm-agent/cloud-session/v2')),
    null,
  );
  console.log(
    'PASS',
    provider,
    'exclusive enrollment, restart, contention, failed release, retry, two handoffs, explicit recovery and detach',
  );
};
