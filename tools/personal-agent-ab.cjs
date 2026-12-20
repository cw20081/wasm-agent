// Compare actual Chromium requests and queue receipts. The saved A rows are
// synthetic observations from the pre-change build, never real user data.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const path = require('node:path');
const baseline = require('./tests/personal-agent-baseline.json');

function probe(file, flag, env) {
  const log = execFileSync(process.execPath, [path.join(__dirname, file), flag], {
    cwd: path.dirname(__dirname), encoding:'utf8', stdio:['ignore','pipe','inherit'],
    env:{...process.env, PLAYWRIGHT_PACKAGE:process.env.PLAYWRIGHT_PACKAGE ||
      path.resolve(__dirname,'../app/node_modules/playwright'), ...env}
  });
  const lines = log.split('\n').filter(line=>line.startsWith('AB '));
  assert.equal(lines.length,1);
  return JSON.parse(lines[0].slice(3));
}

function run(dist, source) {
  assert(dist,'Set DIST to the compiled application directory');
  return {
    preferences:probe('goose-capabilities-smoke.cjs','--compare-preferences',{DIST:dist}),
    reminders:probe('follow-up-browser-e2e.cjs','--compare-reminders',{QUEUE_SOURCE:source})
  };
}

function compare(a,b) {
  const failures=[];
  for(const group of ['preferences','reminders']){
    const inputs=({actual,notifications,...rest})=>rest;
    assert.deepEqual(a[group].map(inputs),baseline[group].map(inputs));
    assert.deepEqual(b[group].map(inputs),a[group].map(inputs));
    const pass=row=>row.actual===row.expected &&
      (group!=='reminders'||row.notifications===Number(row.expected==='sent'));
    const regressions=b[group].filter((row,i)=>!pass(row)&&pass(a[group][i]));
    console.log(group,{cases:b[group].length,A:a[group].filter(pass).length,
      B:b[group].filter(pass).length,regressions:regressions.length});
    failures.push(...b[group].filter(row=>!pass(row)));
  }
  assert.deepEqual(failures,[],'B must pass every case: '+JSON.stringify(failures));
}

if (require.main===module) {
  const {BASE_DIST,BASE_QUEUE,DIST}=process.env;
  assert.equal(!!BASE_DIST,!!BASE_QUEUE,'Set both BASE_DIST and BASE_QUEUE for a live A run');
  compare(BASE_DIST ? run(BASE_DIST,BASE_QUEUE) : baseline,run(DIST,'app/pwa/job-queue.js'));
}
module.exports={compare};
