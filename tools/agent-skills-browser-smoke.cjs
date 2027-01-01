const assert = require('node:assert/strict');

function events(kind,text) {
  const frames = {
    anthropic:[{type:'content_block_start',index:0,content_block:{type:'text',text:''}},
      {type:'content_block_delta',index:0,delta:{type:'text_delta',text}},
      {type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:'end_turn'}},{type:'message_stop'}],
    google:[{candidates:[{content:{role:'model',parts:[{text}]},finishReason:'STOP'}]}],
    responses:[
      {type:'response.output_text.delta',item_id:'msg',output_index:0,content_index:0,delta:text,sequence_number:0},
      {type:'response.completed',sequence_number:1,response:{id:'resp',object:'response',created_at:0,
        model:'fixture-model',status:'completed',output:[{type:'message',id:'msg',role:'assistant',
          status:'completed',content:[{type:'output_text',text,annotations:[]}]}]}},
    ],
  }[kind] || [{choices:[{index:0,delta:{content:text},finish_reason:'stop'}]},'[DONE]'];
  return frames.map(frame=>'data: '+(typeof frame==='string'?frame:JSON.stringify(frame))+'\n\n').join('');
}
const providers = [
  ['openai', '/chat/completions'],['openrouter', '/chat/completions'],
  ['anthropic','/v1/messages'],['google','/models/fixture-model:streamGenerateContent?alt=sse'],
  ['responses','/responses'],
];

module.exports = async ({browser, origin, ready, fixture}) => {
  for (const [kind, suffix] of providers) {
    if(process.env.AGENT_SKILLS_E2E === "responses" && kind !== "responses")continue;
    const page = await browser.newPage({locale:'zh-TW'});
    page.on('dialog', dialog => dialog.accept());
    const base = 'https://fixture-inference.example/' + kind;
    const payloads = [];
    let output = 'ORCHID [1]';
    try {
      await page.route(base + suffix, async route => {
        assert.equal(route.request().method(), 'POST');
        const body = route.request().postDataJSON();
        payloads.push(body);
        const reply = typeof output === 'function' ? output(body) : output;
        await route.fulfill({contentType:'text/event-stream',body:events(kind,reply), headers:{'access-control-allow-origin':'*'}});
      });
      await page.goto(origin);
      await ready(page);
      await page.click('#create-vault');
      await page.selectOption('#provider-kind',kind);
      await page.fill('#provider-url',base);
      await page.fill('#provider-model','fixture-model');
      await page.fill('#provider-secret','fake-provider-key');
      await page.check('#vault-key-only');
      await page.click('#provider-form button[type=submit]');
      await page.click('#close-recovery');
      await page.click('#empty-state .open-documents');
      assert.match(await page.locator('.doc-target').innerText(), /fixture-inference\.example/);
      await page.setInputFiles('#doc-files',{
        name:'private-filename.txt',mimeType:'text/plain',
        buffer:Buffer.from('Orchid coolant follows the blue reference card.'),
      });
      await page.fill('#doc-question','Orchid coolant');
      await page.click('#doc-search');
      await page.check('#excerpt-0 input');
      assert.equal(payloads.length,0);
      await page.click('#doc-send');
      await page.locator('.doc-answer').waitFor();
      assert.match(await page.locator('.doc-answer').innerText(), /ORCHID/);
      assert.equal(payloads.length,1);
      assert.match(JSON.stringify(payloads[0]),/Orchid coolant follows the blue reference card/);
      assert.doesNotMatch(JSON.stringify(payloads[0]),/private-filename/);
      assert.match(JSON.stringify(payloads[0]), /Loaded Skill: document-qa/);
      await page.keyboard.press('Escape');
      await page.getByRole('button',{name:/^(Files|檔案)$/}).click();
      await page.click('.composer-framework-popover .shelf-open');
      await page.click('[data-app="numeric-report"]');
      const reportFrame = page.frameLocator('.app-window iframe').frameLocator('iframe[data-preview-guest]');
      output = JSON.stringify({title:'Fixture report',label:'Orchid coolant',value:'13',unit:'kg',order:'desc'});
      await reportFrame.locator('.report-form input[name=task]').fill('Compare loads');
      await reportFrame.locator('.report-form input[name=sample]').fill('Orchid coolant 13 kg');
      await reportFrame.locator('.report-form button[type=submit]').click();
      await page.locator('.app-save').waitFor();
      assert.equal(payloads.length,2);
      assert.doesNotMatch(JSON.stringify(payloads[1]),/blue reference card/);
      assert.match(JSON.stringify(payloads[1]), /Loaded Skill: numeric-report/);
      if (kind === 'google') {
        await page.click('.app-close');
        await page.getByRole('button',{name:/^(Files|檔案)$/}).click();
        await page.click('.composer-framework-popover .shelf-open');
        await page.click('[data-app="campaign"]');
        const teamFrame = page.frameLocator('.app-window iframe').frameLocator('iframe[data-preview-guest]');
        const {stages} = await import('../app/projects/campaign/logic.mjs');
        const brief = 'Invite IT managers to try document Q&A.';
        for (const [key,value] of Object.entries({brief,cta:'Request a pilot',budget:'321'}))
          await teamFrame.locator('.team-form [name=' + key + ']').fill(value);
        let role = 0;
        output = body => {
          const text=body.contents.at(-1).parts[0].text;
          const input=JSON.parse(text.slice(text.indexOf('{"brief"'),text.lastIndexOf('}')+1));
          const stage = stages[role++];
          assert.equal(input.brief,brief);
          assert.equal(input.assignment,stage.assignment);
          assert.match(text, /Loaded Skill: campaign-role/);
          assert.doesNotMatch(JSON.stringify(body),/blue reference card|Orchid coolant/);
          if(stage.id === 'media') return '50';
          if(stage.id === 'strategy') return '1';
          return 'Delivery for ' + stage.id;
        };
        await teamFrame.locator('.team-form button[type=submit]').click();
        await teamFrame.locator('.team-open').waitFor({timeout:150000});
        await teamFrame.locator('.team-open').click();
        await page.locator('.app-save').waitFor();
        assert.equal(role,stages.length);
        console.log('PASS Gemini campaign completed every role through the same destination');
      }
      console.log('PASS',kind,'document and numeric report via Agent with isolated app history and skills');
    } finally {
      await page.close();
    }
  }
  for (const carrier of ['extension','userscript']) {
    const page = await browser.newPage({locale:'zh-TW'});
    const fix = fixture(['fixture-model', '--isolated-proxy=' + carrier]);
    const sends = [];
    page.on('dialog', dialog => dialog.accept());
    try {
      await page.addInitScript(vault => localStorage.setItem('wasm-agent/vault/v1', vault), fix.vault);
      await page.goto(origin);
      await ready(page);
      await page.fill('#key', fix.recovery);
      await page.click('#recovery');
      await page.waitForSelector('#prompt');
      await page.exposeFunction('agentBridgeFixture', (id, operation, raw) => {
        sends.push({id,operation,payload:JSON.parse(raw)});
        return events('openai','ORCHID [1]');
      });
      await page.evaluate(() => { window.wasmAgentPlan = async (...args) => {
        const data=await window.agentBridgeFixture(...args);
        return {reader:new Response(data).body.getReader(),cancel:()=>{}};
      }; });
      await page.click('#empty-state .open-documents');
      await page.setInputFiles('#doc-files',{
        name:'proxy-note.txt',mimeType:'text/plain',
        buffer:Buffer.from('Orchid coolant follows the blue reference card.'),
      });
      await page.fill('#doc-question','Orchid coolant');
      await page.click('#doc-search');
      await page.check('#excerpt-0 input');
      await page.click('#doc-send');
      await page.locator('.doc-answer').waitFor();
      assert.match(await page.locator('.doc-answer').innerText(), /ORCHID/);
      assert.equal(sends.length,1,JSON.stringify(sends.map(({id,operation,payload})=>[id,operation,payload.url])));
      const [{id,operation,payload}] = sends;
      assert.equal(id,carrier === 'userscript' ? 'userscript' : 'auto');
      assert.equal(operation,'http');
      assert.equal(payload.url,new URL(origin).origin + '/v1/chat/completions');
      assert.equal(payload.stream,true);
      assert(JSON.parse(payload.body).tools?.length);
      console.log('PASS',carrier,'uses the configured broker bridge for Agent inference');
    } finally {
      await page.close();
    }
  }
  const page = await browser.newPage({locale:'zh-TW'});
  const plan = fixture(['fixture-model', '--isolated-plan']);
  page.on('dialog', dialog => dialog.accept());
  const sent = [];
  try {
    await page.addInitScript(vault => localStorage.setItem('wasm-agent/vault/v1', vault), plan.vault);
    await page.route('https://api.openai.com/v1/responses', async route => {
      sent.push(route.request().postDataJSON());
      await route.fulfill({contentType:'text/event-stream',headers:{'access-control-allow-origin':'*'},
        body:events('responses','ORCHID [1]')});
    });
    await page.goto(origin);
    await ready(page);
    await page.evaluate(async credential => {
      let dir = await navigator.storage.getDirectory();
      for (const part of ['wasm-agent','providers','chatgpt-plan'])
        dir = await dir.getDirectoryHandle(part,{create:true});
      const file = await dir.getFileHandle('credential.enc',{create:true});
      const writer = await file.createWritable();
      await writer.write(credential);
      await writer.close();
    },plan.planCredential);
    await page.fill('#key',plan.recovery);
    await page.click('#recovery');
    await page.click('#empty-state .open-documents');
    await page.setInputFiles('#doc-files',{
      name:'plan-note.txt',mimeType:'text/plain',
      buffer:Buffer.from('Orchid coolant follows the blue reference card.'),
    });
    await page.fill('#doc-question','Orchid coolant');
    await page.click('#doc-search');
    await page.check('#excerpt-0 input');
    await page.click('#doc-send');
    await page.locator('.doc-answer').waitFor();
    assert.match(await page.locator('.doc-answer').innerText(), /ORCHID/);
    assert.equal(sent.length,1);
    assert.equal(sent[0].store,false);
    assert.equal(sent[0].stream,true);
    assert(sent[0].tools?.length);
    console.log('PASS ChatGPT subscription collects Agent Responses stream using a synthetic saved credential');
  } finally {
    await page.close();
  }
};
