const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname,'../../app/src-web/plugin-guest-fetch.js'));
const modulePromise = import('data:text/javascript;base64,' + source.toString('base64'));

test('guest fetch sends POST bytes and streams the response', async () => {
  const {guestFetch} = await modulePromise;
  let options, callbacks, resolveRequest;
  const broker = {fetchStream(_url,cb,opts) {
    callbacks=cb; options=opts;
    const promise = new Promise(resolve => {resolveRequest=resolve;});
    queueMicrotask(() => callbacks.onHead({status:200,headers:[['content-type','text/plain']]}));
    return {promise,pull() {
      callbacks.onChunk(new TextEncoder().encode('ok'));
      resolveRequest();
    },cancel() {resolveRequest();}};
  }};
  const response = await guestFetch(broker,'https://example.test/',{method:'POST',body:'hello'});
  assert.equal(Buffer.from(options.bodyB64,'base64').toString(),'hello');
  assert.equal(await response.text(),'ok');
});

test('guest fetch rejects oversized POST and body on GET', async () => {
  const {guestFetch} = await modulePromise;
  const broker = {fetchStream() {throw Error('must not send');}};
  await assert.rejects(guestFetch(broker,'https://example.test/',{body:'data'}),/not allowed/);
  await assert.rejects(guestFetch(broker,'https://example.test/',{method:'POST',body:new Uint8Array(1024*1024+1)}),/exceeds/);
});

test('guest fetch preserves methods and request bodies', async () => {
  const {guestFetch} = await modulePromise;
  for (const method of ['PUT','PATCH','DELETE','OPTIONS']) {
    let sent;
    const broker = {fetchStream(_url,cb,opts) {
      sent=opts;
      const promise=new Promise(resolve=>queueMicrotask(()=>{
        cb.onHead({status:204,headers:[]}); resolve();
      }));
      return {promise,pull(){},cancel(){}};
    }};
    const response=await guestFetch(broker,'https://example.test/',{method,body:'payload'});
    assert.equal(response.status,204);
    assert.equal(sent.method,method);
    assert.equal(Buffer.from(sent.bodyB64,'base64').toString(),'payload');
  }
});

test('extension guest HTTP validates methods and retains their bodies', async () => {
  const source=fs.readFileSync(path.join(__dirname,'../../extension/guest-http.js'));
  const {guestRequest}=await import('data:text/javascript;base64,'+source.toString('base64'));
  for (const method of ['PUT','PATCH','DELETE','OPTIONS','PROPFIND']) {
    const request=guestRequest({url:'https://example.test/',method,headers:[],bodyB64:'aGVsbG8='});
    assert.equal(request.method,method);
    assert.equal(Buffer.from(request.body).toString(),'hello');
  }
  for (const method of ['CONNECT','TRACE','TRACK','BAD METHOD'])
    assert.throws(()=>guestRequest({url:'https://example.test/',method,headers:[]}));
  assert.throws(()=>guestRequest({url:'https://example.test/',method:'GET',headers:[],bodyB64:'aGVsbG8='}));
});
