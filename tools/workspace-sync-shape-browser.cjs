// Exercise file/directory replacements against real Chromium OPFS (no cloud credentials).
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const esbuild = require('../app/node_modules/esbuild');

(async () => {
  const bundle = await esbuild.build({
    stdin: {
      contents: "export { syncUnderMaintenance } from './sync-local.js'; export { newKey, synchronize } from './sync-store.mjs';",
      resolveDir: path.resolve(__dirname, '../app/src-web'),
    },
    bundle: true, format: 'esm', write: false,
  });
  const srv = http.createServer((req, res) => {
    if (req.url === '/main.js') res.writeHead(200, {'Content-Type':'text/javascript'}).end(bundle.outputFiles[0].contents);
    else res.writeHead(200, {'Content-Type':'text/html'}).end('<!doctype html><title>OPFS fixture</title>');
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE, headless:true});
    for (const [from,to,edit] of [['docs','docs/readme.txt',false], ['docs/nested/readme.txt','docs',false], ['docs','docs/readme.txt',true]]) {
      const ctx = await browser.newContext();
      try {
        const page = await ctx.newPage();
        await page.goto('http://127.0.0.1:' + srv.address().port);
        const actual = await page.evaluate(async ({from, to, edit}) => {
          const {syncUnderMaintenance, newKey, synchronize} = await import('/main.js');
          const objects = new Map(), syncKey = newKey();
          const store = async (name, data, tag) => {
            const current = objects.get(name);
            if (!data) return current;
            if (current?.tag !== tag) throw Error('stale write');
            objects.set(name,{data,tag:'"' + crypto.randomUUID() + '"'});
          };
          const client = {preferences:()=>JSON.stringify({locale:'en',light:true}), savePreferences(){}};
          const root = await navigator.storage.getDirectory();
          const app = await root.getDirectoryHandle('wasm-agent',{create:true});
          const workspace = await app.getDirectoryHandle('workspace',{create:true});
          const open = async (path, create=false) => {
            const parts = path.split('/'), name = parts.pop(); let parent = workspace;
            for (const p of parts) parent = await parent.getDirectoryHandle(p,{create});
            return parent.getFileHandle(name,{create});
          };
          const write = async (path, text) => {
            const writer = await (await open(path, true)).createWritable();
            await writer.write(text); await writer.close();
          };
          const read = async path => (await (await open(path)).getFile()).text();
          await write(from, 'old data');
          await write('docs-sibling.txt', 'unchanged');
          const { checkpoint } = await syncUnderMaintenance(client, store, {syncKey});
          const remote = new Map([['workspace/'+to,btoa('new data')],['workspace/docs-sibling.txt',btoa('unchanged')],['prefs/locale',btoa('"en"')],['prefs/light',btoa('true')]]);
          await synchronize(store, syncKey, remote, checkpoint, ()=>true);
          if (edit) await write(from, 'local edit');
          const synced = await syncUnderMaintenance(client, store, {syncKey, checkpoint});
          const preserved = [];
          for await (const name of workspace.keys()) {
            if (name.startsWith('docs.conflict-')) preserved.push(await read(name));
          }
          return {content:await read(to), sibling:await read('docs-sibling.txt'), preserved, conflicts:synced.conflicts};
        }, {from,to,edit});
        assert.deepEqual(actual, { content: 'new data', sibling:'unchanged', preserved:edit?['local edit']:[], conflicts:edit?['workspace/docs']:[] });
        console.log('PASS', from, '->', to, edit?'with concurrent edit':'');
      } finally { await ctx.close(); }
    }
  } finally {
    await browser?.close();
    srv.closeAllConnections(); await new Promise(resolve => srv.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
