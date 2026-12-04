export const issuer = 'https://auth.openai.com';
export const resource = 'https://api.openai.com/v1';
export const redirect = 'http://127.0.0.1:1455/auth/callback';
export const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
export const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
export const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));
