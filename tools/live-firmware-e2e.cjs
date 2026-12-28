const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
// Run tools/backup-browser-smoke.cjs with DEV_MODEL_BASE pointing at a local /v1 server.
// Use a disposable build environment with Clang, wasm-ld, Icarus and Yosys.
const original = require('./tests/firmware/failing-pair.json');
const { verify } = require('./firmware-check.cjs');
function repairTask() {
  const baseline = verify(original);
  assert(
    !baseline.ok && baseline.problem.includes('C word') && baseline.problem.includes('RTL cycle'),
    'Both baseline defects must reproduce',
  );
  console.log('Reproduced:', baseline.problem);
  return (
    'Replace the two failing modules from the contract. Regression trace: ' +
    baseline.problem +
    '\n'
  );
}

module.exports = async ({ browser, origin, ready }) => {
  const repair = process.env.DEV_REPAIR === '1';
  const task =
    (repair ? repairTask() : '') +
    `TMP102 sensor interface, normal mode. Implement BOTH source files. Output only two fenced blocks, no testbench.
1. C11 #include <stdint.h> and int16_t decode(uint8_t msb, uint8_t lsb).
Big endian word. Shift the combined unsigned word right by FOUR to discard the low nibble. Now the result is unsigned 0..4095. Convert to signed counts by subtracting 4096 if >=2048. Return counts directly. Do not use signed right shift.
2. SystemVerilog module temp_rx(input logic clk, rst_n, valid, input logic [15:0] word_in, output logic signed [15:0] sample);
Use exactly one always_ff @(posedge clk), no intermediate signals. Synchronous reset. Priority:
- rst_n low: clear sample.
- else if valid: assign the signed 12-bit part-select bits 15 down to 4 of word_in, use $signed for sign extension.
- omit the final else so the register retains its value.
Use nonblocking assignments. End with endmodule. /no_think`;
  const base = process.env.DEV_MODEL_BASE;
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname));
  const viewport = { width: 1366, height: 850 };
  const dir = process.env.DEV_OUTPUT;
  if (dir) fs.mkdirSync(dir, { recursive: true });
  const started = Date.now(),
    events = [],
    requests = [];
  const page = await browser.newPage({
    locale: 'zh-TW',
    viewport,
    recordVideo: process.env.DEV_VIDEO_DIR && { dir: process.env.DEV_VIDEO_DIR, size: viewport },
  });
  const mark = async (label) => {
    console.log(label);
    events.push({ time: (Date.now() - started) / 1000, label, mode: '本機推論 · MCU + FPGA' });
    if (page.video()) await page.waitForTimeout(2000);
  };
  page.on('dialog', (d) => d.accept());
  page.on('request', (r) => {
    if (r.url() === base + '/chat/completions') requests.push(r.postDataJSON());
  });
  try {
    await page.goto(origin);
    await ready(page);
    await page.click('#create-vault');
    await page.click('#private-inference');
    await page.fill('#provider-url', base);
    await page.click('#inference-discover');
    await page.waitForSelector('#inference-models', { timeout: 110000 });
    const model = process.env.DEV_MODEL || (await page.inputValue('#provider-model'));
    assert(model);
    await page.selectOption('#inference-models', model);
    await page.check('#vault-key-only');
    await page.click('#provider-form button[type=submit]');
    await page.click('#close-recovery');
    await page.waitForSelector('#prompt');
    await page.fill('#prompt', task);
    await page.selectOption('#mode', 'chat');
    await page.waitForFunction(
      () =>
        document.querySelector('#mode').value === 'chat' &&
        !document.querySelector('#send').disabled,
    );
    await page.waitForTimeout(800);
    await mark(
      repair ? '提交 TMP102 韌體和 RTL 的真實失敗紀錄' : '從空白實作 TMP102 韌體與 FPGA 介面',
    );
    let prompt = task;
    for (let attempt = 1; attempt <= 3; attempt++) {
      await page.fill('#prompt', prompt);
      await page.click('#send');
      const replies = page.locator('#history article[data-user=false]');
      await replies.nth(attempt - 1).waitFor({ timeout: 900000 });
      await page.waitForFunction(
        () => !document.querySelector('#send').disabled,
        {},
        { timeout: 900000 },
      );
      const reply = replies.nth(attempt - 1);
      const blocks = (await reply.locator('pre').allTextContents()).filter((s) => s.trim());
      console.log({ attempt, model, blocks: blocks.map((x) => x.length) });
      if (dir)
        fs.writeFileSync(path.join(dir, 'attempt-' + attempt + '.json'), JSON.stringify(blocks));
      await mark('檢查本機模型交付的兩份原始碼');
      for (const block of await reply.locator('pre:visible').all()) {
        if (!(await block.textContent()).trim()) continue;
        await block.scrollIntoViewIfNeeded();
        if (page.video()) await page.waitForTimeout(1300);
      }
      assert.equal(requests.length, attempt);
      assert(requests.every((r) => r.model === model && !r.tools?.length));
      const result = verify(blocks, dir);
      console.log(result);
      if (result.ok) {
        await mark('C 與 RTL 通過 65,536 個輸入組合');
        await mark('合成前後各通過 66,185 個週期');
        console.log('PASS', model, attempt);
        return;
      }
      if (attempt === 3) throw Error(result.problem);
      prompt =
        'Verification failed: ' +
        result.problem +
        ' Correct the implementation. Return both complete fenced code blocks, C then SystemVerilog, no prose. /no_think';
      await mark('自動回送驗證失敗資訊');
    }
  } finally {
    const video = page.video();
    await page.close();
    if (dir && video)
      fs.writeFileSync(
        path.join(dir, 'markers.json'),
        JSON.stringify({
          events,
          elapsed: (Date.now() - started) / 1000,
          path: await video.path(),
        }),
      );
  }
};
