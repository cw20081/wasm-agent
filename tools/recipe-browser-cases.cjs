const assert = require('node:assert/strict');

// Reuse the System 1 fixture's fresh Vault, release server and scripted provider.
module.exports = async function checkRecipes(page, unlock) {
  const intent = '檢查發票逾期並寫提醒';
  const programs = {
    body: 'return 42;',
    arrow: 'async () => { return 42; };',
    iife: '(async () => { return 42; })();',
    helper: 'function answer() { return 42; }\nreturn answer();',
    error: "throw Error('expected-recipe-error');",
    invoice: "await tools.write_file({path:'reminder.md',content:'ran'});",
  };
  await page.evaluate(async ({intent, programs}) => {
    wasmAgentSetJavaScriptEnabled(true);
    let root = await navigator.storage.getDirectory();
    for (const name of ['wasm-agent', 'workspace', '.goose'])
      root = await root.getDirectoryHandle(name, {create: true});
    async function put(folder, name, text) {
      const dir = await root.getDirectoryHandle(folder, {create: true});
      const file = await dir.getFileHandle(name, {create: true});
      const writer = await file.createWritable();
      await writer.write(text);
      await writer.close();
    }
    for (const [name, body] of Object.entries(programs)) {
      const yaml = ['title: ' + name, 'description: Test', 'prompt: |-',
        '  ```javascript', ...body.split('\n').map(line => '  ' + line), '  ```', ''].join('\n');
      await put('recipes', name + '.yaml', yaml);
      if (name === 'invoice') {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(yaml));
        const sha256 = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
        await put('optimize', 'enabled.json', JSON.stringify({
          invoice: {sha256, intents: [intent], bound_tools: ['write_file']},
        }));
      }
    }
  }, {intent, programs});
  const send = async text => {
    await page.locator('#prompt').fill(text);
    await page.locator('#prompt').press('Enter');
  };
  const replies = page.locator('#history article[data-user=false]');
  await send('/mode auto');
  await page.getByText(/權限模式：auto|Permission mode: auto/i).first().waitFor();
  for (const name of ['body', 'arrow', 'iife', 'helper', 'error']) {
    const path = '.goose/recipes/' + name + '.yaml';
    await send('/recipe ' + path);
    const reply = replies.filter({hasText: path});
    await reply.waitFor();
    assert.match(await reply.innerText(), name === 'error' ? /expected-recipe-error/ : /\b42\b/, name);
  }
  await page.reload();
  await unlock();
  await replies.filter({hasText: 'expected-recipe-error'}).waitFor();
  assert.equal(await replies.filter({hasText: /\b42\b/}).count(), 4);
  await send('/mode auto');
  await page.getByText(/權限模式：auto|Permission mode: auto/i).last().waitFor();
  let index = 0;
  for (const text of ['不要執行' + intent, '請勿執行' + intent, intent + '，僅說明流程',
    intent + '，等我確認後才做', intent + '，只預覽', intent + ' (dry run)', intent]) {
    await send(text);
    await replies.filter({hasText: 'Mock System 2 answer'}).nth(index++).waitFor();
    const output = await page.evaluate(async () => {
      let dir = await navigator.storage.getDirectory();
      for (const name of ['wasm-agent', 'workspace']) dir = await dir.getDirectoryHandle(name);
      try {
        const file = await dir.getFileHandle('reminder.md');
        return (await file.getFile()).text();
      } catch (error) {
        if (error.name === 'NotFoundError') return null;
        throw error;
      }
    });
    assert.equal(output, text === intent ? 'ran' : null, text);
  }
  // A changed recipe must lose its standing approval, even in auto mode.
  await page.evaluate(async () => {
    let dir=await navigator.storage.getDirectory();
    for(const name of ['wasm-agent','workspace','.goose','recipes']) dir=await dir.getDirectoryHandle(name);
    const file=await dir.getFileHandle('invoice.yaml');
    const yaml=await (await file.getFile()).text();
    const writer=await file.createWritable();
    await writer.write(yaml.replace("content:'ran'", "content:'tampered'"));
    await writer.close();
  });
  await page.reload();
  await unlock();
  await send(intent);
  await replies.filter({hasText:'Mock System 2 answer'}).nth(index).waitFor();
  assert.equal(await page.evaluate(async()=>{
    let dir=await navigator.storage.getDirectory();
    for(const name of ['wasm-agent','workspace']) dir=await dir.getDirectoryHandle(name);
    return (await (await dir.getFileHandle('reminder.md')).getFile()).text();
  }), 'ran');
  console.log('PASS recipe pin invalidated after content change');
  console.log('PASS recipe execution, persistence, qualified instructions and approved write');
};
