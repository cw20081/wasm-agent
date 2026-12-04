import {test} from 'node:test';
import assert from 'node:assert/strict';
import '../../app/js/oauth-identity.js';
import {encode, issuer} from '../auth.js';

test('broker WebCrypto verification binds signature, issuer, audience, nonce and expiry without network', async () => {
  const keys = await crypto.subtle.generateKey({name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256'}, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey);
  jwk.kid = 'test';
  const jwks = JSON.stringify({keys: [jwk]});
  const verify = token => globalThis.wasmAgentValidateIdentity(JSON.stringify({
    id_token: token, client_id: 'oaiapp_test', nonce: 'nonce',
  }), jwks);
  async function jwt(overrides = {}) {
    const header = encode(new TextEncoder().encode(JSON.stringify({alg: 'RS256', kid: 'test'})));
    const payload = encode(new TextEncoder().encode(JSON.stringify({iss: issuer, aud: 'oaiapp_test',
      sub: 'subject', nonce: 'nonce', exp: Date.now() / 1000 + 60, ...overrides})));
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(`${header}.${payload}`));
    return `${header}.${payload}.${encode(new Uint8Array(signature))}`;
  }
  assert.equal(JSON.parse(await verify(await jwt())).subject, 'subject');
  const device = await globalThis.wasmAgentValidateIdentity(JSON.stringify({ id_token: await jwt({nonce: undefined, 'https://api.openai.com/auth': {chatgpt_account_id:'account'}}), client_id: 'oaiapp_test', device: true }), jwks);
  assert.deepEqual(JSON.parse(device), {subject:'subject', account_id:'account'});
  for (const override of [{iss: 'https://evil.test'}, {aud: 'other'}, {nonce: 'wrong'}, {exp: 1}, {sub: ''}]) {
    await assert.rejects(verify(await jwt(override)));
  }
  const valid = await jwt();
  await assert.rejects(verify(valid.slice(0, -8) + 'AAAAAAAA'));
});
