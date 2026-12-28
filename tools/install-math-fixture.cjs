module.exports = async function installMath(page) {
  await page.evaluate(async () => {
    const workspace = await (
      await (await navigator.storage.getDirectory()).getDirectoryHandle('wasm-agent', { create: true })
    ).getDirectoryHandle('workspace', { create: true });
    // WASM export add(i32, i32) -> i32
    const bytes = Uint8Array.of(0,97,115,109,1,0,0,0,1,7,1,96,2,127,127,1,127,3,2,1,0,7,7,1,3,97,100,100,0,0,10,9,1,7,0,32,0,32,1,106,11);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const manifest = {
      manifestVersion: 1,
      id: 'fixture_math',
      name: 'Fixture Math',
      version: '1.0.0',
      runtime: { type: 'core', entry: 'math.wasm' },
      interface: {
        profile: 'wasm-core',
        export: 'add',
        description: 'Add two integers.',
        params: [
          { name: 'a', type: 's32' },
          { name: 'b', type: 's32' },
        ],
        result: 's32',
      },
      integrity: { sha256: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('') },
    };
    for (const [name, data] of [
      ['math.wasm', bytes],
      ['math.json', JSON.stringify(manifest)],
    ]) {
      const file = await workspace.getFileHandle(name, { create: true });
      const writable = await file.createWritable();
      await writable.write(data);
      await writable.close();
    }
    await wasmAgentUiTools(
      JSON.stringify({
        action: 'call',
        name: 'wasm_ui_plugin__install',
        revision: 'builtin:plugin-management:1',
        arguments: { source: '/workspace/math.json' },
      }),
      new AbortController().signal,
    );
  });
};
