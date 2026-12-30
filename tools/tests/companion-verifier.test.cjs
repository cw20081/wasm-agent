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
    .replace(/const defaultAllowedOrigins = \[[^\]]+\];/,
             "const defaultAllowedOrigins = ['https://agent.example.com'];");
  const result = await verifyCompanionFile(
    asFile('wasm-agent.user.js', Buffer.from(text)), manifest);
  assert.equal(result.native, true);
  assert.deepEqual(result.customOrigins, ['https://agent.example.com']);
});

test('web-ext Firefox package and simulated AMO-signed copy verify native', async () => {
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
  // Simulate AMO signing of the Firefox package: re-pack deflated in a
  // different entry order, re-serialize manifest.json the AMO way
  // (JSON.stringify(..., 2), no trailing newline -- already the shipped
  // form), and add META-INF/ signature files. Shipped files stay
  // byte-identical, so the signed copy must verify native + signed.
  const signedPath = path.join(dir, 'simulated-signed.xpi');
  const tamperedPath = path.join(dir, 'simulated-signed-tampered.xpi');
  const alteredIdentityPath = path.join(dir, 'simulated-signed-altered-identity.xpi');
  execFileSync('python3', ['-c', `
import json, sys, zipfile
src, signed, tampered, altered_identity = sys.argv[1:5]
with zipfile.ZipFile(src) as archive:
    contents = {name: archive.read(name) for name in archive.namelist()}
def write(path, files):
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as archive:
        for name in reversed(sorted(files)):
            archive.writestr(name, files[name])
        for name in ('META-INF/manifest.mf', 'META-INF/mozilla.sf',
                     'META-INF/mozilla.rsa', 'META-INF/cose.manifest',
                     'META-INF/cose.sig'):
            archive.writestr(name, b'simulated signature')
manifest = json.loads(contents['manifest.json'])
contents['manifest.json'] = json.dumps(
    manifest, indent=2, ensure_ascii=False).encode()
write(signed, contents)
write(altered_identity, {**contents, 'companion-identity.js': contents['companion-identity.js'] + b' '})
manifest['permissions'].append('cookies')
contents['manifest.json'] = json.dumps(
    manifest, indent=2, ensure_ascii=False).encode()
write(tampered, contents)
`, path.join(dir, manifest.extension.variants.firefox.package.file),
    signedPath, tamperedPath, alteredIdentityPath], {stdio: 'pipe'});
  const signed = await verifyCompanionFile(
    asFile('signed.xpi', fs.readFileSync(signedPath)), manifest);
  assert.equal(signed.native, true);
  assert.equal(signed.signed, true);
  const tampered = await verifyCompanionFile(
    asFile('tampered.xpi', fs.readFileSync(tamperedPath)), manifest);
  assert.equal(tampered.native, false);
  assert.ok(tampered.mismatches.includes('manifest.json'));
  const alteredIdentity = await verifyCompanionFile(
    asFile('altered-identity.xpi', fs.readFileSync(alteredIdentityPath)), manifest);
  assert.equal(alteredIdentity.native, false);
  assert.deepEqual(alteredIdentity.mismatches, ['companion-identity.js']);
});

test('signed legacy xpi is not native for the current manifest', async (t) => {
  const xpi = process.env.LEGACY_SIGNED_XPI || path.join(os.homedir(), 'workspace/user/files/abcb2baa45e84410a44f-0.7.4.xpi');
  if (!process.env.LEGACY_SIGNED_XPI && !fs.existsSync(xpi)) return t.skip('Set LEGACY_SIGNED_XPI to a signed prior release');
  const result = await verifyCompanionFile(
    asFile(path.basename(xpi), fs.readFileSync(xpi)), manifest);
  assert.equal(result.kind, 'extension');
  assert.equal(result.native, false);
  assert.equal(result.signed, true);
  assert.ok(result.mismatches.length >= 1);
});
