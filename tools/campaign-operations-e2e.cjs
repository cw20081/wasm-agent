const assert = require('node:assert/strict');
const { campaign } = require('../app/generated/projects.json');

// Extend the shipped template as a normal workspace project. No extra trust
// is granted for templates once they have been copied or changed.
function project() {
  const actions = {
    budget: { recipe: 'budget.yaml' },
    audit: { skill: 'delegation' },
    legal: { acp: 'Third' },
    brand: { acp: 'Delegation ACP' },
  };
  const extra = [
    { kind: 'recipe', action: 'budget', label: 'Check allocation' },
    { kind: 'tool', action: 'budget', target: 'write_file', label: 'Save budget' },
    { kind: 'sub-agent', action: 'audit', label: 'Independent budget check' },
    { kind: 'tool', action: 'audit', target: 'read_file', label: 'Inspect saved budget' },
    {
      kind: 'tool',
      action: 'audit',
      target: 'wasm_ui_audit_math__add',
      label: 'Verify allocation with WASM',
    },
    { kind: 'acp', action: 'legal', label: 'Legal review' },
    { kind: 'acp', action: 'brand', label: 'Brand review' },
  ];
  const entry = campaign['APP.md']
    .replace(
      /~~~actions\n(.*?)\n~~~/s,
      (_, original) =>
        '~~~actions\n' + JSON.stringify({ ...JSON.parse(original), ...actions }) + '\n~~~',
    )
    .replace(
      /~~~flow\n(.*?)\n~~~/s,
      (_, original) => '~~~flow\n' + JSON.stringify([...JSON.parse(original), ...extra]) + '\n~~~',
    );
  const recipe = [
    'title: Check allocation',
    'description: Record the verified split',
    'prompt: |-',
    '  ```javascript',
    "  const split=JSON.parse(input.split); if(split.search+split.linkedin!==Number(input.budget))throw Error('budget');",
    "  await tools.write_file({path:'approved-allocation.json',content:input.split}); return split;",
    '  ```',
    'parameters:',
    ...['split', 'budget'].flatMap((key) => [
      '- key: ' + key,
      '  input_type: string',
      '  requirement: required',
      '  description: ' + key,
    ]),
  ].join('\n');
  function delivery() {
    const open = document.getElementById('open');
    const btn = document.createElement('button');
    btn.id = 'deliver';
    btn.textContent = 'Verify proposal';
    open.after(btn);
    const receipt = document.createElement('output');
    receipt.id = 'receipt';
    btn.after(receipt);
    btn.onclick = async () => {
      const data = wasmAgentState.load();
      if (data?.done?.length !== 14) return;
      btn.disabled = true;
      receipt.textContent = 'Running';
      const results = data.results || {};
      const request = async (key, payload) => {
        if (Object.hasOwn(results, key)) return;
        results[key] = await wasmAgentApp.run(key, payload);
        wasmAgentState.save({ ...data, results });
        receipt.textContent = JSON.stringify(results);
      };
      try {
        await request('budget', {
          budget: String(data.input.budget),
          split: data.done.find((s) => s.id === 'media').text,
        });
        await request('audit', 'Delegate verification of approved-allocation.json to a sub-agent');
        const proposal = data.done.find((s) => s.id === 'copy').text;
        for (const key of ['legal', 'brand'])
          await request(key, 'Review campaign ' + proposal + ' ' + results.audit);
      } catch {
        receipt.textContent = 'Stopped';
      } finally {
        btn.disabled = false;
      }
    };
  }
  return {
    ...campaign,
    'APP.md': entry + '\n{{include delivery.js}}',
    'budget.yaml': recipe,
    'delivery.js': '(' + delivery.toString() + ')()',
  };
}

module.exports = async ({ page, delegations, mark }) => {
  const { stages } = await import('../app/projects/campaign/logic.mjs');
  const path = 'app/campaign-audit/APP.md';
  const assignments = [],
    checks = [];
  const files = project();
  const install = async (files) =>
    page.evaluate(async (files) => {
      let dir = await navigator.storage.getDirectory();
      for (const name of ['wasm-agent', 'workspace', 'app', 'campaign-audit'])
        dir = await dir.getDirectoryHandle(name, { create: true });
      for (const [file, text] of Object.entries(files)) {
        const writer = await (await dir.getFileHandle(file, { create: true })).createWritable();
        await writer.write(text);
        await writer.close();
      }
    }, files);
  await install(files);
  const math = await require('./plugin-parallel-e2e.cjs').installMath(page);
  assert.equal(math.name, 'wasm_ui_audit_math__add');
  await page.evaluate(() => wasmAgentSetJavaScriptEnabled(true));
  const url = '**/v1/chat/completions';
  const tool = (name, args) => ({
    tool_calls: [
      {
        index: 0,
        id: 'audit' + checks.length,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
  const reply = async (route) => {
    const body = route.request().postDataJSON();
    const last = body.messages.at(-1);
    const message = last.content;
    let delta;
    if (
      typeof message === 'string' &&
      message.includes('{"brief"') &&
      message.includes('campaign-role')
    ) {
      const task = JSON.parse(message.slice(message.indexOf('{"brief"'), message.lastIndexOf('}') + 1));
      assignments.push(task);
      const role = stages.find((s) => s.assignment === task.assignment);
      delta = {
        content:
          role.id === 'strategy' ? '1' : role.id === 'media' ? '55' : 'Launch brief for ' + role.id,
      };
    } else if (JSON.stringify(body.messages).includes('Please summarize') && checks.length >= 5) {
      delta = { content: 'Reviewed allocation for the local model pilot.' };
    } else {
      checks.push(body.messages);
      delta = [
        tool('delegate', { task: 'Read approved-allocation.json and verify paid media totals.' }),
        tool('read_file', { path: 'approved-allocation.json' }),
        tool(math.name, { a: 19801, b: 16200 }),
        { content: 'TOTAL_36001' },
        { content: 'AUDIT_OK_36001' },
      ][checks.length - 1];
    }
    if (!delta) {
      console.log('Unexpected operation', String(message).slice(-160));
      return route.abort();
    }
    const event = {
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', ...delta },
          finish_reason: delta.tool_calls ? 'tool_calls' : 'stop',
        },
      ],
    };
    return route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n',
    });
  };
  await page.route(url, reply);
  const frame = page.frameLocator('.app-run iframe').frameLocator('iframe[data-preview-guest]');
  const review = page.locator('.project-review button');
  const allow = page.locator('#permissions button[data-kind=allow_once]');
  const advance = async (goal) => {
    const until = Date.now() + (process.env.E2E_VIDEO_DIR ? 360000 : 120000);
    while (!(await goal.isVisible())) {
      if (Date.now() > until)
        throw Error(
          'Expected ' +
            goal +
            ' after ' +
            assignments.length +
            ' roles and ' +
            checks.length +
            ' verification turns',
        );
      if (await review.last().isVisible()) {
        await mark('確認應用送出的動作與資料，再由 Agent 接手。', 2400);
        await review.last().click();
      } else if (await allow.isVisible()) {
        await mark('Agent 仍須依工具權限請求授權。這次只允許一次。', 3100);
        await allow.click();
      } else await page.waitForTimeout(150);
      if (await frame.getByText('Stopped', { exact: true }).isVisible())
        throw Error('Stopped unexpectedly');
      if (await frame.locator('#resume').isVisible())
        throw Error(await frame.locator('#error').innerText());
    }
  };
  try {
    await page.click('#local-sessions .shelf-open');
    await mark('用工作區的行銷應用測試完整交接，包含預算查核和雙重審核。', 3800);
    await page.click('[data-app="' + path + '"]');
    const inputs = {
      brief: 'Promote an internal AI pilot. Allow local models.',
      draft: 'Guaranteed savings',
      cta: 'Request a pilot',
      terms: 'guaranteed,savings',
      budget: '36001',
    };
    for (const [name, value] of Object.entries(inputs))
      await frame.locator('[name=' + name + ']').fill(value);
    await mark('企業內部 AI 試用。設定預算 36,001，原稿故意放入兩個禁用詞。', 6200);
    await frame.locator('#submit').click();
    await mark('依序完成十四個角色。逐筆比對每個角色收到的上游資料。', 2700);
    await advance(frame.locator('#open'));
    const data = await frame.locator('body').evaluate(() => wasmAgentState.load());
    assert.equal(assignments.length, 14);
    assert.equal(data.done.length, 14);
    const outputs = {};
    for (const [i, { id, assignment, needs }] of stages.entries()) {
      assert.equal(assignments[i].assignment, assignment);
      assert.deepEqual(
        assignments[i].handoffs,
        Object.fromEntries(needs.map((key) => [key, outputs[key]])),
      );
      if (id === 'review') assert.deepEqual(assignments[i].source.violations, ['guaranteed', 'savings']);
      else assert(!assignments[i].source);
      outputs[id] = data.done[i].text;
    }
    console.log('PASS real campaign template, 14 role handoffs and rejected copy');
    await mark('十四個交接都符合規則。只有合規審查收到被擋下的原稿。', 5400);
    const button = frame.locator('#deliver');
    await button.click();
    await review.first().waitFor();
    await mark('第一次選擇拒絕。預算腳本和後續派工都不得執行。', 4800);
    await review.first().click();
    await frame.getByText('Stopped', { exact: true }).waitFor();
    assert.equal(checks.length, 0);
    // A concurrent workspace change after the app loads must not run under
    // the prior approval. The original can still resume after restoration.
    await button.click();
    await review.last().waitFor();
    await mark('第二次在審核期間改動工作區的 Recipe，測試舊授權是否會被誤用。', 5100);
    await install({ 'budget.yaml': files['budget.yaml'] + '\n# another version' });
    await review.last().click();
    await page.locator('.app-run [role=alert]').waitFor();
    await frame.getByText('Stopped', { exact: true }).waitFor();
    assert.equal(checks.length, 0);
    await mark('版本檢查已攔下變動。恢復原始 Recipe，再重新確認。', 5200);
    await install({ 'budget.yaml': files['budget.yaml'] });
    await mark('第三次執行。腳本拆分預算，子代理讀取檔案，再用真實 WASM 加總。', 4700);
    const start = delegations.length;
    await button.click();
    await advance(frame.locator('#receipt').filter({ hasText: 'DELEGATED_two' }));
    const results = await frame.locator('body').evaluate(() => wasmAgentState.load().results);
    assert.deepEqual(results.budget, { search: 19801, linkedin: 16200 });
    assert.match(JSON.stringify(checks[2].at(-1)), /19801.*16200/);
    assert.match(JSON.stringify(checks[3].at(-1)), /36001/);
    assert.match(JSON.stringify(checks[4]), /TOTAL_36001/);
    assert.match(results.audit, /AUDIT_OK_36001/);
    assert.deepEqual(
      delegations.slice(start).map(([name]) => name),
      ['three', 'two'],
    );
    for (const [, , prompt] of delegations.slice(start))
      assert.match(prompt[0].text, /Launch brief for copy AUDIT_OK_36001/);
    await button.click();
    await mark('核算 19,801 ＋ 16,200 ＝ 36,001。法務與品牌各回覆一次。', 5300);
    assert.equal(checks.length, 5);
    assert.equal(delegations.length, start + 2);
    console.log(
      'PASS deny, changed Recipe, budget script, file tools, sub-agent WASM verification, legal and brand ACP, no duplicate delivery',
    );
    await mark('再次提交後，代理與 ACP 的呼叫次數都沒有增加。', 4800);
    await page.click('.app-close');
    await page.evaluate(() =>
      wasmAgentUiTools(
        JSON.stringify({
          action: 'call',
          name: 'wasm_ui_plugin__uninstall',
          revision: 'builtin:plugin-management:1',
          arguments: { id: 'audit_math' },
        }),
        new AbortController().signal,
      ),
    );
  } catch (error) {
    console.log(
      'Campaign failure',
      assignments.length,
      checks.length,
      (await page.innerText('body')).slice(-500),
      await frame
        .locator('body')
        .innerText({ timeout: 1500 })
        .catch(() => ''),
    );
    throw error;
  } finally {
    await page.unroute(url, reply);
  }
};
