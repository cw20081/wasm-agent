// Compare the actual DOM driver from a git revision with the working tree.
const {chromium} = require('../app/node_modules/playwright');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const file = 'extension/browser-page.js';
async function run(browser, source) {
  const page = await browser.newPage();
  try {
    await page.route('https://fixture.invalid/', route => route.fulfill({contentType:'text/html',body:'<!doctype html><body></body>'}));
    await page.goto('https://fixture.invalid/');
    await page.addScriptTag({content:source});
    const checks = await page.evaluate(() => {
      const driver = createWasmAgentBrowserPage();
      const take = () => driver(7,'snapshot');
      function prepare(name, type='click', value) {
        const {binding,nodes} = take();
        const node = nodes.find(n => n.interactive && n.name === name)?.id;
        return () => {
          if (!node) return 'NOT_FOUND';
          try {
            return driver(7,'action',{request:{version:1,request_id:'a',binding,action:{type,node,value}}}).success;
          } catch (error) { return error.message; }
        };
      }
      const results = {};
      document.body.innerHTML = '<button>Search</button><input type=password value=SECRET><input type=file>';
      const click = prepare('Search');
      results.basic = click() === true;
      results.replay = click() === 'STALE_SNAPSHOT';
      results.sensitive = take().nodes.length === 1;
      const stale = prepare('Search');
      document.querySelector('button').textContent = 'Pay';
      results.changed = stale() === 'NODE_CHANGED';
      results.transaction = prepare('Pay')() === 'BROWSER_CONFIRMATION_REQUIRED';
      document.body.innerHTML = '<span>x</span> '.repeat(90)+'<button>Search</button>';
      const dense = take();
      results.limit = dense.truncated && dense.nodes.length === 65 && new Set(dense.nodes.map(n=>n.id)).size === 65;
      results.dense = prepare('Search')() === true;
      document.body.innerHTML = '<section></section><aside></aside>';
      const host = document.querySelector('section');
      const outer = host.attachShadow({mode:'open'});
      outer.innerHTML = '<div></div>';
      const root = outer.firstChild.attachShadow({mode:'open'});
      root.innerHTML = '<button>Find</button><input placeholder="City"><select aria-label="Mode"><option>a</option><option>b</option></select><button>Pay</button><span id="ref">Filter</span><button style="width:30px;height:20px" aria-labelledby="ref"></button><input type=password value=SECRET>';
      document.querySelector('aside').attachShadow({mode:'closed'}).innerHTML='<button>Closed</button>';
      let clicks = 0;
      root.querySelector('button').onclick = () => clicks++;
      results.shadowClick = prepare('Find')() === true && clicks === 1;
      results.shadowFill = prepare('City','fill','Taipei')() === true && root.querySelector('input').value === 'Taipei';
      results.shadowSelect = prepare('Mode','select','b')() === true && root.querySelector('select').value === 'b';
      results.label = prepare('Filter')() === true;
      results.shadowTransaction = prepare('Pay')() === 'BROWSER_CONFIRMATION_REQUIRED';
      results.private = !take().nodes.some(n=>n.role==='input:password' || n.name==='Closed');
      const obscure = prepare('Find');
      document.body.insertAdjacentHTML('beforeend','<div style="position:fixed;inset:0;background:white"></div>');
      results.overlay = obscure() === 'NODE_OBSCURED' && clicks === 1;
      document.body.lastChild.remove();
      host.inert = true;
      results.inert = !take().nodes.some(n=>n.name==='Find');
      document.body.innerHTML='<button>Search</button>';
      const beforeChallenge=prepare('Search');
      document.body.insertAdjacentHTML('beforeend','<div id="challenge-stage">Check</div>');
      results.challenge=String(beforeChallenge()).startsWith('BROWSER_MANUAL_VERIFICATION_REQUIRED');
      try { take(); results.challengeRead=false; }
      catch (error) { results.challengeRead=error.message.startsWith('BROWSER_MANUAL_VERIFICATION_REQUIRED'); }
      document.body.lastChild.remove();
      results.challengeStale=results.challenge && beforeChallenge()==='STALE_SNAPSHOT';
      window.pending = prepare('Search');
      return results;
    });
    await page.keyboard.press('Escape');
    checks.intervention = await page.evaluate(()=>pending()==='STALE_SNAPSHOT');
    return checks;
  } finally { await page.close(); }
}
(async()=>{
  const browser = await chromium.launch({headless:true});
  try {
    const A = await run(browser,execFileSync('git',['show',(process.env.BASE_REF || 'HEAD')+':'+file],{encoding:'utf8'}));
    const B = await run(browser,fs.readFileSync(file,'utf8'));
    const names = Object.keys(A);
    console.table(names.map(test=>({test,A:A[test],B:B[test]})));
    console.log(JSON.stringify({total:names.length,A:names.filter(n=>A[n]).length,B:names.filter(n=>B[n]).length,regressions:names.filter(n=>A[n]&&!B[n])}));
    assert.deepEqual(names.filter(n=>!B[n]),[]);
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
