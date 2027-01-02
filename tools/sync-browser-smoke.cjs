const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { mkdtempSync } = require('node:fs');
const { AwsClient } = require('../app/node_modules/aws4fetch');
module.exports = async ({ browser, origin, ready, fixture }) => {
  const endpoint = 'http://127.0.0.1:19847',
    bucket = 'agent-test',
    region = 'us-east-1';
  const accessKeyId = randomBytes(10).toString('hex'),
    secretAccessKey = randomBytes(24).toString('hex');
  const config = {
    endpoint,
    bucket,
    region,
    accessKeyId,
    secretAccessKey,
    syncKey: randomBytes(32).toString('base64'),
  };
  const server = spawn(
    process.env.MINIO_BINARY,
    ['server', '--address', '127.0.0.1:19847', mkdtempSync('/tmp/agent-store-')],
    {
      env: {
        ...process.env,
        MINIO_ROOT_USER: accessKeyId,
        MINIO_ROOT_PASSWORD: secretAccessKey,
        MINIO_BROWSER: 'off',
      },
      stdio: 'ignore',
    },
  );
  try {
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null) throw Error('MinIO exited');
      if (
        await fetch(endpoint + '/minio/health/ready')
          .then((r) => r.ok)
          .catch(() => false)
      )
        break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const signer = new AwsClient({ service: 's3', region, accessKeyId, secretAccessKey });
    assert.equal((await signer.fetch(endpoint + '/' + bucket, { method: 'PUT' })).status, 200);
    let code,
      expectedFingerprint,
      approveIssue = false;
    const create = async () => {
      const fix = fixture(),
        page = await browser.newPage({locale:'zh-TW'});
      page.on('pageerror', (e) => console.error(e.message));
      page.on('dialog', (d) => {
        if (d.message().startsWith('GitHub · POST')) {
          assert.match(d.message(), /private\/issues\n\nTest title\nTest body$/);
          return approveIssue ? d.accept() : d.dismiss();
        }
        if (d.message().startsWith('請核對新裝置指紋')) {
          assert.equal(d.message().split('\n').at(-1), expectedFingerprint);
          expectedFingerprint = undefined;
        }
        return d.accept(d.type() === 'prompt' ? code : undefined);
      });
      await page.goto(origin);
      await ready(page);
      await page.evaluate((v) => localStorage.setItem('wasm-agent/vault/v1', v), fix.vault);
      const unlock = async (gated = false) => {
        await ready(page);
        await page.fill('#key', fix.recovery);
        await page.click('#recovery');
        await page.waitForSelector(gated ? '#cloud-open' : '#prompt');
      };
      await page.reload();
      await unlock();
      const file = (value) =>
        page.evaluate(async (v) => {
          let d = await navigator.storage.getDirectory();
          for (const part of ['wasm-agent', 'workspace'])
            d = await d.getDirectoryHandle(part, { create: true });
          const f = await d.getFileHandle('private.txt', { create: true });
          if (v) {
            const w = await f.createWritable();
            await w.write(v);
            await w.close();
          }
          return (await f.getFile()).text();
        }, value);
      let first = true;
      const sync = async (replacement, rotate = false) => {
        await page.click('#settings-toggle');
        await page.getByRole('tab', { name: '應用程式' }).click();
        if (first && page === a.page) {
          await page.click('#sync-references summary');
          await page.selectOption('#theme', 'light');
          await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
          await page.click('#sync-export-profile');
          code = await page.inputValue('#sync-transfer-code');
          assert(code.length > 32);
        }
        if (!first && !replacement && page === b.page) {
          await page.click('#sync-references summary');
          await page.click('#sync-show-references');
          const references = await page.locator('#sync-references').innerText();
          assert(references.includes('https://plugins.example.org/tool.json'));
          assert(!references.includes('private-query'));
          assert.equal(
            await page.evaluate(() => localStorage.getItem('wasm-agent-ui-tools-v1')),
            null,
          );
          console.log('PASS plugin source reference restored without installation or URL secrets');
          await page.click('.sync-import-profile');
          await page.getByText('Provider ✓', { exact: true }).waitFor();
          console.log('PASS optional separately encrypted provider transfer');
        }
        if (!(await page.locator('#s3-sync').count())) await page.click('#workspace-sync-edit');
        const manual = page.locator('#s3-sync .sync-manual');
        if (!(await manual.evaluate(el => el.open))) await manual.locator('summary').click();
        if (first) {
          for (const [name, value] of Object.entries(config)) {
            if (page === b.page && name === 'syncKey') continue;
            await page.fill('#sync-' + name, value);
          }
          if (page === b.page) {
            const sender = a.page;
            await page.click('#s3-sync details:not(.sync-manual) summary');
            await page.getByText('產生加入請求', { exact: true }).click();
            await page.locator('#s3-sync details:not(.sync-manual) code').waitFor();
            expectedFingerprint = await page.locator('#s3-sync details:not(.sync-manual) code').innerText();
            assert.match(expectedFingerprint, /^[a-f0-9]{64}$/);
            const request = await page.inputValue('#s3-sync textarea');
            await sender.click('#settings-toggle');
            await sender.getByRole('tab', { name: '應用程式' }).click();
            await sender.click('#workspace-sync-edit');
            await sender.click('#s3-sync details:not(.sync-manual) summary');
            await sender.fill('#s3-sync textarea', request);
            await sender.getByText('核准並產生回覆', { exact: true }).click();
            await sender.waitForFunction(
              (old) => document.querySelector('#s3-sync textarea').value !== old,
              request,
            );
            assert.equal(expectedFingerprint, undefined);
            await page.fill('#s3-sync textarea', await sender.inputValue('#s3-sync textarea'));
            await sender.keyboard.press('Escape');
            await page.getByText('接收回覆', { exact: true }).click();
            await page.waitForFunction(() => !!document.querySelector('#sync-syncKey').value);
            assert.equal(await page.inputValue('#sync-syncKey'), config.syncKey);
            console.log('PASS two-Vault enrollment with matching fingerprint');
          }
        }
        if (replacement) await page.fill('#sync-syncKey', replacement);
        if (rotate && !(await page.locator('#s3-sync details:not(.sync-manual)').evaluate((el) => el.open)))
          await page.click('#s3-sync details:not(.sync-manual) summary');
        await page.locator('#sync-now').waitFor();
        const nav = page.waitForEvent('domcontentloaded', { timeout: 60000 });
        const submit = rotate
          ? page.getByText('用新鑰匙重新加密已連線的 S3 工作區').click()
          : page.click('#sync-now');
        await Promise.all([
          submit,
          Promise.race([
            nav,
            page
              .locator('#connections > pre[role=status]')
              .filter({ hasNotText: '✓' })
              .elementHandle({ timeout: 60000 })
              .then(async (el) => {
                throw Error(await el.innerText());
              }),
          ]),
        ]);
        await unlock();
        const raw = await page.evaluate(() => localStorage.getItem('wasm-agent/connections/v1'));
        assert(
          raw &&
            !raw.includes(code) &&
            !raw.includes(config.syncKey) &&
            !raw.includes(config.secretAccessKey),
        );
        console.log('reloaded file', JSON.stringify(await file()));
        first = false;
      };
      return { file, sync, page, unlock };
    };
    const a = await create(),
      b = await create();
    const p = a.page;
    await p.click('#settings-toggle');
    await p.getByRole('tab', { name: '應用程式' }).click();
    await p.click('#connections details:first-of-type summary');
    await p.getByLabel('Fine-grained PAT').fill('fake-github-fixture');
    await p.getByRole('button', { name: '存入 Vault', exact: true }).first().click();
    await p.getByText('GitHub ✓', { exact: true }).waitFor();
    let requests = 0;
    await p.route('https://api.github.com/**', (route) => {
      const req = route.request();
      assert.equal(req.url(), 'https://api.github.com/repos/company/private/issues');
      assert.equal(req.headers().authorization, 'Bearer fake-github-fixture');
      requests++;
      if (req.method() === 'POST') {
        assert(approveIssue);
        assert.deepEqual(req.postDataJSON(), { title: 'Test title', body: 'Test body' });
      }
      return route.fulfill({
        json: [{ title: 'private fixture' }],
        headers: { 'Access-Control-Allow-Origin': '*' },
      });
    });
    const output = await p.evaluate(async () => {
      const list = JSON.parse(await wasmAgentUiTools('{"action":"list"}'));
      const { name, revision } = list.find((t) => t.name === 'wasm_ui_plugin__github_read');
      return [
        JSON.stringify(list),
        await wasmAgentUiTools(
          JSON.stringify({
            action: 'call',
            name,
            revision,
            arguments: { operation: 'issues', repo: 'company/private' },
          }),
          AbortSignal.timeout(10000),
        ),
        localStorage.getItem('wasm-agent/connections/v1'),
      ];
    });
    assert.equal(requests, 1);
    assert.match(output[1], /private fixture/);
    assert(!output.join('').includes('fake-github-fixture'));
    const createIssue = () =>
      p.evaluate(async () => {
        const list = JSON.parse(await wasmAgentUiTools('{"action":"list"}'));
        const { name, revision } = list.find((t) => t.name === 'wasm_ui_plugin__github_issue');
        return wasmAgentUiTools(
          JSON.stringify({
            action: 'call',
            name,
            revision,
            arguments: { repo: 'company/private', title: 'Test title', body: 'Test body' },
          }),
          AbortSignal.timeout(10000),
        );
      });
    await assert.rejects(createIssue(), /Cancelled/);
    assert.equal(requests, 1);
    approveIssue = true;
    assert.match(await createIssue(), /private fixture/);
    assert.equal(requests, 2);
    console.log(
      'PASS GitHub denied write made zero requests, approved write made one (controlled endpoint)',
    );
    if (await p.locator('#s3-sync').count()) await p.click('#workspace-sync-edit');
    await p.locator('#workspace-sync-provider').selectOption('drive');
    await p.click('#workspace-sync-edit');
    await p.locator('#drive-sync').getByText('產生鑰匙', { exact: true }).click();
    assert(await p.locator('#drive-sync input[type=password]').last().inputValue());
    assert.equal(await p.locator('#sync-syncKey').count(), 0);
    await p.getByLabel('Public OAuth Client ID', { exact: true }).fill('public-fixture');
    let challenge;
    await p.context().route('https://accounts.google.com/**', (route) => {
      const q = new URL(route.request().url()).searchParams;
      challenge = q.get('code_challenge');
      assert.equal(q.get('scope'), 'https://www.googleapis.com/auth/drive.appdata');
      return route.fulfill({
        status: 302,
        headers: {
          location: q.get('redirect_uri') + '?state=' + q.get('state') + '&code=verified',
        },
      });
    });
    await p.route('https://oauth2.googleapis.com/token', (route) => {
      const q = new URLSearchParams(route.request().postData());
      assert.equal(
        require('node:crypto')
          .createHash('sha256')
          .update(q.get('code_verifier'))
          .digest('base64url'),
        challenge,
      );
      assert.equal(q.get('code'), 'verified');
      return route.fulfill({
        headers: { 'Access-Control-Allow-Origin': '*' },
        json: {
          access_token: 'fixture-token',
          scope: 'https://www.googleapis.com/auth/drive.appdata',
        },
      });
    });
    await p.click('#drive-login');
    await p.waitForFunction(
      () => document.querySelector('#drive-sync input[type=password]').value === 'fixture-token',
    );
    await p.keyboard.press('Escape');
    console.log('PASS GitHub tool and OAuth PKCE popup (controlled provider endpoints)');

    await a.page.route('**/v1/chat/completions', (r) =>
      r.fulfill({
        contentType: 'text/event-stream',
        body: 'data: {"choices":[{"delta":{"content":"SYNC-CHAT-OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      }),
    );
    await a.page.fill('#prompt', 'SYNC-QUESTION');
    await a.page.click('#send');
    await a.page.getByText('SYNC-CHAT-OK', { exact: true }).first().waitFor();
    await a.page.evaluate(() =>
      localStorage.setItem(
        'wasm-agent-ui-tools-v1',
        JSON.stringify([
          { id: 'example', source: 'https://plugins.example.org/tool.json', enabled: true },
          { id: 'private', source: 'https://plugins.example.org/tool.json?private-query' },
        ]),
      ),
    );
    let interrupted = false,
      replay = false;
    await a.page.route(endpoint + '/' + bucket + '/wasm-agent/head', async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      if (interrupted) {
        replay = true;
        return route.continue();
      }
      const response = await route.fetch();
      assert(response.ok());
      interrupted = true;
      await route.abort('connectionreset');
    });
    await a.file('one\n2\n3\nfour');
    await a.sync();
    assert(interrupted && replay);
    console.log('PASS lost head response after real MinIO commit and conditional retry');
    await b.sync();
    assert.equal(await b.page.evaluate(() => document.documentElement.dataset.theme), 'light');
    console.log('PASS fresh device restored remote theme');
    assert.equal(await b.file(), 'one\n2\n3\nfour');
    if (!(await b.page.getByText('SYNC-CHAT-OK', { exact: true }).first().isVisible())) {
      console.log('sessions on B', await b.page.locator('#local-session-items').innerText());
      await b.page
        .locator('#local-session-items')
        .getByText('SYNC-QUESTION', { exact: false })
        .first()
        .click();
    }
    await b.page.getByText('SYNC-CHAT-OK', { exact: true }).first().waitFor();
    await a.file('A\n2\n3\nfour');
    await b.file('one\n2\n3\nB');
    await a.sync();
    await b.sync();
    await a.sync();
    assert.equal(await a.file(), 'A\n2\n3\nB');
    assert.equal(await b.file(), await a.file());
    const replacement = randomBytes(32).toString('base64');
    await b.file('A\n2\n3\noffline');
    await a.file('rotated\n2\n3\nB');
    await a.sync(replacement, true);
    await b.sync(replacement);
    await a.sync();
    assert.equal(await b.file(), 'rotated\n2\n3\noffline');
    assert.equal(await a.file(), await b.file());
    console.log('PASS offline three-way merge after key rotation');
    console.log(
      'PASS Linux MinIO, SigV4, browser CORS, separate Vaults, restored chat and offline merge',
    );
    const head = endpoint + '/' + bucket + '/wasm-agent/head';
    await a.page.unroute(head);
    await require('./cloud-session-e2e.cjs')(a,b,'s3',replacement, async value=>{
      if(value) await a.page.route(head,route=>route.fulfill({status:403,headers:{'Access-Control-Allow-Origin':'*'}}));
      else await a.page.unroute(head);
    });
  } finally {
    server.kill();
  }
};
