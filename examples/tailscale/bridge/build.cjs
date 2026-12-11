// Build against a clean checkout of the pinned official upstream revision.
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const root = process.argv[2];
if (!root) throw Error('Usage: node build.cjs <clean-tailscale-checkout> [output.wasm]');
const revision = 'a3215f1f9d3afd4a35973e4df12dc5fca87a3056';
const actual = cp.execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
if (actual !== revision) throw Error(`Expected upstream ${revision}, got ${actual}`);
const rel = 'cmd/tsconnect/wasm/wasm_js.go';
if (cp.execFileSync('git', ['status', '--porcelain', '--', rel], { cwd: root, encoding: 'utf8' }).trim()) throw Error('Upstream WASM source is modified');
const source = path.join(root, rel);
const original = fs.readFileSync(source, 'utf8');
const controlSource = path.join(root, 'control/controlhttp/client_js.go');
if (cp.execFileSync('git', ['status', '--porcelain', '--', 'control/controlhttp/client_js.go'], { cwd: root, encoding: 'utf8' }).trim()) throw Error('Upstream control client is modified');
const controlOriginal = fs.readFileSync(controlSource, 'utf8');
const derpSource = path.join(root, 'derp/derphttp/derphttp_client.go');
if (cp.execFileSync('git', ['status', '--porcelain', '--', 'derp/derphttp/derphttp_client.go'], { cwd: root, encoding: 'utf8' }).trim()) throw Error('Upstream DERP client is modified');
const derpOriginal = fs.readFileSync(derpSource, 'utf8');
const derpNeedle = '\treturn fmt.Sprintf("%s://%s/derp", proto, node.HostName)';
if (derpOriginal.split(derpNeedle).length !== 2) throw Error('Upstream DERP URL generation has changed');
const portNeedle = '\twsURL := &url.URL{';
if (controlOriginal.split(portNeedle).length !== 2) throw Error('Upstream control client has changed');
const needle = '\t\t"run": js.FuncOf(func(this js.Value, args []js.Value) any {';
if (original.split(needle).length !== 2) throw Error('Upstream API has changed');
const addition = '\t\t"setExitNode": js.FuncOf(func(_ js.Value, args []js.Value) any { return jsIPN.setExitNode(args[0].String()) }),\n\t\t"request": js.FuncOf(func(_ js.Value, args []js.Value) any { opts := js.Undefined(); if len(args) > 1 { opts = args[1] }; return jsIPN.request(args[0].String(), opts) }),\n\t\t"requestStream": js.FuncOf(func(_ js.Value, args []js.Value) any { opts := js.Undefined(); if len(args) > 1 { opts = args[1] }; return jsIPN.requestStream(args[0].String(), opts) }),\n\t\t"dialTCP": js.FuncOf(func(_ js.Value, args []js.Value) any { useTLS := len(args) > 1 && args[1].Type() == js.TypeBoolean && args[1].Bool(); return jsIPN.dialTCP(args[0].String(), useTLS) }),\n';
const target = path.join(root, 'cmd/tsconnect/wasm/wasm_agent_bridge.go');
const roots = path.join(root, 'cmd/tsconnect/wasm/wasm_agent_roots.pem');
if (fs.existsSync(target)) throw Error('Bridge file already exists');
if (fs.existsSync(roots)) throw Error('CA bundle already exists in upstream checkout');
try {
  fs.writeFileSync(source, original.replace(needle, addition + needle));
  fs.writeFileSync(controlSource, controlOriginal.replace(portNeedle,
    '\tif wsScheme == "wss" && d.HTTPSPort != "" && d.HTTPSPort != "443" { host = net.JoinHostPort(host, d.HTTPSPort) }\n' + portNeedle));
  fs.writeFileSync(derpSource, derpOriginal.replace(derpNeedle,
    '\thost := node.HostName\n\tif node.DERPPort != 0 && node.DERPPort != 443 { host = net.JoinHostPort(host, fmt.Sprint(node.DERPPort)) }\n\treturn fmt.Sprintf("%s://%s/derp", proto, host)'));
  fs.copyFileSync(path.join(__dirname, 'bridge.go'), target);
  fs.copyFileSync(process.env.TS_CA_BUNDLE || '/etc/ssl/certs/ca-certificates.crt', roots);
  const output = path.resolve(process.argv[3] || 'tailscale-bridge.wasm');
  cp.execFileSync('go', ['build', '-o', output, './cmd/tsconnect/wasm'], { cwd: root, stdio: 'inherit', env: { ...process.env, GOOS: 'js', GOARCH: 'wasm' } });
  console.log(output);
} finally {
  fs.writeFileSync(source, original);
  fs.writeFileSync(controlSource, controlOriginal);
  fs.writeFileSync(derpSource, derpOriginal);
  fs.rmSync(target, { force: true });
  fs.rmSync(roots, { force: true });
}
