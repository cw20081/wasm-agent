// Full Trunk UI, real agent/delegates and persistent WASM counter; only the loopback LLM is a deterministic fixture.
const fs = require("node:fs"), http = require("node:http"), path = require("node:path"), crypto = require("node:crypto"), assert = require("node:assert/strict");
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || "playwright");
const {waitForDebugSnapshot,debugRows}=require("./debug-opfs-snapshot.cjs");
const dist = path.resolve(process.env.DIST || path.join(__dirname, "../app/dist-release")), out = process.env.OUTPUT ? path.resolve(process.env.OUTPUT) : fs.mkdtempSync(path.join(require("os").tmpdir(), "wasm-owner-e2e-")), fixed = process.env.EXPECT !== "baseline";
fs.mkdirSync(out, { recursive: true });
console.log("Evidence directory:", out);
const bytes = [0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 3, 2, 1, 0, 6, 6, 1, 127, 1, 65, 0, 11, 7, 7, 1, 3, 105, 110, 99, 0, 0, 10, 13, 1, 11, 0, 35, 0, 65, 1, 106, 36, 0, 35, 0, 11];
const wasm = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(bytes)));
assert.deepEqual([wasm.exports.inc(), wasm.exports.inc()], [1, 2]);
const diagnostics=process.env.PLUGIN_DIAGNOSTICS==='1';
const traceCorrelation=process.env.PLUGIN_TRACE_CORRELATION==='1';
const html = ('<!doctype html><html><meta charset="utf-8"><body style="font:18px system-ui;padding:18px"><h2>WASM 測試計數器</h2><p>每次按鈕與工具呼叫都增加同一個 WASM global。</p><button id="add">手動計數一次</button>　<output id="value"></output><script>const inst=new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(' + JSON.stringify(bytes) + ')));window.countOne=()=>{const tally=inst.exports.inc();document.getElementById("value").textContent=String(tally);return {tally}};document.getElementById("add").onclick=window.countOne;<\/script></html>').replace('return {tally}',diagnostics
  ? 'if(tally===1)return {tally,stopReason:"user_closed_dialog"};if(tally===2)return {tally:"invalid"};return new Promise(resolve=>setTimeout(()=>resolve({tally}),2000))'
  : 'return {tally}');
const manifest = { manifestVersion: 2, id: "task_counter", name: "WASM 任務計數器", version: "1.0.0", headless: true, componentWorld: "wasm-agent:ui-plugin/plugin@1.0.0", bridge: "javascript", view: "index.html", tools: [{ name: "js_increment", description: "Increase the WASM mutable global once; return actual count.", inputSchema: { type: "object", properties: {} }, outputSchema: { type: "object", properties: { tally: { type: "integer" } }, required: ["tally"] } }], workspaceMethods: { js_increment: { path: ["countOne"], arguments: [] } }, workspaceAssets: [{ path: "index.html", url: "index.html", sha256: crypto.createHash("sha256").update(html).digest("hex") }] };
if(diagnostics)manifest.tools[0].outputSchema.properties.stopReason={type:"string"};
let origin, port, server, browser, page, plugin, phase = 0, rec, done = false;
const seq = { A: [], B: [], P: [], M: [], S: [], N: [], G: [] }, logs = [], errors = [], start = Date.now();
const log = (k, o) => {
  logs.push([Date.now() - start, k, o]);
  console.log(k, JSON.stringify(o));
}, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tc = (name, args, id, index = 0) => ({ index, id, type: "function", function: { name, arguments: JSON.stringify(args) } });
function tally(m) {
  const v = JSON.stringify(m.content).match(/tally[^:]{0,12}:\s*(\d+)/);
  assert(v, "Missing tally: " + JSON.stringify(m.content).slice(0, 220));
  return +v[1];
}
const campaign = process.env.CAMPAIGN_RECOVERY === "1"
  ? require("./plugin-campaign-recovery.cjs")({tc, tally, log, out})
  : null;
async function reply(b) {
  if (campaign) return campaign.reply(b,plugin.name);
  const l = b.messages.at(-1), prompt = JSON.stringify(b.messages.filter((m) => m.role === "user").at(-1)), tag = ["A", "B", "S"].find((t) => prompt.includes("QA_TASK_" + t));
  log("dispatch", [tag || "P", l.role, l.tool_call_id]);
  if (l.role === "user" && seq.N.length === 2 && seq.G.length === 2) {
    assert(JSON.stringify(b.messages).includes("QA_N_DONE"), "Nested child handoff missing");
    return { content: "巢狀實測完成：子任務 " + seq.N.join(" → ") + "，孫任務 " + seq.G.join(" → ") + "。" };
  }
  if (l.role === "user" && seq.N.length === 1 && seq.G.length === 2) {
    assert(JSON.stringify(b.messages).includes("QA_G_DONE"), "Grandchild handoff missing");
    return { tool_calls: [tc(plugin.name, {}, "incN2")] };
  }
  if (l.tool_call_id === "incN2") {
    seq.N.push(tally(l));
    return { content: "子任務實測 " + seq.N.join(" → ") + "（QA_N_DONE）。" };
  }
  if (prompt.includes("GRAND_COUNTER")) {
    if (l.role === "tool" && l.tool_call_id?.startsWith("incG")) {
      seq.G.push(tally(l));
      if (seq.G.length === 2) return { content: "孫任務實測 " + seq.G.join(" → ") + "（QA_G_DONE）。" };
    }
    return { tool_calls: [tc(plugin.name, {}, "incG" + (seq.G.length + 1))] };
  }
  if (prompt.includes("CHILD_NEST_COUNTER")) {
    if (l.role === "tool" && l.tool_call_id?.startsWith("incN")) {
      seq.N.push(tally(l));
      if (seq.N.length === 1) return { tool_calls: [tc("delegate", { task: "GRAND_COUNTER：用同一個 WASM 計數器兩次，回報數值。" }, "subG")] };
      if (seq.N.length === 2) return { content: "子任務實測 " + seq.N.join(" → ") + "（QA_N_DONE）。" };
    }
    return { tool_calls: [tc(plugin.name, {}, "incN" + (seq.N.length + 1))] };
  }
  if (prompt.includes("TOP_NEST_COUNTER")) {
    if (l.role === "tool" && l.tool_call_id === "subN") {
      assert(JSON.stringify(b.messages).includes("QA_N_DONE"));
      return { content: "巢狀實測完成：子任務 " + seq.N.join(" → ") + "，孫任務 " + seq.G.join(" → ") + "。" };
    }
    return { tool_calls: [tc("delegate", { task: "CHILD_NEST_COUNTER：計數一次，委派一個孫任務計數兩次，再計數一次。" }, "subN")] };
  }
  if (tag) {
    if (l.role === "tool" && l.tool_call_id?.startsWith("inc" + tag)) {
      seq[tag].push(tally(l));
      log("WASM", [tag, seq[tag].at(-1)]);
      if (page) log("live-counter-frames", await page.locator('iframe[title="WASM 任務計數器"]').count());
      if (seq[tag].length === 2) return { content: "QA_DONE_" + tag + " 實測：" + seq[tag].join(" → ") };
      assert(seq[tag].length < 2);
      await sleep(tag === "A" ? 420 : 130);
    }
    assert((b.tools || []).some((t) => t.function.name === plugin.name), "Tool not visible to " + tag);
    return { tool_calls: [tc(plugin.name, {}, "inc" + tag + (seq[tag].length + 1))] };
  }
  if (l.role === "tool" && l.tool_call_id?.startsWith("incP")) {
    seq.P.push(tally(l));
    log("WASM", ["P", seq.P.at(-1)]);
  }
  switch (phase++) {
    case 0:
      return { tool_calls: [tc(plugin.name, {}, "incP1")] };
    case 1:
      return { tool_calls: ["A", "B"].map((t, i) => tc("delegate", { task: "QA_TASK_" + t + "：使用同一個已安裝的 WASM 計數器兩次，回報實測值。" }, "delegate" + t, i)) };
    case 2:
      assert(["A", "B"].every((t) => JSON.stringify(b.messages).includes("QA_DONE_" + t)), "Missing child handoff");
      return { tool_calls: [tc(plugin.name, {}, "incP2")] };
    case 3:
      done = true;
      return { content: "實測結果（WASM 計數器回傳）\n\n主對話：" + seq.P.join(" → ") + "\n\n子任務 A：" + seq.A.join(" → ") + "\n\n子任務 B：" + seq.B.join(" → ") + "\n\n測試結束。" };
    default:
      throw Error("Unexpected extra turn");
  }
}
async function serve(req, res) {
  const url = new URL(req.url, "http://localhost").pathname, json = (o) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(o));
  if (url === "/counter/manifest.json") return json(manifest);
  if (url === "/counter/index.html") return res.writeHead(200, { "Content-Type": "text/html" }).end(html);
  if (url === "/v1/models") return json({ object: "list", data: [{ id: "fixture", object: "model" }] });
  if (url === "/v1/chat/completions") {
    const buf = [];
    for await (const c of req) buf.push(c);
    let d;
    try {
      d = await reply(JSON.parse(Buffer.concat(buf)));
    } catch (e) {
      errors.push(e.stack);
      log("provider-error", e.message);
      d = { content: "測試尚未完成。" };
    }
    return res.writeHead(200, { "Content-Type": "text/event-stream" }).end("data: " + JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", ...d }, finish_reason: d.tool_calls ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
  }
  const file = path.resolve(dist, decodeURIComponent(url).replace(/^\/+/, "") || "index.html");
  if (!file.startsWith(dist + "/") || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end();
  const types = { ".wasm": "application/wasm", ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };
  res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream", "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin", "Cache-Control": "no-cache" });
  fs.createReadStream(file).pipe(res);
}
async function allowUntil(text, time = 9e4) {
  const allow = page.locator("#permissions button[data-kind=allow_once]").first(), end = Date.now() + time;
  while (Date.now() < end && !errors.length) {
    if (await allow.isVisible()) {
      if (rec) await sleep(logs.some((row) => row[1] === "visible-permission") ? 600 : 3400);
      log("visible-permission", 1);
      await allow.click().catch(() => {
      });
    }
    if (await page.locator("#history").getByText(text, { exact: false }).first().isVisible()) return;
    await sleep(100);
  }
  throw Error(errors.join(";") || "Timed out: " + text);
}
(async () => {
  try {
    assert(fs.existsSync(dist + "/index.html"), "Full Trunk dist required");
    for (const filename of ["index.html", "runtime/agent_runtime_bg.wasm", "runtime/browser_client_bg.wasm"]) {
      log("dist-sha256", [filename, crypto.createHash("sha256").update(fs.readFileSync(path.join(dist, filename))).digest("hex")]);
    }
    server = http.createServer((req, res) => serve(req, res).catch((e) => {
      errors.push(e.stack);
      res.end();
    }));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    origin = "http://127.0.0.1:" + server.address().port;
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ["--no-sandbox", "--disable-dev-shm-usage", ...process.env.CHROMIUM_SINGLE_PROCESS ? ["--single-process", "--disable-gpu"] : []] });
    const ctx = await browser.newContext({ locale: "zh-TW", viewport: { width: 1280, height: 900 } });
    page = await ctx.newPage();
    page.setDefaultTimeout(25e3);
    page.on("pageerror", (e) => log("browser-error", e.message));
    page.on("dialog", async (d) => {
      log("dialog", d.type());
      await d.accept();
    });
    page.on("console", (c) => {
      if (["error", "warning"].includes(c.type())) log("console", c.text().slice(0, 400));
    });
    await page.goto(origin);
    await page.waitForFunction(() => document.documentElement.dataset.clientReady === "true");
    if (await page.locator("#language-auth").isVisible()) await page.selectOption("#language-auth", "zh-Hant");
    await page.click("#create-vault");
    await page.click("#private-inference");
    await page.fill("#provider-url", origin + "/v1");
    await page.fill("#provider-model", "fixture");
    await page.fill("#provider-max", "2048");
    await page.fill("#provider-context-limit", "24576");
    await page.check("#vault-key-only");
    await page.click("#provider-form button[type=submit]");
    await page.click("#close-recovery");
    await page.locator("#prompt").waitFor();
    plugin = await page.evaluate(async (url) => {
      const r = async (q) => JSON.parse(await wasmAgentUiTools(JSON.stringify(q), new AbortController().signal));
      await r({ action: "call", name: "wasm_ui_plugin__install", revision: "builtin:plugin-management:1", arguments: { source: url } });
      return (await r({ action: "list" })).find((x) => x.name.includes("task_counter") && x.name.includes("increment"));
    }, origin + "/counter/manifest.json");
    assert(plugin, "Installed real fixture missing");
    log("installed", plugin.name);
    if (process.env.RECORD) {
      fs.mkdirSync(out + "/frames", { recursive: true });
      let busy = false;
      rec = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
          await page.screenshot({ path: out + "/frames/" + Date.now() + ".jpg", type: "jpeg", quality: 82, timeout: 2e3 });
        } catch {
        } finally {
          busy = false;
        }
      }, 320);
    }
    if (diagnostics) {
      await page.click('#settings-toggle');
      await page.getByRole('tab',{name:'應用程式',exact:true}).click();
      await page.locator('label[for=debug-enabled]').click();
      await page.waitForFunction(()=>document.querySelector('#debug-enabled').checked===true);
      await page.click('#debug-level');
      await page.getByRole('option',{name:/Trace/}).click();
      await page.waitForFunction(()=>document.querySelector('#debug-level').value.includes('Trace'));
      await page.screenshot({path:out+'/trace.png'});
      await page.click('#settings-close');
      const results=await page.evaluate(async ({name,revision})=>{
        const call=signal=>wasmAgentUiTools(JSON.stringify({action:'call',name,revision,arguments:{}}),signal);
        const result=[];
        for(let i=0;i<3;i++){
          const c=new AbortController();
          if(i===2)setTimeout(()=>c.abort(),500);
          try{result.push(JSON.parse(await call(c.signal)).tally)}
          catch(e){result.push(c.signal.aborted?'aborted':e.message)}
        }
        return result;
      },plugin);
      const snapshot=await waitForDebugSnapshot(page,s=>{
        const rows=debugRows(s).filter(r=>r.component==='plugin');
        return ['completed','failed','cancelled'].every(status=>rows.some(r=>r.status===status))&&rows.filter(r=>r.status==='started').length>=3;
      },{allowMissing:true});
      const result={result:results,rows:debugRows(snapshot).filter(r=>r.component==='plugin')};
      fs.writeFileSync(out+'/host.json',JSON.stringify(result,null,2));
      log('diagnostics',[result.result,result.rows.map(r=>r.status)]);
      assert.deepEqual(result.result,[1,'ui.tools.invalid_result','aborted']);
      assert.deepEqual(result.rows.map(r=>r.status),['started','completed','started','failed','started','cancelled']);
      for(let i=0;i<result.rows.length;i+=2){
        const [start,end]=result.rows.slice(i,i+2);
        assert(start.span&&start.correlation);assert.equal(end.span,start.span);assert.equal(end.correlation,start.correlation);
      }
      assert(!JSON.stringify(result.rows).includes('user_closed_dialog'));
      done=true;
      return;
    }
    if (campaign) {
      await campaign.test(page, errors);
      done = true;
      return;
    }
    if(traceCorrelation){
      await page.click('#settings-toggle');await page.getByRole('tab',{name:'應用程式',exact:true}).click();
      await page.locator('label[for=debug-enabled]').click();
      await page.waitForFunction(()=>document.querySelector('#debug-enabled').checked===true);
      await page.click('#debug-level');await page.getByRole('option',{name:/Trace/}).click();
      await page.waitForFunction(()=>document.querySelector('#debug-level').value.includes('Trace'));
      await page.click('#settings-close');
    }
    await page.fill("#prompt", "委派兩個獨立子任務，各自呼叫同一個 WASM 計數器兩次；主對話在委派前、後也各呼叫一次。只回報實際讀到的數字。");
    if (rec) await sleep(4300);
    await page.click("#send");
    await allowUntil("測試結束。");
    assert(done);
    if(traceCorrelation){
      await page.waitForSelector('#send:enabled');
      const rows=debugRows(await waitForDebugSnapshot(page,snapshot=>{
        const rows=debugRows(snapshot);
        const parent=rows.find(r=>r.component==='session'&&r.operation==='turn'&&r.status==='started');
        const starts=rows.filter(r=>r.component==='plugin'&&r.status==='started'&&r.job&&r.span);
        return parent&&starts.length>=4&&starts.every(start=>rows.some(r=>r.component==='plugin'&&r.status==='completed'&&r.span===start.span&&r.job===start.job&&r.correlation===parent.correlation))&&
          rows.some(r=>r.component==='session'&&r.operation==='turn'&&r.status==='completed'&&r.correlation===parent.correlation);
      },{allowMissing:true}));
      fs.writeFileSync(out+'/trace-correlation.json',JSON.stringify(rows,null,2));
      const parent=rows.find(r=>r.component==='session'&&r.operation==='turn'&&r.status==='started');
      assert(parent);
      const starts=rows.filter(r=>r.component==='plugin'&&r.status==='started'&&r.job&&r.span);
      assert.equal(starts.length,4);
      assert.equal(new Set(starts.map(r=>r.span)).size,4);
      assert.equal(new Set(starts.map(r=>r.job)).size,2);
      for(const start of starts){
        assert.equal(start.correlation,parent.correlation);assert.equal(start.session,parent.session);
        assert.equal(rows.filter(r=>r.component==='plugin'&&r.status==='completed'&&r.span===start.span&&r.job===start.job&&r.correlation===parent.correlation).length,1);
      }
      log('PASS child host plugin span correlation',starts.length);
    }
    const three = [seq.A, seq.B, seq.P];
    assert(three.every((x) => x.length === 2));
    if (fixed) assert(three.every((x) => x.join(",") === "1,2"));
    else assert.deepEqual(three.flat().sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
    log("A,B,P", three);
    const remaining = await page.locator('iframe[title="WASM 任務計數器"]').count();
    log("frames-after-child-release", remaining);
    assert.equal(remaining, 1, "Only foreground runtime should survive child completion");
    await page.screenshot({ path: out + "/main.png" });
    if (rec) await sleep(6600);
    if (!await page.locator(".workspace-editor-panel:visible").count()) await page.click("#editor-toggle");
    await page.locator(".workspace-editor-panel:visible .workspace-editor-toolbar select").first().selectOption("task_counter");
    const frame = page.frameLocator('iframe[title="WASM 任務計數器"]').frameLocator('iframe[data-plugin-guest]');
    for (let i = 0; i < 2; i++) {
      await frame.locator("#add").click();
      seq.M.push(Number(await frame.locator("#value").innerText()));
      if (rec) await sleep(1800);
    }
    await page.screenshot({ path: out + "/manual.png" });
    if (rec) await sleep(2600);
    await page.locator('.workspace-editor-panel[aria-label="WASM 任務計數器"] .workspace-editor-toolbar button').last().click();
    assert.deepEqual(seq.M, fixed ? [3, 4] : [7, 8]);
    log("manual", seq.M);
    if (!await page.locator("#new-session").isVisible()) await page.click("#sidebar-toggle");
    await page.click("#new-session");
    await page.click(".session-ordinary");
    await page.fill("#prompt", "QA_TASK_S：在這個新的普通對話，請用相同 WASM 計數器兩次，回報實測值。");
    if (rec) await sleep(3300);
    await page.click("#send");
    await allowUntil("QA_DONE_S");
    assert.deepEqual(seq.S, fixed ? [5, 6] : [9, 10]);
    log("second ordinary", seq.S);
    await page.screenshot({ path: out + "/second.png" });
    if (rec) await sleep(4800);
    if (fixed && process.env.NESTED !== "0") {
      await page.fill("#prompt", "TOP_NEST_COUNTER：驗證子任務和孫任務不共享同一個 WASM 計數器。");
      await page.click("#send");
      await allowUntil("巢狀實測完成");
      assert.deepEqual(seq.N, [1, 2]);
      assert.deepEqual(seq.G, [1, 2]);
      log("nested", { child: seq.N, grandchild: seq.G });
      assert.equal(await page.locator('iframe[title="WASM 任務計數器"]').count(), 1);
      await page.screenshot({ path: out + "/nested.png" });
      if (rec) await sleep(4500);
    }
    log("PASS", fixed ? "fixed" : "baseline");
  } catch (e) {
    console.error(e.stack);
    process.exitCode = 1;
    if (page && await page.locator("#prompt").isVisible().catch(() => false)) try {
      console.log((await page.locator("#history").innerText()).slice(-2600));
      await page.screenshot({ path: out + "/failure.png" });
    } catch {
    }
  } finally {
    if (rec) clearInterval(rec);
    fs.writeFileSync(out + "/evidence.json", JSON.stringify({ seq, logs, errors, phase, done }, null, 2));
    if (browser) await browser.close().catch(() => {
    });
    if (server) server.close();
  }
})();
