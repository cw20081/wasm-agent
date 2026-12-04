// Pure WebCrypto adapter: JWKS is fetched by the Rust broker, never by this function.
globalThis.wasmAgentValidateIdentity = async (json, keysJson) => {
  const {id_token: jwt, client_id: clientId, nonce, device} = JSON.parse(json);
  const parts = jwt?.split('.') || [];
  const decode = text => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
  if (parts.length !== 3) throw new Error(globalThis.wasmAgentTranslate?.('auth.identity.invalid_format') ?? 'auth.identity.invalid_format');
  const header = JSON.parse(new TextDecoder().decode(decode(parts[0])));
  const claims = JSON.parse(new TextDecoder().decode(decode(parts[1])));
  if (header.alg !== 'RS256') throw new Error(globalThis.wasmAgentTranslate?.('auth.identity.invalid_algorithm') ?? 'auth.identity.invalid_algorithm');
  const jwk = JSON.parse(keysJson).keys.find(k => k.kid === header.kid && k.kty === 'RSA');
  if (!jwk) throw new Error(globalThis.wasmAgentTranslate?.('auth.identity.missing_key') ?? 'auth.identity.missing_key');
  const key = await crypto.subtle.importKey('jwk', jwk, {name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256'}, false, ['verify']);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decode(parts[2]), new TextEncoder().encode(parts.slice(0, 2).join('.')));
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!valid || claims.iss !== 'https://auth.openai.com' || !audiences.includes(clientId) ||
      (audiences.length > 1 && claims.azp !== clientId) || (!device && (claims.nonce !== nonce || typeof nonce !== 'string' || !nonce)) || typeof claims.exp !== 'number' ||
      claims.exp <= Date.now() / 1000 || typeof claims.sub !== 'string' || !claims.sub) {
    throw new Error(globalThis.wasmAgentTranslate?.('auth.identity.verification_failed') ?? 'auth.identity.verification_failed');
  }
  return JSON.stringify({subject: claims.sub, account_id: claims['https://api.openai.com/auth']?.chatgpt_account_id || ''});
};
