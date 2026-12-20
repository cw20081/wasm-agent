const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require.resolve('../../app/js/pwa.js'), 'utf8');

for (const grants of [[], ['https://example.org']]) {
  test('unlock forwards '+grants.length+' origin grants to both background providers', async () => {
    const received = [];
    const context = {
      navigator: {}, document: {baseURI:'https://app.example/'}, URL, MessageChannel,
      setTimeout, clearTimeout, console, localStorage: {getItem: () => '1'},
      wasmAgentOriginGrantsSnapshot: () => grants,
      wasmAgentClassifyCompanion: () => 'native',
      wasmAgentPlan: async (id, method, data) => {
        assert.equal(id, 'fixture');
        if (method === 'probe') return '{"background":3}';
        assert.equal(method, 'background-job');
        received.push(JSON.parse(data).request);
        return '{}';
      },
    };
    vm.runInNewContext(source, context);
    context.navigator.serviceWorker = {controller: {postMessage(payload, [port]) {
      received.push(JSON.parse(JSON.stringify(payload)));
      port.postMessage({result:{}});
      port.close();
    }}};
    const request = {action:'provision',credentials:[{extensionId:'fixture'}]};
    await context.wasmAgentBackgroundRequest(JSON.stringify(request));
    const expected = {...request,originGrants:grants};
    assert.deepEqual(received, [{...expected,type:'wasm-agent-background'}, expected]);
  });
}
