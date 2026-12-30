const assert = require('node:assert/strict');

// A real Core WASM module exporting (i32,i32) -> i32. The normal installer
// verifies its hash and probes the ABI before making the operation visible.
async function installMath(page) {
  return page.evaluate(async () => {
    let dir = await navigator.storage.getDirectory();
    for (const name of ['wasm-agent', 'workspace'])
      dir = await dir.getDirectoryHandle(name, { create: true });
    const bytes = Uint8Array.of(
      0,
      97,
      115,
      109,
      1,
      0,
      0,
      0,
      1,
      7,
      1,
      96,
      2,
      127,
      127,
      1,
      127,
      3,
      2,
      1,
      0,
      7,
      7,
      1,
      3,
      97,
      100,
      100,
      0,
      0,
      10,
      9,
      1,
      7,
      0,
      32,
      0,
      32,
      1,
      106,
      11,
    );
    const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
    const manifest = {
      manifestVersion: 1,
      id: 'audit_math',
      name: 'Budget verifier',
      version: '1.0.0',
      runtime: { type: 'core', entry: 'audit.wasm' },
      interface: {
        profile: 'wasm-core',
        export: 'add',
        description: 'Add approved channel allocations.',
        params: [
          { name: 'a', type: 's32' },
          { name: 'b', type: 's32' },
        ],
        result: 's32',
      },
      integrity: { sha256 },
    };
    for (const [name, data] of [
      ['audit.wasm', bytes],
      ['audit.json', JSON.stringify(manifest)],
    ]) {
      const writer = await (await dir.getFileHandle(name, { create: true })).createWritable();
      await writer.write(data);
      await writer.close();
    }
    const tools = async (input) =>
      JSON.parse(await wasmAgentUiTools(JSON.stringify(input), new AbortController().signal));
    await tools({
      action: 'call',
      revision: 'builtin:plugin-management:1',
      name: 'wasm_ui_plugin__install',
      arguments: { source: '/workspace/audit.json' },
    });
    return (await tools({ action: 'list' })).find((t) => t.name === 'wasm_ui_audit_math__add');
  });
}
module.exports = async ({ browser, origin, ready, fix }) => {
  const viewport = { width: 1280, height: 900 };
  const video = require('./e2e-video.cjs').recording('plugins', viewport);
  const context = await browser.newContext({ locale: 'zh-TW', viewport, ...video.options });
  const page = await context.newPage();
  const mark = (label, hold) => video.mark(page, label, hold);
  await mark('start');
  const errors = [],
    children = [],
    results = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.addInitScript((v) => {
    if (window === top && !localStorage.getItem('wasm-agent/vault/v1'))
      localStorage.setItem('wasm-agent/vault/v1', v);
  }, fix.vault);
  try {
    await page.goto(origin);
    await ready(page);
    await page.fill('#key', fix.recovery);
    await page.click('#recovery');
    await page.waitForSelector('#prompt');
    const plugin = await installMath(page);
    assert(plugin);
    await mark('已透過正常安裝流程載入 WASM。先檢查跨分頁互斥。', 4600);
    // A separate document owns the same Web Lock. Closing that document
    // should release the waiting call, even without explicit cleanup.
    const owner = await context.newPage();
    try {
      await owner.goto(new URL('version.json', page.url()).href);
      await owner.evaluate(
        () =>
          new Promise((resolve) => {
            navigator.locks.request('wasm-agent-plugin:audit_math', () => {
              resolve();
              return new Promise(() => {});
            });
          }),
      );
      await page.evaluate(({ name, revision }) => {
        window.waitingForPlugin = wasmAgentUiTools(
          JSON.stringify({
            action: 'call',
            name,
            revision,
            arguments: { a: 40, b: 2 },
          }),
          new AbortController().signal,
        ).then(JSON.parse);
      }, plugin);
      await page.waitForFunction(async () =>
        (await navigator.locks.query()).pending.some(
          (lock) => lock.name === 'wasm-agent-plugin:audit_math',
        ),
      );
      const queue = await page.evaluate(async () => {
        const { held, pending } = await navigator.locks.query();
        return [held, pending].map(
          (list) => list.filter((l) => l.name === 'wasm-agent-plugin:audit_math').length,
        );
      });
      assert.deepEqual(queue, [1, 1]);
      await mark(
        '瀏覽器鎖定紀錄　持有 ' + queue[0] + ' 筆，等候 ' + queue[1] + ' 筆。接著直接關閉持鎖分頁。',
        4800,
      );
    } finally {
      await owner.close();
    }
    assert.equal(await page.evaluate(() => window.waitingForPlugin), 42);
    console.log('PASS cross-tab plugin exclusion and automatic lock release on tab close');
    await mark('分頁關閉自動釋放鎖，等候中的 40 ＋ 2 已回傳 42。', 4300);
    const actual = await page.evaluate(async ({ name, revision }) => {
      const call = (i, signal = new AbortController().signal) =>
        wasmAgentUiTools(
          JSON.stringify({ action: 'call', name, revision, arguments: { a: i, b: 1000 } }),
          signal,
        ).then(JSON.parse);
      const calls = [];
      for (let n = 0; n < 3; n++) {
        const ctl = new AbortController();
        const tasks = Array.from({ length: 8 }, (_, i) =>
          call(n * 8 + i, i === 3 ? ctl.signal : undefined).catch((e) => e.message),
        );
        ctl.abort();
        calls.push(...(await Promise.all(tasks)));
      }
      return calls;
    }, plugin);
    assert.deepEqual(
      actual,
      Array.from({ length: 24 }, (_, i) => (i % 8 === 3 ? 'ui.tools.cancelled' : 1000 + i)),
    );
    console.log('PASS 24 overlapping real WASM calls in three rounds with independent cancellation');
    for (let i = 0; i < 3; i++) {
      const values = actual.slice(i * 8, i * 8 + 8).map((v) => (typeof v === 'number' ? v : '取消'));
      await mark('第 ' + (i + 1) + ' 輪實測　' + values.join('  ·  '), 4000);
    }
    const call = (name, args, index, id) => ({
      index,
      id,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    });
    let sent = false;
    await page.route('**/v1/chat/completions', async (route) => {
      const body = route.request().postDataJSON(),
        last = body.messages.at(-1);
      const prompt = JSON.stringify(body.messages.filter((m) => m.role === 'user').at(-1));
      let delta;
      if (!sent) {
        sent = true;
        delta = {
          tool_calls: ['MEDIA', 'EVENT'].map((tag, i) =>
            call(
              'delegate',
              { task: 'Check ' + tag + ' budget with the installed WASM addition plugin.' },
              i,
              'budget' + i,
            ),
          ),
        };
      } else if (last.role === 'tool' && last.tool_call_id?.startsWith('verify')) {
        results.push([last.tool_call_id, last.content]);
        delta = { content: 'Verified ' + last.tool_call_id + ' ' + last.content };
      } else if (prompt.includes('Check MEDIA') || prompt.includes('Check EVENT')) {
        const tag = prompt.includes('Check MEDIA') ? 'MEDIA' : 'EVENT';
        const names = (body.tools || []).map((t) => t.function.name);
        if (!names.includes(plugin.name) || names.some((name) => name.startsWith('wasm_ui_plugin__')))
          errors.push('invalid child plugin scope');
        children.push(tag);
        delta = {
          tool_calls: [
            call(
              plugin.name,
              tag === 'MEDIA' ? { a: 19801, b: 16200 } : { a: 512, b: 268 },
              0,
              'verify' + tag,
            ),
          ],
        };
      } else {
        if (
          !JSON.stringify(body.messages).includes('Verified verifyMEDIA') ||
          !JSON.stringify(body.messages).includes('Verified verifyEVENT')
        )
          errors.push('missing handoff');
        delta = { content: 'BOTH_BUDGETS_VERIFIED' };
      }
      console.log('provider', last.role, last.tool_call_id, children, results.length);
      const event = {
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', ...delta },
            finish_reason: delta.tool_calls ? 'tool_calls' : 'stop',
          },
        ],
      };
      return route.fulfill({
        contentType: 'text/event-stream',
        body: 'data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n',
      });
    });
    await page.fill('#prompt', 'Delegate two independent channel allocation checks.');
    await mark('一輪對話同時委派媒體與活動預算。兩個子代理使用同一個 WASM。', 5200);
    await page.click('#send');
    const allow = page.locator('#permissions button[data-kind=allow_once]').first();
    const end = Date.now() + 90000;
    while (Date.now() < end) {
      if (await allow.isVisible()) {
        await mark('每次委派與工具呼叫都保留授權檢查。這次僅允許一次。', 4100);
        await allow.click();
      }
      if (await page.locator('#history').getByText('BOTH_BUDGETS_VERIFIED').first().isVisible()) break;
      if (errors.length) throw Error(errors.join(','));
      await page.waitForTimeout(100);
    }
    assert.deepEqual(children.sort(), ['EVENT', 'MEDIA']);
    assert.equal(results.length, 2);
    const returned = Object.fromEntries(results);
    assert.match(JSON.stringify(returned.verifyMEDIA), /36001/);
    assert.match(JSON.stringify(returned.verifyEVENT), /780/);
    assert.deepEqual(errors, []);
    assert.match(await page.innerText('#history'), /BOTH_BUDGETS_VERIFIED/);
    await mark('兩筆實測回傳　媒體 36,001　活動 780。主代理收到兩份結果。', 6600);
    console.log(
      'PASS independent child scopes, two delegates used same plugin and returned correct budgets',
    );
  } catch (error) {
    console.log(errors, children, results, (await page.innerText('body')).slice(-700));
    throw error;
  } finally {
    await context.close();
  }
};
module.exports.installMath = installMath;
