const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

const root = path.join(__dirname, '..', '..');
// Bundle the settings component (JSX) to reach verifyCompanionFile.
const bundle = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'companion-')), 'companions.cjs');
execFileSync(path.join(root, 'app/node_modules/.bin/esbuild'),
  [path.join(root, 'app/src-web/companions.jsx'), '--bundle', '--format=cjs',
   '--platform=node', '--outfile=' + bundle], {stdio: 'pipe'});
const {verifyCompanionFile} = require(bundle);
globalThis.wasmAgentCompanionManifest = undefined;
eval(fs.readFileSync(path.join(root, 'app/js/companion-manifest.js'), 'utf8')
  .replace('globalThis.wasmAgentCompanionManifest', 'globalThis.wasmAgentCompanionManifest'));
const manifest = globalThis.wasmAgentCompanionManifest;
const asFile = (name, bytes) => ({name, arrayBuffer: async () =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)});

test('official userscript verifies native; one flipped byte does not', async () => {
  const bytes = fs.readFileSync(path.join(root, 'userscript/wasm-agent.user.js'));
  assert.equal((await verifyCompanionFile(asFile('wasm-agent.user.js', bytes), manifest)).native, true);
  const tampered = Buffer.from(bytes);
  tampered[tampered.length - 10] ^= 1;
  const result = await verifyCompanionFile(asFile('wasm-agent.user.js', tampered), manifest);
  assert.equal(result.native, false);
  assert.equal(result.detail.expectedSha256, manifest.userscript.package.sha256);
});

test('hand-edited origin line verifies via normalization and reports custom origins', async () => {
  const text = fs.readFileSync(path.join(root, 'userscript/wasm-agent.user.js'), 'utf8')
    .replace("const defaultAllowedOrigins = ['http://localhost:8080', 'http://127.0.0.1:8080'];",
             "const defaultAllowedOrigins = ['https://agent.example.com'];");
  const result = await verifyCompanionFile(
    asFile('wasm-agent.user.js', Buffer.from(text)), manifest);
  assert.equal(result.native, true);
  assert.deepEqual(result.customOrigins, ['https://agent.example.com']);
});

test('deterministic extension packages verify native; tampered copy does not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-pkg-'));
  execFileSync('python3', [path.join(root, 'tools/build-companion-manifest.py'),
    '--package-dir', dir], {stdio: 'pipe'});
  const packages = [
    manifest.extension.package,
    manifest.extension.variants.firefox.package,
    manifest.extension.variants.chrome.package,
  ];
  for (const pkg of packages) {
    const bytes = fs.readFileSync(path.join(dir, pkg.file));
    assert.equal(bytes.length, pkg.size, pkg.file);
    assert.equal((await verifyCompanionFile(asFile(pkg.file, bytes), manifest)).native,
      true, pkg.file);
  }
  const zip = fs.readFileSync(path.join(dir, manifest.extension.package.file));
  const tampered = Buffer.from(zip);
  tampered[1000] ^= 1; // inside the first stored file's data
  const result = await verifyCompanionFile(asFile('pkg.zip', tampered), manifest);
  assert.equal(result.native, false);
  assert.ok(result.mismatches.length >= 1);
});

test('signed 0.7.4 xpi is not native for the current manifest', async (t) => {
  const xpi = path.join(os.homedir(), 'workspace/user/files/abcb2baa45e84410a44f-0.7.4.xpi');
  if (!fs.existsSync(xpi)) return t.skip('0.7.4 xpi not present');
  const result = await verifyCompanionFile(
    asFile('companion-0.7.4.xpi', fs.readFileSync(xpi)), manifest);
  assert.equal(result.kind, 'extension');
  assert.equal(result.native, false);
  assert.ok(result.mismatches.length >= 1);
});

test('AMO-style repack is currently not native (known packaging misalignment)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-amo-'));
  execFileSync('python3', [path.join(root, 'tools/build-companion-manifest.py'),
    '--package-dir', dir], {stdio: 'pipe'});
  const source = path.join(dir, manifest.extension.variants.firefox.package.file);
  const signed = path.join(dir, 'signed.xpi');
  execFileSync('python3', ['-c', `
import json, sys, zipfile
source, signed = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(source) as zin, zipfile.ZipFile(signed, 'w', zipfile.ZIP_DEFLATED) as zout:
    for item in zin.infolist():
        data = zin.read(item.filename)
        if item.filename == 'manifest.json':
            data = json.dumps(json.loads(data), indent=2).encode()
        zout.writestr(item.filename, data)
    zout.writestr('META-INF/manifest.mf', b'Manifest-Version: 1.0\\n')
`, source, signed], {stdio: 'pipe'});
  const result = await verifyCompanionFile(
    asFile('signed.xpi', fs.readFileSync(signed)), manifest);
  assert.equal(result.kind, 'extension');
  assert.equal(result.native, false);
  assert.ok(result.mismatches.includes('manifest.json'));
});
