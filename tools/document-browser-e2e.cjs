const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

async function checkServerSelection(page) {
  for (const [name, port] of [['Ollama', 11434], ['LM Studio', 1234], ['llama.cpp', 8080], ['vLLM', 8000]]) {
    const url = 'http://127.0.0.1:' + port + '/v1';
    let attempts = 0;
    await page.route(url + '/models', (r) => {
      if (name === 'llama.cpp' && attempts++ === 0)
        return r.fulfill({ status: 503, json: { error: { message: 'Loading model' } } });
      return r.fulfill({ json: { data: [{ id: 'alpha' }, { id: 'beta' }] } });
    });
    await page.selectOption('#inference-server', { label: name });
    assert.equal(await page.inputValue('#provider-url'), url);
    assert.equal(await page.inputValue('#provider-model'), '');
    assert.equal(await page.isChecked('#provider-auth'), false);
    await page.click('#inference-discover');
    await page.selectOption('#inference-models', 'beta');
    if (name === 'llama.cpp') assert.equal(attempts, 2);
    assert.equal(await page.inputValue('#provider-model'), 'beta');
  }
  await page.check('#provider-auth');
  await page.fill('#provider-secret', 'only-for-this-origin');
  await page.fill('#provider-url', 'https://another.example.org/v1');
  assert.equal(await page.inputValue('#provider-secret'), '');
  assert.equal(await page.inputValue('#provider-model'), '');
  assert.equal(await page.locator('#inference-models').count(), 0);
  console.log('PASS four server presets, manual selection and credential reset on destination change');
}

async function checkFolder(page) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qa-folder-'));
  try {
    await fs.mkdir(path.join(dir, 'team'));
    await fs.writeFile(path.join(dir, 'team', 'guide.md'), 'VPN連線逾時請聯繫值班人員。\n\n'.repeat(7));
    await fs.writeFile(path.join(dir, 'credentials.json'), '{"VPN":"PRIVATE"}');
    await page.setInputFiles('#doc-folder', dir);
    await page.fill('#doc-question', 'VPN');
    await page.click('#doc-search');
    await page.waitForSelector('#excerpt-0');
    assert.equal(await page.locator('.doc-results label').count(), 7);
    assert.match(await page.innerText('#excerpt-0'), /team\/guide.md/);
    for (let i = 0; i < 6; i++) await page.check('#excerpt-' + i + ' input');
    assert(await page.isDisabled('#excerpt-6 input'));
    await page.uncheck('#excerpt-0 input');
    assert(await page.isEnabled('#excerpt-6 input'));
    await page.fill('#doc-question', '新的問題');
    assert.equal(await page.locator('#doc-send').count(), 0);
    console.log('PASS nested folder, sensitive file exclusion, six-excerpt cap and review reset');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

module.exports = async function ({ browser, origin, ready }) {
  const managed = process.env.DOCUMENT_E2E === 'managed';
  const real = process.env.DOCUMENT_REAL_BASE;
  const base = managed ? 'https://inference.example.org/team/v1' : real || 'http://127.0.0.1:18974/v1';
  const model = 'qwen-local';
  const page = await browser.newPage({locale:'zh-TW'});
  const errors = [],
    calls = [];
  page.setDefaultTimeout(30000);
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.log('pageerror', e.message);
  });
  page.on('dialog', (d) => d.accept());
  page.on('request', (r) => {
    if (r.url().startsWith(base)) calls.push(r);
  });
  let mode = 'ok',
    redirects = 0;
  if (!real) {
    await page.route('https://blocked.example.org/**', (r) => {
      redirects++;
      return r.abort();
    });
    await page.route(base + '/models', (r) => r.fulfill({ json: { data: [{ id: model }] } }));
    await page.route(base + '/chat/completions', (r) => {
      if (mode === 'redirect')
        return r.fulfill({ status: 307, headers: { location: 'https://blocked.example.org/steal' } });
      if (mode === 'offline') return r.abort();
      if (mode === 'unauthorized') return r.fulfill({ status: 401, body: 'hidden credential' });
      if (r.request().postDataJSON().stream) {
        const event = { choices: [{ delta: { content: JSON.stringify(r.request().postDataJSON().messages.at(-1)).includes('PINEAPPLE') ? 'PINEAPPLE' : 'LANTERN [1]' }, finish_reason: 'stop' }] };
        return r.fulfill({
          contentType: 'text/event-stream',
          body: 'data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n',
        });
      }

    });
  }
  try {
    await page.goto(origin);
    await ready(page);
    await page.click('#create-vault');
    await page.click('#private-inference');
    if (managed) {
      assert.equal(await page.inputValue('#provider-url'), base);
      assert.equal(await page.isEditable('#provider-url'), false);
      await page.fill('#provider-secret', 'mock-enterprise-token');
    } else {
      if (!real) await checkServerSelection(page);
      await page.selectOption('#inference-server', 'http://127.0.0.1:8080/v1');
      assert.equal(await page.isChecked('#provider-auth'), false);
      await page.fill('#provider-url', base);
    }
    await page.click('#inference-discover');
    await page.waitForSelector('#inference-models');
    assert.equal(await page.inputValue('#provider-model'), model);
    await page.check('#vault-key-only');
    await page.click('#provider-form button[type=submit]');
    await page.waitForSelector('#new-recovery');
    const key = await page.textContent('#new-recovery');
    await page.click('#close-recovery');
    await page.waitForSelector('#prompt');
    console.log('PASS direct local discovery and vault setup');
    const composer=page.locator('#prompt');
    const height=()=>composer.evaluate(el=>el.getBoundingClientRect().height);
    const initial=await height();
    await composer.fill('one\ntwo\nthree\nfour');
    const four=await height();
    assert(four>initial);
    await composer.fill(Array.from({length:10},(_,i)=>String(i)).join('\n'));
    const ten=await height();
    assert(ten>four);
    await composer.fill(Array.from({length:15},(_,i)=>String(i)).join('\n'));
    assert(Math.abs(await height()-ten)<2);
    assert.equal(await composer.evaluate(el=>getComputedStyle(el).overflowY),'auto');
    await composer.fill('');
    assert(Math.abs(await height()-initial)<2);
    console.log('PASS composer expands through ten lines, scrolls and shrinks');

    const open = async () => {
      if(await page.isVisible('#empty-state .open-documents')) await page.click('#empty-state .open-documents');
      else {
        await page.getByRole('button',{name:/^(Files|檔案)$/}).click();
        await page.click('.composer-framework-popover .open-documents');
      }
      await page.waitForSelector('.doc-target');
      assert((await page.innerText('.doc-target')).includes(base));
    };
    await open();
    if (!real) await checkFolder(page);
    const file = (name, body) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(body) });
    await page.setInputFiles('#doc-files', [
      file(
        'restricted-roadmap.md',
        'The ORION emergency recovery code word is LANTERN.\n\nPayroll: PRIVATE_SALARY',
      ),
      file('old.txt', 'The ORION old schedule is CLASSIFIED.'),
      file('secrets.txt', 'ORION recovery code word SECRET_KEY'),
    ]);
    await page.fill('#doc-question', 'What is the ORION emergency recovery code word?');
    await page.click('#doc-search');
    await page.waitForSelector('#excerpt-0');
    assert.equal(await page.locator('.doc-results label').count(), 2);
    assert((await page.innerText('#excerpt-0')).includes('LANTERN'));
    assert.equal(await page.locator('#doc-send').count(), 0);
    await page.check('#excerpt-0 input');
    assert.equal(calls.length, 1);
    await page.click('#doc-send');
    await page.waitForSelector('.doc-answer', { timeout: real ? 320000 : 45000 });
    const answer = await page.innerText('.doc-answer>div');
    console.log('model answer', answer.slice(0, 180));
    assert.match(answer, /LANTERN/i);
    assert.equal(calls.length, 2);
    const request = calls.at(-1);
    assert.equal(request.url(), base + '/chat/completions');
    for (const r of calls)
      assert.equal(r.headers().authorization, managed ? 'Bearer mock-enterprise-token' : undefined);
    const payload = request.postDataJSON();
    assert.equal(payload.model, model);
    assert(payload.stream && payload.tools?.length);
    assert(!/PRIVATE_SALARY|CLASSIFIED|SECRET_KEY|restricted-roadmap/.test(request.postData()));
    assert.match(JSON.stringify(payload.messages.at(-1)), /LANTERN/);
    console.log('PASS reviewed excerpt only, Agent tools, paths or adjacent paragraphs');
    if (!real) {
      await page.click('.doc-answer button');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'excerpt-0');
      for (mode of ['redirect', 'unauthorized', 'offline']) {
        const n = calls.length;
        await page.click('#doc-send');
        await page.locator('.doc-qa [role=alert]').waitFor();
        assert(calls.length > n);
        assert.equal(redirects, 0);
        assert(!/hidden credential|mock-enterprise-token/.test(await page.innerText('.doc-qa')));
      }
      mode = 'ok';
      await page.click('#doc-send');
      await page.locator('.doc-answer').waitFor();
      console.log('PASS 307 blocked, 401 redacted, offline and retry');
    }
    if (real) {
      await page.setInputFiles('#doc-files', [
        file('policy.txt', 'The emergency approval deadline for PROJECT OPAL is 42 days.'),
      ]);
      await page.fill('#doc-question', 'How many days is the approval deadline for PROJECT OPAL?');
      await page.click('#doc-search');
      await page.check('#excerpt-0 input');
      await page.click('#doc-send');
      await page.waitForSelector('.doc-answer', { timeout: real ? 320000 : 45000 });
      assert.match(await page.innerText('.doc-answer>div'), /42/);
      assert(calls.at(-1).postData().includes('LANTERN'));
      console.log('PASS second real answer and shared Agent context');
    }
    const finalAnswer = await page.innerText('.doc-answer>div');
    await page.locator('.doc-qa details').last().locator('summary').click();
    await page.click('#doc-draft');
    assert((await page.inputValue('#prompt')).endsWith('\n' + finalAnswer));
    await page.reload();
    await ready(page);
    await page.fill('#key', key);
    await page.click('#recovery');
    await page.waitForSelector('#prompt');
    await open();
    assert.equal(await page.inputValue('#doc-question'), '');
    assert.equal(await page.locator('#excerpt-0').count(), 0);
    assert.match(await page.innerText('#history'), /LANTERN/);
    console.log('PASS explicit draft and clean collection after reload');
    await page.keyboard.press('Escape');
    // A sub-billion parameter model is also tested through regular chat with
    // tools explicitly off. Run full tool-schema inference with a capable backend.
    const fullAgent = !real || process.env.DOCUMENT_FULL_AGENT === '1';
    if (!fullAgent) {
      await page.fill('#prompt', 'Reply with PINEAPPLE only.');
      await page.selectOption('#mode', 'chat');
      await page.waitForFunction(
        () => document.getElementById('mode').value === 'chat' && !document.getElementById('send').disabled,
      );
    }
    await page.fill('#prompt', 'Reply with PINEAPPLE only.');
    await page.click('#send');
    const response = page.locator('#history article[data-user=false]').last();
    await page.locator('#history article[data-user=false]').filter({hasText:/pineapple/i}).last().waitFor({ timeout: real ? 320000 : 30000 });
    const turn = calls.at(-1).postDataJSON();
    assert(!/PRIVATE_SALARY/.test(calls.at(-1).postData()));
    assert(turn.stream);
    if (fullAgent) assert(turn.tools.length > 0);
    else {
      assert(!turn.tools?.length);
      assert(!JSON.stringify(turn.messages).includes('load_skill'));
    }
    assert.match(await response.innerText(), /pineapple/i);
    console.log('PASS regular streaming response without unselected excerpts', {
      fullAgent,
      tools: turn.tools?.length || 0,
    });
    if (!real && managed) {
      const denied = await browser.newPage({locale:'zh-TW', viewport: { width: 390, height: 780 } });
      await denied.goto(origin);
      await ready(denied);
      await denied.click('#create-vault');
      await denied.fill(
        '#provider-url',
        'http://127.0.0.1:18974/v1',
      );
      await denied.fill('#provider-model', model);
      await denied.uncheck('#provider-auth');
      await denied.check('#vault-key-only');
      await denied.click('#provider-form button[type=submit]');
      await denied.click('#close-recovery');
      await denied.click('#empty-state .open-documents');
      await denied.locator('.doc-qa [role=note]').waitFor();
      await denied.setInputFiles('#doc-files', file('sample.txt', 'VPN連線逾時應通知值班人員。'));
      await denied.fill('#doc-question', '連線逾時');
      await denied.click('#doc-search');
      await denied.check('#excerpt-0 input');
      assert.equal(await denied.locator('#doc-send').count(), 0);
      await denied.close();
      console.log('PASS mobile local retrieval with disallowed inference destination');
    }
    assert.deepEqual(errors, []);
  } catch (error) {
    console.log('visible alerts', await page.locator('[role=alert], #provider-error').allTextContents());
    console.log(
      'request paths',
      calls.map((r) => r.url()),
    );
    throw error;
  } finally {
    await page.close();
  }
};
