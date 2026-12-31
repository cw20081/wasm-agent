const assert = require('node:assert/strict');

module.exports = async ({ browser, origin, ready, fixture }) => {
  const page = await browser.newPage();
  const fix = fixture(['p5-main', '--routes', '--locale=en']);
  const calls = [];
  const errors = [];
  const payloads = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(vault => {
    if (!localStorage.getItem('wasm-agent/vault/v1'))
      localStorage.setItem('wasm-agent/vault/v1', vault);
  }, fix.vault);
  await page.goto(origin);
  await ready(page);
  await page.fill('#key', fix.recovery);
  await page.click('#recovery');
  await page.waitForSelector('#prompt');
  const modelDecisions = [];
  await page.route('**/decision/systemone', async route => {
    const request=route.request(), body=request.postDataJSON();
    assert.equal(body.model,'decision-model');
    assert.equal(request.headers().authorization,'Bearer decision-fake-key');
    const answers={};
    for(const [name,question] of Object.entries(body.questions)){
      const options=Object.keys(question.criteria);
      const choose=name==='task_demand'?(String(body.state).includes('Analyze')?'reasoning_complex':'general_basic'):name==='priority'?'cost':name==='requirements'?'none':'system2';
      const choice=options.includes(choose)?choose:options[0];
      answers[name]={choice,probabilities:Object.fromEntries(options.map(option=>[option,option===choice?1:0]))};
      if(name==='task_demand') modelDecisions.push(choice);
    }
    return route.fulfill({json:{answers}});
  });
  await page.route('**/v1/chat/completions', async route => {
    const request = route.request();
    const body = request.postDataJSON();
    const path = new URL(request.url()).pathname;
    payloads.push(body);
    calls.push({ path, model: body.model, authorization: request.headers().authorization });
    if (body.model === 'unavailable-model') {
      return route.fulfill({ status: 404, json: { error: { message: 'Unknown model' } } });
    }
    const user = body.messages.filter(message => message.role === 'user').at(-1);
    const prompt = typeof user?.content === 'string' ? user.content : '';
    const save = prompt.includes('save Orchid coolant record');
    const correct = prompt.includes('correct Orchid coolant record');
    const note = {
      id: 'orchid-coolant', title: 'Orchid coolant specification',
      content: 'Orchid coolant mixing ratio is 73 units.',
      kind: 'fact', sources: ['supplier fixture'], verified: true,
      status: 'active', stale_after: '2001-01-01',
    };
    const delta = (save || correct) && body.messages.at(-1)?.role !== 'tool'
      ? {role:'assistant',tool_calls:[{index:0,id:'save-orchid',type:'function',
          function:{name:'knowledge_write',arguments:JSON.stringify(correct
            ? {action:'correct',id:note.id,content:'Orchid coolant mixing ratio is 82 units.'}
            : {action:'put',note})}}]}
      : {content: 'Completed with ' + body.model};
    const event = { choices: [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] };
    return route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n',
    });
  });
  await page.click('#settings-toggle');
  await page.getByRole('tab', { name: 'Models' }).click();
  const settings=page.locator('.system-one-model-inventory');
  // Mantine mounts multiple route panels, and required fields append "*".
  // Keep the selected panel's stable aria-controls ID as its profile/model changes.
  const candidate=settings.getByRole('button',{name:/cheap-primary/});
  await candidate.click();
  const panelId=await candidate.getAttribute('aria-controls');
  assert(panelId);
  const panel=settings.locator('[id='+JSON.stringify(panelId)+']');
  const lowProfile=panel.getByLabel(/^Provider profile(?:\s*\*)?$/);
  const lowModel=panel.getByLabel(/Model ID/);
  await lowProfile.selectOption('strong');
  assert.equal(await lowModel.inputValue(),'strong-model','Selecting a profile explicitly fills its saved model ID');
  await lowProfile.selectOption('cheap');
  await lowModel.fill('unavailable-model');
  await panel.getByRole('checkbox',{name:'Tool calling',exact:true}).check();
  await panel.getByLabel('Context token limit (optional)').fill('128000');
  await panel.getByLabel('General / writing',{exact:true}).selectOption('2');
  await panel.getByLabel('Coding',{exact:true}).selectOption('2');
  await panel.getByLabel('Reasoning / analysis',{exact:true}).selectOption('1');
  await panel.getByLabel('Relative cost',{exact:true}).selectOption('1');
  await panel.getByLabel('Relative latency',{exact:true}).selectOption('1');
  await settings.getByRole('button',{name:'Save',exact:true}).click();
  await settings.getByText('Task model settings saved.').waitFor();
  await page.keyboard.press('Escape');
  async function send(prompt) {
    await page.fill('#prompt', prompt);
    await page.click('#send');
    await page.waitForFunction(() => !document.querySelector('#send').disabled);
    return page.locator('#history article[data-user=false]').last();
  }
  const high = await send('Analyze the service incident');
  assert.match(await high.innerText(), /Completed with strong-model/);
  const low = await send('Hello');
  assert.match(await low.innerText(), /Completed with cheap-model/);
  assert.deepEqual(calls, [
    {path:'/strong/v1/chat/completions',model:'strong-model',authorization:'Bearer strong-fake-key'},
    {path:'/cheap/v1/chat/completions',model:'unavailable-model',authorization:'Bearer cheap-fake-key'},
    {path:'/cheap/v1/chat/completions',model:'cheap-model',authorization:'Bearer cheap-fake-key'},
  ]);
  assert.deepEqual(modelDecisions.slice(0,2),['reasoning_complex','general_basic']);
  console.log('PASS System 1 route selection, exact models, provider credentials and same-provider model fallback');

  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const vault = await root.getDirectoryHandle('wasm-agent', {create:true});
    const workspace = await vault.getDirectoryHandle('workspace', {create:true});
    const goose = await workspace.getDirectoryHandle('.goose', {create:true});
    const recipes = await goose.getDirectoryHandle('recipes', {create:true});
    const write = async (name, provider) => {
      const handle = await recipes.getFileHandle(name, {create:true});
      const file = await handle.createWritable();
      await file.write('title: Route test\ndescription: Select a saved model\nprompt: Hello\nsettings:\n  goose_provider: ' +
        provider + '\n  goose_model: recipe-model\n  temperature: 0.25\n');
      await file.close();
    };
    await write('route.yaml', 'Strong');
    await write('unknown.yaml', 'Missing Provider');
  });
  const beforeRecipe = calls.length;
  await send('/recipe .goose/recipes/route.yaml');
  assert.deepEqual(calls.slice(beforeRecipe), [
    {path:'/strong/v1/chat/completions',model:'recipe-model',authorization:'Bearer strong-fake-key'},
  ]);
  assert.equal(payloads.at(-1).temperature, 0.25);
  await send('/recipe .goose/recipes/unknown.yaml');
  await page.getByText(/Missing Provider/).last().waitFor();
  assert.equal(calls.length,beforeRecipe+1);
  console.log('PASS recipe route overrides the task route and unknown profile makes zero model requests');

  const beforeWrite = calls.length;
  await page.fill('#prompt', 'Analyze and save Orchid coolant record as a sourced note');
  await page.click('#send');
  const approval = page.locator('#permissions');
  await approval.getByRole('button', {name:'Allow once'}).click();
  await page.waitForFunction(() => !document.querySelector('#send').disabled);
  assert(payloads.slice(beforeWrite).some(body => body.messages.some(message => message.role === 'tool')));
  await page.click('#settings-toggle');
  await page.getByRole('tab', {name:'Agent',exact:true}).click();
  const memory = page.locator('details.settings-block').filter({
    has: page.locator('summary').filter({hasText:/^Memory$/}),
  });
  await memory.locator(':scope > summary').click();
  await memory.getByText('Orchid coolant specification', {exact:true}).waitFor();
  assert.equal(await memory.getByText(/User-verified/).count(), 0);
  await memory.getByText('Review full knowledge note', {exact:true}).click();
  page.once('dialog', dialog => dialog.accept());
  await memory.getByRole('button',{name:'Mark user-verified',exact:true}).click();
  await memory.getByRole('button',{name:'Remove verification',exact:true}).waitFor();
  await page.keyboard.press('Escape');

  await page.click('#new-session');await page.click('.session-ordinary');
  await send('Analyze the Orchid coolant specification');
  const relevant = JSON.stringify(payloads.at(-1));
  assert.match(relevant, /Orchid coolant mixing ratio is 73 units/);
  assert.match(relevant, /\|verified\|STALE: re-verify before use/);
  await page.fill('#prompt', 'Analyze and correct Orchid coolant record to 82 units');
  await page.click('#send');
  await approval.getByRole('button', {name:'Allow once'}).click();
  await page.waitForFunction(() => !document.querySelector('#send').disabled);
  await page.click('#new-session');await page.click('.session-ordinary');
  await send('Analyze the Orchid coolant specification');
  const corrected = JSON.stringify(payloads.at(-1));
  assert.match(corrected, /Orchid coolant mixing ratio is 82 units/);
  assert.match(corrected, /unverified/);
  assert.doesNotMatch(corrected, /sources: supplier fixture/);
  await page.click('#new-session');await page.click('.session-ordinary');
  await send('Analyze an unrelated bicycle repair');
  assert.doesNotMatch(JSON.stringify(payloads.at(-1)), /Orchid coolant mixing ratio/);
  assert.deepEqual(errors, []);
  console.log('PASS approved knowledge write, user-only attestation, staleness, correction invalidation and unrelated-turn isolation');
};
