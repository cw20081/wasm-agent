// Real Chromium extension, disposable browser profile and controlled OAuth/API endpoints.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const path = require('node:path');
module.exports = async ({ chromium, origin, ready, fix }) => {
  const extension = path.resolve('extension');
  const ctx = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
  });
  const p = await ctx.newPage();
  try {
    const worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    await p.goto(new URL('/options.html', worker.url()).href);
    await p.evaluate((origin) => chrome.storage.local.set({ appOrigins: [origin] }), origin);
    await p.addInitScript((v) => {
      if (location.protocol === 'http:') localStorage.setItem('wasm-agent/vault/v1', v);
    }, fix.vault);
    await p.goto(origin);
    await ready(p);
    await p.fill('#key', fix.recovery);
    await p.click('#recovery');
    await p.waitForSelector('#send:enabled');
    await p.waitForFunction(() => globalThis.wasmAgentCompanions?.extensionGuestHttp);
    let loginURL;
    await ctx.route('https://auth.openai.com/api/accounts/authorize**', (r) => {
      loginURL = new URL(r.request().url());
      return r.fulfill({ contentType: 'text/html', body: 'test authorization' });
    });
    await ctx.route('http://127.0.0.1:1455/**', (r) =>
      r.fulfill({ contentType: 'text/html', body: 'fixture' }),
    );
    const popup = ctx.waitForEvent('page');
    await p.evaluate(() => {
      window.result = null;
      wasmAgentPlan('auto', 'login', JSON.stringify({ host_id: 'test-host' })).then(
        (r) => (window.result = JSON.parse(r)),
        (e) => (window.result = { error: e.message }),
      );
    });
    const auth = await popup;
    await auth.waitForURL('https://auth.openai.com/**');
    const params = loginURL.searchParams;
    assert.equal(params.get('code_challenge_method'), 'S256');
    const callback = params.get('redirect_uri');
    assert.equal(callback, 'http://127.0.0.1:1455/auth/callback');
    for (const url of [
      callback + '?state=wrong',
      callback + '-other?state=' + params.get('state'),
    ]) {
      await auth.goto(url + '&client_id=oaiapp_fixture&code=bad');
      assert.equal(await p.evaluate(() => window.result), null);
    }
    await auth
      .goto(callback + '?state=' + params.get('state') + '&client_id=oaiapp_fixture&code=test-code')
      .catch(() => {});
    await p.waitForFunction(() => window.result !== null);
    const result = await p.evaluate(() => window.result);
    assert.equal(result.code, 'test-code');
    assert.equal(result.nonce, params.get('nonce'));
    assert.equal(
      createHash('sha256').update(result.code_verifier).digest('base64url'),
      params.get('code_challenge'),
    );
    console.log(
      'PASS Codex extension callback tab, wrong state/path rejected, nonce and S256 verified (controlled issuer)',
    );
    // Chromium extension network requests do not consistently reach context.route.
    // Substitute only the issuer at the worker fetch boundary.
    await worker.evaluate(() => {
      const real = globalThis.fetch;
      globalThis.calls = [];
      globalThis.fetch = async (url, options) => {
        if (!String(url).startsWith('https://github.com/')) return real(url, options);
        const form = Object.fromEntries(
          new URLSearchParams(new TextDecoder().decode(options.body)),
        );
        calls.push({ url, method: options.method, form });
        const response = Response.json(
          url.endsWith('/device/code')
            ? {
                verification_uri: 'https://github.com/login/device',
                user_code: 'TEST-CODE',
                device_code: 'private-code',
                expires_in: 60,
                interval: 5,
              }
            : { access_token: 'fixture-access', scope: 'repo', expires_in: 120 },
        );
        return Object.defineProperty(response, 'url', { value: url });
      };
    });
    await p.click('#settings-toggle');
    await p.getByRole('tab', { name: '應用程式' }).click();
    const panel = p.locator('#connections');
    await panel.getByText('GitHub', { exact: true }).click();
    await panel.getByLabel('OAuth Client ID', { exact: true }).fill('fixture-client');
    const start = panel.getByText('GitHub Device Flow (repo)');
    await start.click();
    await panel.getByText('TEST-CODE').waitFor();
    await panel.getByText('取消', { exact: true }).click();
    await panel.getByText('TEST-CODE').waitFor({ state: 'detached', timeout: 1500 });
    await start.click();
    await panel.getByText('GitHub ✓').waitFor();
    const begin = {
      url: 'https://github.com/login/device/code',
      method: 'POST',
      form: { client_id: 'fixture-client', scope: 'repo' },
    };
    assert.deepEqual(await worker.evaluate(() => globalThis.calls), [
      begin,
      begin,
      {
        url: 'https://github.com/login/oauth/access_token',
        method: 'POST',
        form: {
          client_id: 'fixture-client',
          device_code: 'private-code',
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        },
      },
    ]);
    let status = 200;
    await p.route('https://api.github.com/**', (r) => {
      assert.equal(r.request().headers().authorization, 'Bearer fixture-access');
      assert.equal(r.request().url(), 'https://api.github.com/user/repos');
      return r.fulfill({
        status,
        json: [{ private: true, name: 'test-private-repo' }],
        headers: { 'Access-Control-Allow-Origin': '*' },
      });
    });
    for (const [httpStatus, expected] of [
      [200, 'test-private-repo'],
      [403, 'GitHub HTTP 403'],
      [401, 'GitHub HTTP 401'],
      [200, 'Reconnect GitHub'],
    ]) {
      status = httpStatus;
      await panel.getByText('讀取', { exact: true }).click();
      await panel.locator('pre[role=status]').filter({ hasText: expected }).waitFor();
    }
    await p.unroute('https://api.github.com/**');
    let issued = 0;
    await p.route(origin + '/api/github/installation-token', (r) => {
      assert.equal(r.request().method(), 'POST');
      assert.equal(r.request().headers()['x-wasm-agent-request'], 'github-installation');
      assert.deepEqual(r.request().postDataJSON(), {});
      issued++;
      return r.fulfill({
        json: {
          token: 'short-installation',
          expires_at: new Date(Date.now() + (issued === 1 ? -10000 : 300000)).toISOString(),
        },
      });
    });
    await p.route('https://api.github.com/**', (r) => {
      assert.equal(r.request().headers().authorization, 'Bearer short-installation');
      assert.equal(r.request().url(), 'https://api.github.com/installation/repositories');
      return r.fulfill({
        json: { repositories: [{ name: 'installation-private' }] },
        headers: { 'Access-Control-Allow-Origin': '*' },
      });
    });
    const appLogin = panel.getByText('GitHub App · 企業授權服務');
    await appLogin.click();
    await panel.getByText('Invalid installation token or expiry').waitFor();
    await appLogin.click();
    await panel.getByText('GitHub App ✓').waitFor();
    await panel.getByText('讀取', { exact: true }).click();
    await panel.locator('pre[role=status]').filter({ hasText: 'installation-private' }).waitFor();
    assert.equal(issued, 2);
    await p.unroute('https://api.github.com/**');
    const reads = [];
    await p.route('https://api.github.com/**', (r) => {
      assert.equal(r.request().headers().authorization, 'Bearer short-installation');
      assert.equal(r.request().method(), 'GET');
      const path = new URL(r.request().url()).pathname;
      reads.push(path);
      return r.fulfill({ json: { path }, headers: { 'Access-Control-Allow-Origin': '*' } });
    });
    await panel.getByLabel('owner/repo', { exact: true }).fill('test/private');
    const paths = [
      '/repos/test/private',
      '/repos/test/private/issues',
      '/repos/test/private/pulls',
      '/repos/test/private/actions/runs',
    ];
    for (const [i, op] of ['repository', 'issues', 'pulls', 'actions'].entries()) {
      await panel.locator('details:first-of-type select').selectOption(op);
      await panel.getByText('讀取', { exact: true }).click();
      await panel.locator('pre[role=status]').filter({ hasText: paths[i] }).waitFor();
    }
    assert.deepEqual(reads, paths);
    console.log(
      'PASS GitHub repository, issues, pulls and Actions via restricted credential (controlled API)',
    );
    console.log(
      'PASS same-origin GitHub App broker, invalid expiry and restricted installation list (controlled API)',
    );
    console.log(
      'PASS real extension GitHub Device Flow cancel/retry, private repository, 403, 401 and local credential removal (controlled API)',
    );
  } catch (e) {
    console.error(await p.locator('#connections > pre').allTextContents());
    throw e;
  } finally {
    await ctx.close();
  }
};
