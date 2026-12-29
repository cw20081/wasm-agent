const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

module.exports = async ({ chromium, origin, ready, fix }) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'app-sessions-'));
  const dir = process.env.APP_SESSION_VIDEO;
  const viewport = { width: 1366, height: 850 };
  if (dir) fs.mkdirSync(dir, { recursive: true });
  let ctx, page, frame;
  const calls = [],
    errors = [];
  let inFlight;
  const started = new Promise((resolve) => {
    inFlight = resolve;
  });
  const shot = async (name) => {
    if (!dir) return;
    await page.waitForTimeout(1400);
    await page.screenshot({ path: path.join(dir, name + '.png') });
  };
  const runId = () => page.locator('.app-run').getAttribute('data-session');
  const start = async () => {
    ctx = await chromium.launchPersistentContext(profile, {
      headless: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE,
      args: ['--no-sandbox'],
      viewport,
      locale: 'zh-TW',
      recordVideo: dir ? { dir, size: viewport } : undefined,
    });
    page = ctx.pages()[0];
    if (dir) console.log('recording', await page.video().path());
    page.setDefaultTimeout(20000);
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('dialog', (d) => d.accept());
    await page.addInitScript((v) => {
      if (top === window && !localStorage.getItem('wasm-agent/vault/v1'))
        localStorage.setItem('wasm-agent/vault/v1', v);
    }, fix.vault);
    await page.route('**/v1/chat/completions', async (route) => {
      const request = route.request().postDataJSON();
      calls.push(request);
      if (calls.length === 2) {
        inFlight();
        return;
      }
      const event = {
        choices: [{ index: 0, delta: { content: 'Pilot for IT leads.' }, finish_reason: 'stop' }],
      };
      if (calls.length === 1) await frame.locator('#pause').click();
      await route.fulfill({
        contentType: 'text/event-stream',
        body: 'data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n',
      });
    });
    await page.goto(origin);
    await ready(page);
    await page.fill('#key', fix.recovery);
    await page.click('#recovery');
    await page.locator('#workspace:visible').waitFor();
    frame = page.frameLocator('.app-run iframe');
  };
  const checkpoint = async () => {
    await page.waitForTimeout(300);
    await page.locator('.app-run [data-progress=saved]').waitFor();
  };
  const launch = async () => {
    await page.click('#local-sessions .shelf-open');
    await page.locator('.app-library').waitFor();
    await page.click('[data-app=campaign]');
    await frame.locator('.team-form').waitFor();
    assert.equal(await page.locator('dialog[open],#prompt').count(), 0);
    return runId();
  };
  try {
    await start();
    await page.fill('#prompt', 'private parent draft');
    await page.click('#local-sessions .shelf-open');
    await page.getByText('範本', { exact: true }).waitFor();
    await shot('01-library');
    await page.click('.project-create');
    await page
      .locator('.project-planner textarea:visible')
      .first()
      .fill('規劃企業試用活動\n驗證廣告預算分配\n交付各渠道文案');
    await page
      .locator('.project-planner textarea:visible')
      .last()
      .fill('產品簡報\n分派角色\n審核\n產出提案');
    await shot('02-studio');
    await page.click('.save-design');
    await page.getByText('已加密儲存草稿').waitFor();
    await page.click('.studio-back');
    await page.click('#local-sessions .shelf-open');
    await page.click('.project-create');
    assert.match(
      await page.locator('.project-planner textarea:visible').first().inputValue(),
      /企業試用活動/,
    );
    await page.click('.studio-back');
    const a = await launch();
    await page.click('.run-chat');
    assert.equal(await page.inputValue('#prompt'), '');
    await page.click('.app-return');
    for (const [name, value] of Object.entries({
      brief: 'Invite IT leaders to pilot an internal AI assistant.',
      budget: '150000',
      cta: 'Request a pilot',
    }))
      await frame.locator('[name=' + name + ']').fill(value);
    await checkpoint();
    await shot('03-run');
    const b = await launch();
    assert.notEqual(a, b);
    assert.equal(await frame.locator('[name=brief]').inputValue(), '');
    await frame.locator('[name=brief]').fill('Second launch');
    await checkpoint();
    await page.click('.app-close');
    await page.locator('.app-run[data-session="' + a + '"]').waitFor();
    await frame.locator('.team-form').waitFor();
    assert.equal(await runId(), a);
    assert.match(await frame.locator('[name=brief]').inputValue(), /IT leaders/);
    await frame.locator('#submit').click();
    await frame.locator('#resume').waitFor();
    await checkpoint();
    assert.equal(calls.length, 1);
    await shot('04-paused');
    await ctx.close();
    await start();
    await frame.locator('#resume').waitFor();
    assert.equal(await runId(), a);
    assert.equal(await frame.locator('#outputs section').count(), 1);
    assert.equal(calls.length, 1);
    await shot('05-recovered');
    await page.click('.run-chat');
    await page.locator('#prompt').waitFor();
    await page.click('.app-return');
    await frame.locator('#resume').waitFor();
    await page.click('.run-edit');
    await shot('06-editor');
    await page.locator('.studio-tabs button').filter({ hasText: 'index.html' }).click();
    const html = page.locator('.studio-editor textarea');
    await html.fill((await html.inputValue()).replace('<body>', '<body><h2>企業試用計畫 · 第二版</h2>'));
    await page.fill('.app-studio input', '企業試用計畫');
    await page.click('.studio-preview');
    await page.frameLocator('dialog.app-window iframe').getByText('企業試用計畫 · 第二版').waitFor();
    await shot('07-preview');
    await page.click('.app-close');
    await page.click('.studio-launch');
    await frame.getByText('企業試用計畫 · 第二版').waitFor();
    const c = await runId();
    assert.notEqual(c, a);
    assert.equal(await frame.locator('[name=brief]').inputValue(), '');
    await shot('08-copy');
    await page.click('#new-session');
    await page.locator('#prompt').waitFor();
    await page.locator('#local-session-items [data-title="企業試用計畫"]').click();
    await frame.getByText('企業試用計畫 · 第二版').waitFor();
    assert.equal(await runId(), c);
    await page.click('.app-close');
    await frame.locator('#resume').waitFor();
    assert.equal(await runId(), a);
    assert.equal(await frame.locator('h2').count(), 0);
    assert.equal(calls.length, 1);
    await page.setViewportSize({ width: 390, height: 780 });
    assert(await page.locator('.app-run').evaluate((el) => el.scrollWidth <= el.clientWidth));
    await shot('09-mobile');
    await page.setViewportSize(viewport);
    // Close the browser before a reply. A missing completion is ambiguous:
    // no repeat until the user has inspected the prior session.
    await frame.locator('#resume').click();
    await Promise.race([
      started,
      page
        .locator('.run-warning')
        .waitFor()
        .then(() => {
          throw Error('No request');
        }),
    ]);
    await ctx.close();
    await start();
    await page.locator('.run-warning').waitFor();
    assert.equal(await runId(), a);
    assert.equal(calls.length, 2);
    assert.equal(await frame.locator('#outputs section').count(), 1);
    await shot('10-interrupted');
    await page.click('.run-warning button');
    await checkpoint();
    assert.equal(calls.length, 2);
    assert.deepEqual(errors, []);
    const records = await page.evaluate(async () => {
      let dir = await navigator.storage.getDirectory();
      for (const name of ['wasm-agent', 'app-runs']) dir = await dir.getDirectoryHandle(name);
      const files = [];
      for await (const handle of dir.values()) files.push(await (await handle.getFile()).text());
      return files;
    });
    assert(records.length >= 6);
    assert(!records.join('').includes('IT leaders'));
    console.log(
      'PASS separate app sessions, persistent browser restart, pause without replay, edit, preview, copy, sidebar, mobile, encrypted progress',
    );
  } catch (error) {
    console.log(errors, (await page.innerText('body')).slice(-950), calls.length);
    if (dir) await page.screenshot({ path: path.join(dir, 'failed.png') });
    throw error;
  } finally {
    await ctx?.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
};
