const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

module.exports = async ({ chromium, origin, ready, fix }) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'app-sessions-'));
  const dir = process.env.APP_SESSION_VIDEO;
  const viewport = { width: 1366, height: 850 };
  if (dir) fs.mkdirSync(dir, { recursive: true });
  let ctx, page, frame, video;
  const calls = [],
    errors = [];
  let inFlight;
  const started = new Promise((resolve) => {
    inFlight = resolve;
  });
  const shot = async (name) => {
    await video.mark(page, name, 4800);
    if (!dir) return;
    await page.waitForTimeout(1400);
    await page.screenshot({ path: path.join(dir, name + '.png') });
  };
  const runId = () => page.locator('.app-run').getAttribute('data-session');
  const start = async () => {
    video = require('./e2e-video.cjs').recording('restart', viewport);
    ctx = await chromium.launchPersistentContext(profile, {
      headless: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE,
      args: ['--no-sandbox'],
      viewport,
      locale: 'zh-TW',
      recordVideo: dir ? { dir, size: viewport } : video.options.recordVideo,
    });
    page = ctx.pages()[0];
    await video.mark(page, 'start');
    if (dir) console.log('recording', await page.video().path());
    page.setDefaultTimeout(process.env.E2E_VIDEO_DIR ? 65000 : 20000);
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
    frame = page.frameLocator('.app-run iframe').frameLocator('iframe[data-preview-guest]');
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
    await page.click('.sheet-close');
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
    await video.mark(page, '03-alt', 4100);
    await checkpoint();
    await page.click('.app-close');
    await page.locator('.app-run[data-session="' + a + '"]').waitFor();
    await frame.locator('.team-form').waitFor();
    assert.equal(await runId(), a);
    assert.match(await frame.locator('[name=brief]').inputValue(), /IT leaders/);
    await video.mark(page, '03-original', 3200);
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
    await page.locator('.app-designer').waitFor();
    await page.click('.design-flow');
    const roles = page.locator('.workflow-map [data-kind=skill]');
    await roles.first().waitFor();
    assert.equal(await roles.count(), 14);
    await shot('06-flow');
    await page.click('.design-back');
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
    await video.mark(page, '09-wait', 3800);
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
      for await (const handle of dir.values())
        files.push([handle.name, await (await handle.getFile()).text()]);
      return files;
    });
    for (const [pattern, expected] of [
      [/^[a-f0-9]{32}$/, 2],
      [/\.app$/, 2],
      [/\.draft$/, 1],
    ]) {
      assert.equal(records.filter(([name]) => pattern.test(name)).length, expected);
    }
    assert(!records.join('').includes('IT leaders'));
    await video.mark(page, '11-verified', 5000);
    console.log(
      'PASS separate app sessions, persistent browser restart, pause without replay, template flow, sidebar, mobile, encrypted progress',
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
