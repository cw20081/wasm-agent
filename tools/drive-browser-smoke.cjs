// DRIVE_E2E=1 node tools/backup-browser-smoke.cjs
// Real app, independent browser Vaults and OPFS. Google endpoints are controlled.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

module.exports = async ({ browser, origin, ready, fixture }) => {
  const key = randomBytes(32).toString('base64');
  const head = 'index1234';
  const storage = new Map([[head, Buffer.alloc(0)]]);
  let revision = 0,
    conflict = false,
    revoked = false;
  async function api(route) {
    const req = route.request(),
      url = new URL(req.url());
    const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'ETag' };
    const respond = (options) =>
      route.fulfill({ ...options, headers: { ...headers, ...options.headers } });
    if (revoked || req.headers().authorization !== 'Bearer active') return respond({ status: 401 });
    if (req.method() === 'POST' && !url.pathname.startsWith('/upload')) {
      assert.deepEqual(req.postDataJSON().parents, ['appDataFolder']);
      return respond({ json: { id: head } });
    }
    if (req.method() === 'POST') {
      const data = req.postDataBuffer();
      const metadata = data
        .subarray(0, data.indexOf('Content-Type: application/octet-stream'))
        .toString();
      assert.match(metadata, /appDataFolder/);
      const id = metadata.match(/"name":"([0-9a-f]{64})"/)[1];
      storage.set(
        id,
        data.subarray(data.indexOf('\r\n\r\n', metadata.length) + 4, data.lastIndexOf('\r\n--')),
      );
      return respond({ json: {} });
    }
    if (req.method() === 'PATCH') {
      if (conflict || req.headers()['if-match'] !== '"' + revision + '"')
        return respond({ status: 412 });
      storage.set(head, req.postDataBuffer());
      revision++;
      return respond({ json: {} });
    }
    if (url.searchParams.has('q')) {
      assert.equal(url.searchParams.get('spaces'), 'appDataFolder');
      const id = url.searchParams.get('q').split("'")[1];
      return respond({ json: { files: storage.has(id) ? [{ id }] : [] } });
    }
    if (url.searchParams.get('alt') === 'media') {
      const body = storage.get(url.pathname.split('/').at(-1));
      return respond({ body, headers: { ETag: '"' + revision + '"' } });
    }
    return respond({ json: { name: 'wasm-agent-v1', spaces: ['appDataFolder'] } });
  }
  async function device() {
    const fix = fixture(),
      page = await browser.newPage({locale:'zh-TW'});
    await page.route('https://www.googleapis.com/**', api);
    page.on('dialog', (d) => d.accept());
    await page.goto(origin);
    await ready(page);
    await page.evaluate((v) => localStorage.setItem('wasm-agent/vault/v1', v), fix.vault);
    await page.reload();
    async function unlock(gated = false) {
      await ready(page);
      await page.fill('#key', fix.recovery);
      await page.click('#recovery');
      await page.waitForSelector(gated ? '#cloud-open' : '#prompt');
    }
    await unlock();
    async function setup() {
      await page.click('#settings-toggle');
      await page.getByRole('tab', { name: '應用程式' }).click();
      const picker = page.locator('#workspace-sync-provider');
      if (await picker.count()) await picker.selectOption('drive');
      await page.click('#workspace-sync-edit');
      await page.click('#drive-sync .sync-manual > summary');
    }
    const panel = page.locator('#drive-sync');
    const token = panel.getByLabel('Access token');
    const press = () => panel.getByText('同步並重開', { exact: true }).click();
    const error = async (text) => {
      await press();
      const status = page.locator('#connections > pre');
      await status.waitFor();
      assert.match(await status.innerText(), typeof text === 'string' ? new RegExp(text) : text);
    };
    const sync = async () => {
      await Promise.all([page.waitForEvent('domcontentloaded', { timeout: 60000 }), press()]);
      await unlock();
    };
    const file = (value) =>
      page.evaluate(async (data) => {
        let dir = await navigator.storage.getDirectory();
        for (const part of ['wasm-agent', 'workspace'])
          dir = await dir.getDirectoryHandle(part, { create: true });
        const handle = await dir.getFileHandle('report.txt', { create: true });
        if (data) {
          const w = await handle.createWritable();
          await w.write(data);
          await w.close();
        }
        return (await handle.getFile()).text();
      }, value);
    await setup();
    await panel.locator('input[type=password]').last().fill(key);
    return { page, unlock, token, panel, sync, setup, error, file };
  }
  const a = await device();
  await a.file('first secret');
  await a.token.fill('active');
  await a.panel.getByText('建立索引', { exact: true }).click();
  await a.panel.locator('input[value="index1234"]').waitFor();
  await a.sync();
  assert.equal(revision, 1);
  for (const body of storage.values()) {
    for (const secret of ['report.txt', 'first secret', key]) assert(!body.includes(secret));
  }
  const b = await device();
  await b.panel.getByLabel('Index ID').fill(head);
  await b.token.fill('expired');
  await b.error('expired');
  await b.token.fill('active');
  await b.sync();
  assert.equal(await b.file(), 'first secret');
  await b.file('offline edit');
  await b.setup();
  await b.panel.getByLabel('Index ID').fill('different-index');
  await b.panel.locator('input[type=password]').last().fill(key);
  await b.error(/每個工作區只能使用一個同步服務|Use one workspace sync provider|ui.sync.choose_one/);
  assert.equal(revision, 2);
  await b.panel.getByLabel('Index ID').fill(head);
  revoked = true;
  await b.error('expired');
  revoked = false;
  conflict = true;
  await b.token.fill('active');
  await b.error('Concurrent');
  assert.equal(revision, 2);
  assert.equal(await b.file(), 'offline edit');
  conflict = false;
  await b.sync();
  await a.setup();
  await a.sync();
  assert.equal(await a.file(), 'offline edit');
  await require('./cloud-session-e2e.cjs')(a,b,'drive',key, value => { revoked = value; });
  console.log(
    'PASS Chromium Drive sync, expiry, revocation, reauthorization, conflict and recovery (controlled Google API)',
  );
};
