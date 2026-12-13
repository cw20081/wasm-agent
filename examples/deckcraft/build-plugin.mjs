// Build the DeckCraft live-editor wasm plugin package.
//
//   node examples/deckcraft/build-plugin.mjs [--fork DIR]
//        [--asset-base URL] [--skip-build]
//
// Compiles apps/deckcraft-web from a DeckCraft checkout (the fork that runs
// the MCP server in the live editor), runs wasm-bindgen into .pkg/, then
// hands off to the generic MCP adapter builder (examples/mcp-adapter/)
// with config.json: it reads the MCP catalog from the exact wasm being
// shipped, derives the 16 named js_* tools with autoSpec, and writes
// dist/{index.html,adapter.js,adapter-core.js,pkg/*,manifest.json} with
// SHA-256-pinned workspaceAssets. The panel is the original egui editor and
// agent tools operate on the same document. With --asset-base the assets
// are referenced by URL (serve dist/ at that base); without it they are
// embedded base64, which the host caps — a real editor wasm needs the
// asset-base form. The build also compiles the standalone headless host
// (apps/deckcraft-agent-wasm) into .test-pkg/ for adapter.test.mjs; it is
// not part of the package. dist/, .pkg/ and .test-pkg/ are not committed.
// The wasm-bindgen CLI must match the fork's locked wasm-bindgen version
// (0.2.129 at the recorded upstream commit); set WASM_BINDGEN to its path
// when the default `wasm-bindgen` on PATH is a different version.
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildPlugin, stripWasmNames} from '../mcp-adapter/build-plugin.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const here = dirname(fileURLToPath(import.meta.url));
const fork = resolve(opt('--fork', join(process.env.HOME, 'workspace/deckcraft-fork')));
const assetBase = opt('--asset-base', null);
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
await buildPlugin(config, {baseDir: here, outDir: join(here, 'dist'), assetBase});
