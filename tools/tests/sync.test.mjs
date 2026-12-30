import { test } from 'node:test';
import assert from 'node:assert/strict';
import { synchronize, reconcile, newKey, s3Store } from '../../app/src-web/sync-store.mjs';
import { authorizationCode, github, connections } from '../../app/src-web/connections.mjs';

test('encrypted sync: competing devices, corruption, offline merge, deletion and rotation', async () => {
  const objects = new Map();
  let revision = 0;
  const store = async (id, data, tag) => {
    if (!data) return objects.get(id);
    if (tag !== objects.get(id)?.tag) throw Error('stale write');
    objects.set(id, { data, tag: String(++revision) });
  };
  const key = newKey(),
    path = 'workspace/private.txt',
    local = new Map([[path, btoa('hello\n2\n3\nworld')]]);
  const sync = (m, base, k = key, next) => synchronize(store, k, m, base, () => true, next);
  const a = await sync(local),
    old = objects.get('head');
  const b = await sync(new Map());
  assert.deepEqual(b.result, local);
  for (const [id, { data }] of objects) {
    assert(!id.includes('private'));
    for (const plain of ['hello', 'private', key]) assert(!Buffer.from(data).includes(plain));
  }
  const left = new Map([[path, btoa('left\n2\n3\nworld')]]),
    right = new Map([[path, btoa('hello\n2\n3\nright')]]);
  await sync(left, a.checkpoint);
  const merged = await sync(right, b.checkpoint);
  assert.equal(atob(merged.result.get(path)), 'left\n2\n3\nright');
  const head = objects.get('head');
  objects.set('head', old);
  await assert.rejects(sync(local, merged.checkpoint), /rollback/);
  objects.set('head', head);
  const file = objects.get(merged.checkpoint.files[0][1]);
  file.data[0] ^= 1;
  await assert.rejects(sync(local), /corrupt/);
  file.data[0] ^= 1;
  const race = await Promise.allSettled([sync(local), sync(local)]);
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
  assert.match(race.find((r) => r.status === 'rejected').reason.message, /stale/);
  const rotated = newKey(),
    copy = await sync(new Map(), undefined, key, rotated);
  await assert.rejects(sync(local));
  const empty = await sync(new Map(), copy.checkpoint, rotated);
  assert.equal(empty.result.size, 0);
  assert.equal((await sync(copy.result, copy.checkpoint, rotated)).result.size, 0);
});
test('binary conflict preserves both versions', () => {
  const m = (n) => new Map([['workspace/b', btoa('\0' + n)]]);
  const { result, conflicts } = reconcile(m(1), m(0), m(2));
  assert.equal(conflicts.length, 1);
  assert.deepEqual([...result.values()].sort(), [btoa('\u00001'), btoa('\u00002')].sort());
});
test('file and directory edits from different devices survive in a representable tree', () => {
  const path = 'workspace/docs';
  const local = new Map([[path, btoa('local file')]]);
  const remote = new Map([[path + '/guide', btoa('remote guide')]]);
  for (const [left, right] of [[local, remote], [remote, local]]) {
    const { result, conflicts } = reconcile(left, new Map(), right);
    assert.deepEqual(conflicts, [path]);
    assert.equal(result.has(path), false);
    assert.equal(result.get(path + '/guide'), btoa('remote guide'));
    assert.equal(result.size, 2);
    assert.ok([...result].some(([k, v]) => k.startsWith(path + '.conflict-') && v === btoa('local file')));
  }
});
test('invalid destination and callbacks fail closed', () => {
  for (const endpoint of ['http://example.com', 'https://a@evil.test', 'https://host/path'])
    assert.throws(
      () =>
        s3Store({
          endpoint,
          bucket: 'bucket',
          region: 'us',
          accessKeyId: 'id',
          secretAccessKey: 'test',
        }),
      /endpoint/,
    );
  const cb = 'https://app.test/callback',
    validate = (url) => authorizationCode(url, cb, 'ok', 'https://accounts.google.com');
  assert.equal(validate(cb + '?state=ok&code=abc'), 'abc');
  for (const part of [
    '?state=x&code=abc',
    '?state=ok&code=1&code=2',
    '?error=denied&state=ok',
    '/evil?state=ok&code=a',
    '?state=ok&code=a&iss=evil',
  ])
    assert.throws(() => validate(cb + part));
});
test('GitHub API enforces operation, destination, expiry and revoked tokens', async (t) => {
  let removed = false;
  const manager = { get: () => ({ token: 'fixture' }), forget: () => (removed = true) };
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, 'https://api.github.com/repos/org/project/actions/runs');
    assert.equal(opts.redirect, 'error');
    return new Response('', { status: removed ? 403 : 401 });
  });
  await assert.rejects(github(manager, 'actions', '../secret'));
  await assert.rejects(github(manager, 'delete', 'org/project'));
  await assert.rejects(
    github({ get: () => ({ token: 'x', expires: 1 }) }, 'repository', 'org/project'),
  );
  await assert.rejects(github(manager, 'actions', 'org/project'), /401/);
  assert(removed);
  await assert.rejects(github(manager, 'actions', 'org/project'), /403/);
  assert.equal(fetch.mock.callCount(), 2);
});

test('enrollment requires fingerprint verification and correct receiving device', async () => {
  const { requestEnrollment, approveEnrollment } = await import('../../app/src-web/sync-store.mjs');
  const [b, c] = await Promise.all([requestEnrollment(), requestEnrollment()]);
  const secret = newKey();
  await assert.rejects(approveEnrollment(c.request, secret, (hash) => hash === b.fingerprint));
  const wrapped = await approveEnrollment(b.request, secret, (hash) => hash === b.fingerprint);
  assert.equal(await b.receive(wrapped), secret);
  await assert.rejects(c.receive(wrapped));
});

test('Drive appDataFolder: encrypted two-device sync, retry after reauthorization, conflict and missing ETag', async (t) => {
  const { driveStore } = await import('../../app/src-web/drive.mjs');
  const id = 'privateHead',
    store = new Map([[id, new Uint8Array()]]),
    key = newKey();
  let tag = '"0"',
    blocked = false,
    hide = false;
  t.mock.method(globalThis, 'fetch', async (raw, init) => {
    const url = new URL(raw);
    assert.equal(url.origin, 'https://www.googleapis.com');
    assert.equal(init.redirect, 'error');
    if (init.headers.Authorization !== 'Bearer good') return new Response(null, { status: 401 });
    if (init.method === 'POST') {
      const data = Buffer.from(await init.body.arrayBuffer());
      const boundary = init.headers['Content-Type'].split('boundary=')[1];
      const header = data
        .subarray(0, data.indexOf('Content-Type: application/octet-stream'))
        .toString();
      const name = header.match(/"name":"([0-9a-f]{64})"/)[1];
      assert.match(header, /appDataFolder/);
      assert(!data.includes('private.txt'));
      const body = data.subarray(
        data.indexOf('\r\n\r\n', data.indexOf('application/octet-stream')) + 4,
        data.lastIndexOf('\r\n--' + boundary),
      );
      store.set(name, body);
      return Response.json({});
    }
    if (init.method === 'PATCH') {
      if (init.headers['If-Match'] !== tag || blocked) return new Response(null, { status: 412 });
      store.set(id, init.body);
      tag = '"' + crypto.randomUUID() + '"';
      return Response.json({});
    }
    if (url.searchParams.has('q')) {
      assert.equal(url.searchParams.get('spaces'), 'appDataFolder');
      return Response.json({ files: [{ id: url.searchParams.get('q').split("'")[1] }] });
    }
    if (url.searchParams.get('alt') === 'media')
      return new Response(store.get(url.pathname.split('/').at(-1)), {
        headers: hide ? {} : { etag: tag },
      });
    return Response.json({ name: 'wasm-agent-v1', spaces: ['appDataFolder'] });
  });
  const local = new Map([['workspace/private.txt', btoa('do not disclose')]]);
  const run = (token, m) => synchronize(driveStore(token, id), key, m, undefined, () => true);
  await assert.rejects(run('old', local), /expired/);
  await run('good', local);
  assert.deepEqual((await run('good', new Map())).result, local);
  blocked = true;
  await assert.rejects(run('good', local), /Concurrent/);
  hide = true;
  await assert.rejects(run('good', local), /ETag/);
});

test('OAuth cancellation and timeout do not exchange a code', async (t) => {
  const { pkceLogin } = await import('../../app/src-web/connections.mjs');
  const popup = {
    location: { replace() {} },
    close() {
      this.closed = true;
    },
  };
  Object.assign(globalThis, {
    document: { baseURI: 'https://app.test/' },
    location: { origin: 'https://app.test' },
    window: { open: () => popup },
  });
  t.mock.method(globalThis, 'fetch', () => {
    throw Error('unexpected exchange');
  });
  try {
    const c = new AbortController();
    const login = pkceLogin('drive', 'test', c.signal);
    c.abort();
    await assert.rejects(login, { name: 'AbortError' });
    assert(popup.closed);
    const timer = setTimeout(() => {}, 1000);
    try {
      await assert.rejects(pkceLogin('drive', 'test', AbortSignal.timeout(25)), {
        name: 'TimeoutError',
      });
    } finally {
      clearTimeout(timer);
    }
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    delete globalThis.document;
    delete globalThis.location;
    delete globalThis.window;
  }
});

test('GitHub device poll, denial and cancellation use only fixed companion destinations', async (t) => {
  const { deviceLogin } = await import('../../app/src-web/connections.mjs');
  const called = [];
  globalThis.wasmAgentCompanions = { extensionGuestHttp: true };
  let result = { access_token: 'fixture-token', expires_in: 100 };
  globalThis.wasmAgentPlan = async (id, method, payload) => {
    const { url, bodyB64, route } = JSON.parse(payload);
    called.push(url);
    assert.equal(route, 'guest-http');
    assert(!atob(bodyB64).includes('client_secret'));
    const body = url.endsWith('/device/code')
      ? {
          verification_uri: 'https://github.com/login/device',
          user_code: 'code',
          device_code: 'private',
          interval: 5,
          expires_in: 900,
        }
      : result;
    return { url, status: 200, reader: new Response(JSON.stringify(body)).body.getReader() };
  };
  t.mock.method(globalThis, 'setTimeout', (cb) => queueMicrotask(cb));
  try {
    const login = (signal) =>
      deviceLogin('test-id', (value) => assert.equal(value, 'code'), signal);
    assert.equal((await login(new AbortController().signal)).token, 'fixture-token');
    assert.deepEqual(called, [
      'https://github.com/login/device/code',
      'https://github.com/login/oauth/access_token',
    ]);
    result = { error: 'access_denied' };
    await assert.rejects(login(new AbortController().signal), /denied/);
    const c = new AbortController();
    c.abort();
    await assert.rejects(login(c.signal), { name: 'AbortError' });
  } finally {
    delete globalThis.wasmAgentCompanions;
    delete globalThis.wasmAgentPlan;
  }
});

test('Drive file listing never substitutes the appdata credential', async (t) => {
  const { listDriveFiles } = await import('../../app/src-web/connections.mjs');
  const manager = { get: (id) => ({ token: id }) };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer documents');
    assert.equal(new URL(url).searchParams.get('spaces'), 'drive');
    return Response.json({ files: [{ id: 'sample' }] });
  });
  assert.equal((await listDriveFiles(manager))[0].id, 'sample');
});

test('conversation branches, settings fields and removal remain distinct', () => {
  const local = new Map([
    ['sessions/id', 'a'],
    ['prefs/light', '1'],
    ['prefs/locale', 'en'],
  ]);
  const base = new Map([
    ['sessions/id', 'start'],
    ['prefs/light', '0'],
    ['prefs/locale', 'en'],
    ['workspace/gone', 'abc'],
  ]);
  const remote = new Map([
    ['sessions/id', 'b'],
    ['prefs/light', '0'],
    ['prefs/locale', 'zh'],
    ['workspace/gone', 'abc'],
  ]);
  const { result } = reconcile(local, base, remote);
  assert.deepEqual(
    [...result]
      .filter(([k]) => k.startsWith('sessions/'))
      .map(([, v]) => v)
      .sort(),
    ['a', 'b'],
  );
  assert.equal(result.get('prefs/light'), '1');
  assert.equal(result.get('prefs/locale'), 'zh');
  assert(!result.has('workspace/gone'));
});

test('new devices restore preferences before applying local defaults', () => {
  const prefs = (value) => new Map([['prefs/light', value]]);
  const { result, conflicts } = reconcile(prefs('off'), new Map(), prefs('on'));
  assert.equal(result.get('prefs/light'), 'on');
  assert.deepEqual(conflicts, []);
});

test('temporary S3 credentials stay in signed headers under the configured prefix', async (t) => {
  const config = {
    endpoint: 'https://storage.test',
    bucket: 'bucket',
    region: 'us-east-1',
    accessKeyId: 'temporary-id',
    secretAccessKey: 'signing-secret',
    sessionToken: 'short-token',
    prefix: 'tenant/authorized',
  };
  const store = s3Store(config);
  t.mock.method(globalThis, 'fetch', async (request) => {
    assert.equal(request.url, 'https://storage.test/bucket/tenant/authorized/head');
    assert.equal(request.credentials, 'omit');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.get('x-amz-security-token'), config.sessionToken);
    assert.match(request.headers.get('authorization'), /Credential=temporary-id\//);
    assert(!request.headers.get('authorization').includes(config.secretAccessKey));
    return new Response(null, { status: 403 });
  });
  assert.throws(() => s3Store({ ...config, prefix: 'tenant/../other' }));
  await assert.rejects(store('../other'), /Invalid object/);
  await assert.rejects(store('head'), /403/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('a late 401 cannot remove a replacement credential', async (t) => {
  const { listDriveFiles } = await import('../../app/src-web/connections.mjs');
  let token;
  const manager = { get: () => ({ token }), forget: () => assert.fail('new login revoked') };
  t.mock.method(globalThis, 'fetch', async () => {
    token = 'new';
    return new Response(null, { status: 401 });
  });
  token = 'old';
  await assert.rejects(github(manager, 'repositories', ''), /401/);
  token = 'old';
  await assert.rejects(listDriveFiles(manager), /401/);
});

test('broker rejects stale revisions, expired tokens and unlisted operations before fetch', async (t) => {
  const { connectorBroker, services } = await import('../../app/src-web/connections.mjs');
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'));
  let expires = Date.now() + 60000;
  const client = {
    openConnection: () => JSON.stringify({ github: { token: 'private-fixture', expires } }),
  };
  const original = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => 'sealed' };
  try {
    const broker = connectorBroker(client);
    const [read] = broker.list();
    assert(!JSON.stringify(broker.list()).includes('private-fixture'));
    assert.throws(() => {
      services.github.operations.evil = '/admin';
    });
    const args = { repo: 'a/b', operation: 'delete' };
    const signal = new AbortController().signal;
    await assert.rejects(broker.call(read.name, 'stale', args, signal), /disconnected/);
    await assert.rejects(broker.call(read.name, read.revision, args, signal), /Unsupported/);
    expires = 1;
    assert.deepEqual(broker.list(), []);
    await assert.rejects(broker.call(read.name, read.revision, args, signal), /disconnected/);
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    if (original === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = original;
  }
});

test('S3 retries a reset during conflict readback without replaying the PUT', async (t) => {
  const store = s3Store({
    endpoint: 'https://storage.test', bucket: 'bucket', region: 'us-east-1',
    accessKeyId: 'temporary-id', secretAccessKey: 'signing-secret',
  });
  const body = new Uint8Array([1, 2, 3]);
  const methods = [];
  t.mock.method(globalThis, 'fetch', async (request) => {
    methods.push(request.method);
    if (request.method === 'PUT') return new Response(null, {status: 412});
    if (methods.length === 2) throw TypeError('connection reset');
    return new Response(body, {headers: {ETag: '"after"'}});
  });
  await store('head', body, '"before"');
  assert.deepEqual(methods, ['PUT', 'GET', 'GET']);
});
