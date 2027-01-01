// Integration test: real bundled UI, WIT component and CodeMirror against OPFS.
const assert = require('node:assert/strict'),
  fs = require('node:fs'),
  path = require('node:path'),
  http = require('node:http'),
  cp = require('node:child_process');
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const dist = path.resolve(process.env.EDITOR_DIST || '/tmp/wasm-agent-editor-new'),
  scope = '/local/wasm-agent/';
const server = http.createServer((req, res) => {
  const rel =
      decodeURIComponent(new URL(req.url, 'http://x').pathname.slice(scope.length)) || 'index.html',
    file = path.resolve(dist, rel);
  if (!file.startsWith(dist + path.sep) || !fs.existsSync(file)) {
    res.writeHead(404);
    return res.end();
  }
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader(
    'Content-Type',
    file.endsWith('.js')
      ? 'text/javascript'
      : file.endsWith('.wasm')
        ? 'application/wasm'
        : file.endsWith('.json')
          ? 'application/json'
          : file.endsWith('.css')
            ? 'text/css'
            : file.endsWith('.html')
              ? 'text/html'
              : 'application/octet-stream',
  );
  res.end(fs.readFileSync(file));
});
(async () => {
  let browser;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = 'http://127.0.0.1:' + server.address().port;
  try {
    const fixture = JSON.parse(
      cp.execFileSync(
        'cargo',
        ['run', '--quiet', '--offline', '-p', 'broker', '--example', 'ui_fixture', '--', origin + '/v1'],
        { encoding: 'utf8' },
      ),
    );
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE,
      args: ['--no-sandbox'],
    });
    const context = await browser.newContext({locale:'zh-TW'});
    await context.addInitScript((v) => {
      localStorage.setItem('wasm-agent/vault/v1', v);
      localStorage.setItem('wasm-agent-editor-kind', 'code');
    }, fixture.vault);
    const page = await context.newPage(),
      errors = [];
    page.on('pageerror', (e) => {
      errors.push(e.message);
      if (process.env.EDITOR_TRACE) console.error(e);
    });
    page.on('console', (m) => {
      if (process.env.EDITOR_TRACE) console.error(m.type(), m.text());
    });
    await page.goto(origin + scope);
    await page.waitForFunction(
      () =>
        navigator.serviceWorker.controller && document.documentElement.dataset.clientReady === 'true',
    );
    await page.locator('#key').fill(fixture.recovery);
    await page.locator('#recovery').click();
    if (process.env.EDITOR_TRACE) {
      await page.waitForTimeout(5000);
      console.error(
        'STATUS',
        await page.locator('#status').allTextContents(),
        await page.locator('[role=alert]').allTextContents(),
        await page.locator('#auth').innerText(),
      );
    }
    await page.locator('#prompt').waitFor();
    await page.evaluate(async () => {
      let d = await navigator.storage.getDirectory();
      for (const p of ['wasm-agent', 'workspace']) d = await d.getDirectoryHandle(p, { create: true });
      const sd = await (
        await (
          await d.getDirectoryHandle('.agents', { create: true })
        ).getDirectoryHandle('skills', { create: true })
      ).getDirectoryHandle('check', { create: true });
      const sh = await sd.getFileHandle('SKILL.md', { create: true }),
        sw = await sh.createWritable();
      await sw.write('---\nname: check\ndescription: test\n---\nTest');
      await sw.close();
      const h = await d.getFileHandle('example.md', { create: true }),
        w = await h.createWritable();
      await w.write('# Title\r\nText\r\n');
      await w.close();
    });
    await page.locator('#settings-toggle').click();
    await page.getByRole('tab', { name: '提示詞' }).click();
    await page.getByText('技能', { exact: true }).click();
    await page.getByRole('textbox', { name: '已發現的工作區檔案' }).click();
    await page.getByRole('option', { name: '.agents/skills/check/SKILL.md' }).click();
    await page.getByRole('textbox', { name: '設定內容' }).waitFor();
    await page.locator('#settings-close').click();
    await page.locator('#editor-toggle').click();
    const iframe = page.frameLocator('.workspace-editor-panel iframe');
    await iframe.locator('.code-files button', { hasText: 'example.md' }).click();
    await iframe.locator('.cm-lineNumbers').waitFor();
    assert((await iframe.locator('.cm-content').innerText()).includes('Title'));
    await iframe.locator('.cm-content').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('hello');
    const dirty = iframe.locator('.code-bar span').filter({hasText: 'example.md *'});
    await dirty.waitFor();
    await page.keyboard.press('Control+s');
    await dirty.waitFor({state:'hidden'});
    const content = await page.evaluate(async () => {
      let directory = await navigator.storage.getDirectory();
      for (const part of ['wasm-agent', 'workspace'])
        directory = await directory.getDirectoryHandle(part);
      const handle = await directory.getFileHandle('example.md');
      return (await handle.getFile()).text();
    });
    assert(content.includes('hello'));
    assert(content.includes('\r\n'));
    const result = await page.evaluate(async () => {
      const signal = AbortSignal.timeout(15000);
      const tools = JSON.parse(await wasmAgentUiTools(JSON.stringify({ action: 'list' }), signal));
      const item = tools.find((x) => x.name === 'wasm_ui_text_editor__open');
      if (!item) throw Error('editor tool missing');
      return JSON.parse(
        await wasmAgentUiTools(
          JSON.stringify({
            action: 'call',
            name: item.name,
            revision: item.revision,
            arguments: { path: 'example.md' },
          }),
          signal,
        ),
      );
    });
    assert.equal(result.path, 'example.md');
    assert.deepEqual(errors, []);
    console.log(
      'CodeMirror WIT editor: real browser, agent tool, workspace read/write, line numbers, CRLF: passed',
    );
    await context.close();
  } finally {
    if (browser) await browser.close();
    server.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
