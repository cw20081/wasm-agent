// Build the DeckCraft live-editor wasm plugin package.
//
//   node tools/mcp-adapter/apps/deckcraft/build-plugin.mjs [--fork DIR]
//        [--out DIR] [--asset-base URL] [--inline] [--skip-build]
//
// Compiles apps/deckcraft-web from a DeckCraft checkout (the fork that runs
// the MCP server in the live editor), runs wasm-bindgen into .pkg/, then
// hands off to the generic MCP adapter builder (tools/mcp-adapter/)
// with config.json: it reads the MCP catalog from the exact wasm being
// shipped, derives the 16 named js_* tools with autoSpec, and writes the
// standard installable plugin shape — manifest.json +
// deckcraft-plugin-<version>.tar.gz (SHA-256-pinned, relative URL;
// examples/deckcraft/ holds that manifest) — plus the loose package
// files. The panel is the original egui editor and agent tools operate
// on the same document. --asset-base instead references loose files by
// URL (serve --out at that base); --inline embeds base64 (host-capped,
// not viable for a real editor wasm). Without --out the package goes to
// $TMPDIR/wasm-agent-plugins/deckcraft/, never back into examples/. The
// build also compiles the standalone headless host
// (apps/deckcraft-agent-wasm) into .test-pkg/ for adapter.test.mjs; it is
// not part of the package. .pkg/ and .test-pkg/ are not committed.
// The wasm-bindgen CLI must match the fork's locked wasm-bindgen version
// (0.2.129 at the recorded upstream commit); set WASM_BINDGEN to its path
// when the default `wasm-bindgen` on PATH is a different version.
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildPlugin, stripWasmNames} from '../../build-plugin.mjs';
import {tmpdir} from 'node:os';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const here = dirname(fileURLToPath(import.meta.url));
const fork = resolve(opt('--fork', join(process.env.HOME, 'workspace/deckcraft-fork')));
const assetBase = opt('--asset-base', null);
const outDir = resolve(opt('--out', join(tmpdir(), 'wasm-agent-plugins', 'deckcraft')));
const skipBuild = args.includes('--skip-build');
const pkgDir = join(here, '.pkg');
const testPkg = join(here, '.test-pkg');

if (!skipBuild) {
  const env = {...process.env, PATH: `${process.env.HOME}/.cargo/bin:${process.env.PATH}`};
  const build = (pkg, binWasm, outDir, outName) => {
    console.log(`cargo build --profile wasm-release -p ${pkg} (wasm32) in`, fork);
    execFileSync('cargo', ['build', '--profile', 'wasm-release', '-p', pkg,
      '--target', 'wasm32-unknown-unknown'], {cwd: fork, env, stdio: 'inherit'});
    rmSync(outDir, {recursive: true, force: true});
    mkdirSync(outDir, {recursive: true});
    // Strip the name section before wasm-bindgen: on a module this size it is
    // tens of MB that bindgen would otherwise hold in memory (and the generic
    // builder strips it from the shipped wasm anyway).
    const stripped = join(outDir, outName + '-stripped.wasm');
    writeFileSync(stripped, stripWasmNames(readFileSync(
      join(fork, 'target/wasm32-unknown-unknown/wasm-release', binWasm))));
    execFileSync(process.env.WASM_BINDGEN || 'wasm-bindgen', ['--target', 'web', '--out-name', outName,
      '--out-dir', outDir, stripped],
      {env, stdio: 'inherit'});
    rmSync(stripped, {force: true});
  };
  build('deckcraft-web', 'deckcraft-web.wasm', pkgDir, 'deckcraft_web');
  build('deckcraft-agent-wasm', 'deckcraft_agent_wasm.wasm', testPkg, 'deckcraft_agent_wasm');
  const testWasm = join(testPkg, 'deckcraft_agent_wasm_bg.wasm');
  writeFileSync(testWasm, stripWasmNames(readFileSync(testWasm)));
  // Optional full wasm-opt -Oz (slow on small VMs); the generic builder
  // always strips the name section, which is most of the win.
  if (process.env.WASM_OPT) {
    const wasmPath = join(pkgDir, 'deckcraft_web_bg.wasm');
    execFileSync(process.env.WASM_OPT, ['-Oz', wasmPath, '-o', wasmPath + '.opt'], {stdio: 'inherit'});
    renameSync(wasmPath + '.opt', wasmPath);
  }
}
if (!existsSync(join(pkgDir, 'deckcraft_web_bg.wasm')))
  throw new Error(`no built wasm package in ${pkgDir} (run without --skip-build first)`);

const config = JSON.parse(readFileSync(join(here, 'config.json'), 'utf8'));
await buildPlugin(config, {baseDir: here, outDir, assetBase,
                           inline: args.includes('--inline')});
