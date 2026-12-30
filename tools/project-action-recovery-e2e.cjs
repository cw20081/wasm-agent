/* No provider, vault or remote service: exercise the real AppWindow, sandbox
 * iframe, approval and MessagePort. Inject faults only at the send/save I/O. */
const assert = require('node:assert/strict');
const path = require('node:path');
const { build } = require('../app/node_modules/esbuild');
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');

(async () => {
  const jsx = `
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {AppWindow} from './src-web/app-preview.jsx';
    import {ProjectContext} from './src-web/project-runtime.jsx';
    const progress = {};
    window.calls = 0;
    const run = {id:'fixture',definition:{},progress,save:async patch=>{
      if (patch.pending && window.conflict) throw Error('ui.project.runConflict');
      if (patch.pending === null && window.failClear) throw Error('storage');
      Object.assign(progress,patch);
    }};
    const runtime = {remote:true,skill:()=>'/skill fixture',send:async()=>{
      window.calls++;
      if(window.failSend) throw Error('transport after dispatch');
      return 'done';
    }};
    const project={source:'<!doctype html><html><body>demo</body></html>',
      actions:new Map([['task',{kind:'skill',value:'fixture'}]])};
    createRoot(document.querySelector('main')).render(
      <ProjectContext.Provider value={runtime}><AppWindow app={{run,project}}
        title="fixture" tr={k=>k} /></ProjectContext.Provider>);
  `;
  const { outputFiles } = await build({stdin:{contents:jsx,resolveDir:path.join(__dirname,'../app'),
    loader:'jsx'},bundle:true,write:false,format:'iife',define:{'process.env.NODE_ENV':'"production"'}});
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE});
  try {
    const page = await browser.newPage();
    await page.setContent('<main></main>');
    await page.addScriptTag({content:outputFiles[0].text});
    const iframe = page.frameLocator('iframe');
    await iframe.locator('body').waitFor();
    // Start the real iframe API without blocking receipt of the approval.
    async function begin() {
      await iframe.locator('body').evaluate(() => {
        window.outcome = window.wasmAgentApp.run('task','fixture')
          .then(value=>({value}),e=>({error:e.message}));
      });
    }
    const outcome = () => iframe.locator('body').evaluate(() => window.outcome);
    const approve = () => page.locator('.project-review button').last().click();
    const warn = page.locator('.run-warning');
    await begin();
    await page.locator('.project-review button').first().click();
    assert.ok((await outcome()).error);
    assert.equal(await page.evaluate(()=>window.calls),0);
    assert.equal(await warn.count(),0);
    await page.evaluate(()=>{window.conflict=true});
    await begin(); await approve(); assert.ok((await outcome()).error);
    assert.equal(await page.locator('[data-progress=conflict]').innerText(),'ui.project.runConflict');
    assert.equal(await page.evaluate(()=>window.calls),0);
    await page.evaluate(()=>{window.conflict=false});
    for (const failure of ['failSend','failClear']) {
      await page.evaluate(k=>{window[k]=true},failure);
      await begin(); await approve(); assert.ok((await outcome()).error);
      await warn.waitFor();
      const sent = await page.evaluate(()=>window.calls);
      await begin(); assert.equal((await outcome()).error,'Unavailable');
      assert.equal(await page.evaluate(()=>window.calls),sent);
      await page.evaluate(k=>{window[k]=false},failure);
      await warn.locator('button').click();
      await warn.waitFor({state:'hidden'});
    }
    await begin(); await approve(); assert.equal((await outcome()).value,'done');
    assert.equal(await page.evaluate(()=>window.calls),3);
    console.log('PASS: denial remains retryable; send and checkpoint failures latch until acknowledgement.');
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
