import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {once} from 'node:events';

const reservation = createServer();
reservation.listen(0, '127.0.0.1');
await once(reservation, 'listening');
const port = reservation.address().port;
reservation.close();
await once(reservation, 'close');

const origin = 'https://agent.example';
const authorization = 'Bearer fixture-only';
const child = spawn(process.execPath, [
  'tools/acp-stdio-gateway.mjs', process.execPath, '-e',
  `const lines = require('node:readline').createInterface({input:process.stdin});
   const send = frame => console.log(JSON.stringify({jsonrpc:'2.0',...frame}));
   lines.on('line', line => {
     const {id, method} = JSON.parse(line);
     if (method === 'initialize') send({id,result:{protocolVersion:1,agentInfo:{name:'fixture',version:'1'}}});
     if (method === 'session/new') send({id,result:{sessionId:'new-session'}});
     if (method === 'session/prompt') {
       send({method:'session/update',params:{sessionId:'new-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'收到'}}}});
       send({id,result:{stopReason:'end_turn'}});
     }
   });`,
], {env:{...process.env, ACP_GATEWAY_ORIGIN:origin, ACP_GATEWAY_TOKEN:'fixture-only', ACP_GATEWAY_PORT:String(port)}});
const endpoint = `http://127.0.0.1:${port}/acp`;
const headers = {origin, authorization, 'content-type':'application/json'};
const streamAbort = new AbortController();
try {
  let preflight;
  for (let attempt = 0; attempt < 40 && !preflight; attempt++) {
    preflight = await fetch(endpoint, {method:'OPTIONS', headers:{origin}}).catch(() => null);
    if (!preflight) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(preflight?.status, 204);
  assert.equal((await fetch(endpoint, {headers:{origin}})).status, 401);
  assert.equal((await fetch(endpoint, {headers:{origin:'https://other.example',authorization}})).status, 403);
  const send = (id, method, params = {}, connection) =>
    fetch(endpoint, {
      method:'POST',
      headers:connection ? {...headers, 'acp-connection-id':connection} : headers,
      body:JSON.stringify({jsonrpc:'2.0',id,method,params}),
    });
  const initialized = await send('ui-1', 'initialize', {protocolVersion:1,clientCapabilities:{}});
  const connection = initialized.headers.get('acp-connection-id');
  assert.ok(connection);
  assert.equal((await initialized.json()).result.agentInfo.name, 'fixture');
  const stream = await fetch(endpoint, {
    signal:streamAbort.signal,
    headers:{...headers,'acp-connection-id':connection},
  });
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  assert.equal((await send('ui-2', 'session/new', {cwd:'/tmp',mcpServers:[]}, connection)).status, 202);
  assert.equal((await send('ui-3', 'session/prompt', {sessionId:'new-session',prompt:[{type:'text',text:'Hello'}]}, connection)).status, 202);
  let received = '';
  while (!received.includes('"stopReason":"end_turn"')) {
    const frame = await reader.read();
    assert.equal(frame.done, false);
    received += frame.value;
  }
  assert.match(received, /"id":"ui-2","result":\{"sessionId":"new-session"/);
  assert.match(received, /收到/);
  console.log('ACP stdio gateway smoke passed');
} finally {
  streamAbort.abort();
  child.kill();
  await once(child, 'exit');
}
