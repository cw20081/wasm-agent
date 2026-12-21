// Delay the original policy read until after a user write has completed.
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const esbuild = require('../../app/node_modules/esbuild');

const harness = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {MantineProvider} from '@mantine/core';
import {BackgroundJobs} from './src-web/background-jobs.jsx';
let enabled = false;
window.reads = 0;
async function request(_, params) {
  if (params.action === 'list') return [{id:'test',state:'cancelled',created:0}];
  if ('enabled' in params) { enabled = params.enabled; return; }
  const snapshot = {enabled};
  if (++window.reads === 2) await new Promise(resolve => { window.finishOldRead = resolve; });
  return snapshot;
}
createRoot(document.querySelector('main')).render(
  <MantineProvider><BackgroundJobs request={request} tr={key=>key}/></MantineProvider>
);
`;

async function run() {
  const {outputFiles} = await esbuild.build({
    stdin:{contents:harness, loader:'jsx', resolveDir:path.resolve(__dirname,'../../app')},
    bundle:true, write:false,
  });
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox']});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(12000);
    await page.setContent('<main></main>');
    await page.addScriptTag({content:outputFiles[0].text});
    const toggle = page.getByLabel('ui.background.enabled',{exact:true});
    await page.waitForFunction(()=>!!window.finishOldRead);
    assert.equal(await page.getByText('ui.background.cancelled').count(), 1);
    await toggle.check();
    await page.waitForFunction(()=>window.reads >= 3);
    await page.evaluate(()=>window.finishOldRead());
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.ok(await toggle.isChecked(), 'late reads must not overwrite the saved policy');
    console.log('PASS background policy remains current after a delayed response');
  } finally {
    await browser.close();
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
