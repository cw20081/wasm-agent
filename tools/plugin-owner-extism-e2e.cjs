// Runs a real Extism KV module through the production host and worker in Chromium. No chat frontend here.
const path = require("path"), fs = require("fs"), http = require("http"), assert = require("assert/strict"), { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || "playwright");
const checkout = path.resolve(__dirname, ".."), repo = path.resolve(process.env.SOURCE || checkout), fixed = process.env.EXPECT !== "baseline";
const esbuild = require(checkout + "/app/node_modules/esbuild"), src = repo + "/app/src-web/", ns = checkout + "/app/node_modules";
function leb(n) {
  let o = [];
  do {
    let b = n & 127;
    n >>>= 7;
    o.push(n ? b | 128 : b);
  } while (n);
  return o;
}
const vec = (a) => [...leb(a.length), ...a.flat()], str = (s) => vec([...Buffer.from(s)]), sect = (i, c) => [i, ...leb(c.length), ...c], fun = (a, r) => [96, ...vec(a), ...vec(r)];
const i64 = 126, i32 = 127, types = [fun([i64], [i64]), fun([i64, i32], []), fun([i64, i64], []), fun([], [i64]), fun([], [i32])], imports = [["alloc", 0], ["store_u8", 1], ["var_get", 0], ["var_set", 2], ["output_set", 2], ["input_offset", 3], ["length", 0]].map(([n, i]) => [...str("extism:host/env"), ...str(n), 0, i]);
const body = [1, 2, i64, 66, 1, 16, 0, 33, 0, 32, 0, 65, 203, 0, 16, 1, 32, 0, 16, 2, 33, 1, 32, 1, 80, 4, 64, 16, 5, 33, 1, 11, 32, 1, 32, 1, 16, 6, 16, 4, 32, 0, 16, 5, 16, 3, 65, 0, 11];
const bytes = [0, 97, 115, 109, 1, 0, 0, 0, ...sect(1, vec(types)), ...sect(2, vec(imports)), ...sect(3, [1, 4]), ...sect(7, [1, ...str("run"), 0, 7]), ...sect(10, [1, ...leb(body.length), ...body])];
assert(WebAssembly.validate(Uint8Array.from(bytes)));
(async () => {
  let b, s;
  try {
    const map = {};
    for (const [route, file] of [["/host.js", "plugin-binary.js"], ["/plugin-binary-worker.js", "plugin-binary-worker.js"]]) map[route] = (await esbuild.build({ entryPoints: [src + file], bundle: true, format: "esm", write: false, nodePaths: [ns] })).outputFiles[0].text;
    s = http.createServer((req, res) => {
      if (map[req.url]) return res.writeHead(200, { "Content-Type": "text/javascript" }).end(map[req.url]);
      res.end("<!doctype html><title>Extism KV regression</title>");
    });
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    b = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || void 0, args: ["--no-sandbox", "--disable-dev-shm-usage", "--single-process", "--disable-gpu"] });
    const p = await b.newPage();
    p.on("console", (m) => console.log("browser", m.type(), m.text()));
    await p.goto("http://127.0.0.1:" + s.address().port);
    const out = await p.evaluate(async (bytes2) => {
      const { runBinary, forgetBinaryState } = await import("/host.js"), rev = "synthetic-revision", pkg = { revision: rev, interface: { profile: "extism", export: "run" }, limits: { timeoutMs: 5e3, memoryMiB: 64 } };
      const call = (tag, which) => runBinary(pkg, Uint8Array.from(bytes2).buffer, { input: tag }, new AbortController().signal, which === null ? rev : JSON.stringify([which, rev]));
      const seq = [];
      for (const [tag, id] of [["P1", null], ["A1", "A"], ["B1", "B"], ["A2", "A"], ["B2", "B"], ["P2", null]]) seq.push(await call(tag, id));
      forgetBinaryState(JSON.stringify(["A", rev]));
      seq.push(await call("A3", "A"), await call("B3", "B"));
      return seq;
    }, bytes);
    const expected = fixed ? ["P1", "A1", "B1", "A1", "B1", "P1", "A3", "B2"] : ["P1", "P1", "A1", "B1", "A2", "B2", "P2", "A3"];
    assert.deepEqual(out, expected);
    console.log(JSON.stringify({ fixed, out, expected }));
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    if (b) await b.close();
    if (s) s.close();
  }
})();
