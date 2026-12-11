// Rebuild the files used by examples/tailscale/manifest.json.
// Usage: node package.cjs <main.wasm> <matching Go wasm_exec.js>
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {tmpdir} = require('node:os');

const [wasm, runtime] = process.argv.slice(2);
const root = path.resolve(__dirname, '..');
if (wasm === '--refresh' && !runtime) {
  const manifestPath = path.join(root, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const entry of [...manifest.workspaceAssets, ...manifest.workspaceArchives]) {
    if (typeof entry.url !== 'string' || !/^[\w.-]+$/.test(entry.url)) throw Error('Expected a local package filename');
    entry.sha256 = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, entry.url))).digest('hex');
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  process.exit(0);
}
if (!wasm || !runtime) throw Error('Expected main.wasm and the matching Go wasm_exec.js, or --refresh');
const directory = fs.mkdtempSync(path.join(tmpdir(), 'tailscale-package-'));
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const runtimeEntry = `
export async function createIPN(config) {
  const go = new globalThis.Go();
  const wasm = await WebAssembly.instantiateStreaming(fetch(config.wasmURL), go.importObject);
  go.run(wasm.instance).catch(config.panicHandler || console.error);
  return globalThis.newIPN(config);
}
`;

try {
  fs.copyFileSync(wasm, path.join(directory, 'main.wasm'));
  fs.writeFileSync(path.join(directory, 'pkg.js'), fs.readFileSync(runtime, 'utf8') + runtimeEntry);
  const archiveName = 'tailscale-bridge.tgz';
  const temporaryArchive = path.join(directory, archiveName);
  const files = ['pkg.js', 'main.wasm'];
  execFileSync('tar', ['--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
    '--mode=0644', '-czf', temporaryArchive, '-C', directory, ...files]);
  const manifestPath = path.join(root, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.workspaceAssets = ['tailscale.html', 'tailscale-websocket.js'].map(name => ({
    path: name, url: name, sha256: sha256(fs.readFileSync(path.join(root, name))),
  }));
  manifest.workspaceArchives = [{
    url: archiveName, format: 'tar.gz', sha256: sha256(fs.readFileSync(temporaryArchive)), files,
  }];
  fs.copyFileSync(temporaryArchive, path.join(root, archiveName));
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
} finally {
  fs.rmSync(directory, {recursive: true, force: true});
}
