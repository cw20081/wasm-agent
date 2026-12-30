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

// Load both real foreground modules and model only the bridge endpoint and
// Service Worker message transport. The existing extension has a due job:
// a wake request reaching it would trigger that job.
function outdatedPage() {
  const remote = [], local = [];
  const context = {
    navigator: {locks:{request:(_name,run)=>run()}}, document: {baseURI:'https://app.example/'}, location:{hostname:'app.example'}, URL, MessageChannel,
    setTimeout, clearTimeout, setInterval:()=>0, addEventListener:()=>{}, console,
    dispatchEvent:()=>{}, CustomEvent:class {},
    localStorage:{getItem:()=> '1'},
    wasmAgentCompanions:{extensionStatus:'outdated',extensionDetected:true},
    wasmAgentPlan:(_id, operation, data)=>{
      if (operation === 'background-job') remote.push(JSON.parse(data).request);
      return Promise.resolve('{}');
    },
  };
  vm.runInNewContext(source, context);
  vm.runInNewContext(fs.readFileSync(require.resolve('../../app/js/proxy-client.js'),'utf8'), context);
  context.navigator.serviceWorker = {controller:{postMessage(message,[port]){
    local.push(JSON.parse(JSON.stringify(message)));
    port.postMessage({result:message.action==='policy'?{enabled:message.enabled}:null});
    port.close();
  }}};
  return {context,remote,local};
}

test('outdated companion wake is blocked while local Service Worker receives wake', async () => {
  const {context,remote,local}=outdatedPage();
  await context.wasmAgentBackgroundRequest(JSON.stringify({action:'wake'}));
  assert.deepEqual(local.map(message=>message.action), ['wake']);
  assert.deepEqual(remote, [], 'the outdated extension must not receive an execution wake');
});

test('site policy can enable despite non-native companion; disabling still reaches both', async () => {
  const {context,remote,local}=outdatedPage();
  await context.wasmAgentBackgroundRequest(JSON.stringify({action:'policy',enabled:true}));
  assert.deepEqual(remote, []);
  assert.equal(local.at(-1).enabled,true);
  await context.wasmAgentBackgroundRequest(JSON.stringify({action:'policy',enabled:false}));
  assert.deepEqual(remote,[{action:'policy',enabled:false}]);
  assert.equal(local.at(-1).enabled,false);
});

test('non-native execution-enabling maintenance reports the update requirement', async () => {
  const {context,remote}=outdatedPage();
  await assert.rejects(context.wasmAgentBackgroundExtension.request({action:'cloud-pause',data:false},{maintenance:true}),
    e=>e.code==='BG_EXTENSION_UPDATE');
  assert.deepEqual(remote,[]);
  await context.wasmAgentBackgroundExtension.request({action:'cloud-pause',data:true},{maintenance:true});
  assert.deepEqual(remote,[{action:'cloud-pause',data:true}]);
});
