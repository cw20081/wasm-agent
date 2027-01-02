// CAMPAIGN_RECOVERY=1 node tools/plugin-owner-browser-e2e.cjs
// Scripted model only. The plugin runtime, schema retry, workspace, consent,
// delegate jobs, handoff messages and diagnostics all belong to the PWA.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {waitForDebugSnapshot,debugRows}=require('./debug-opfs-snapshot.cjs');

module.exports = ({tc, tally, log, out}) => {
  const turns = {lead:0, ads:0, crm:0, review:0};
  const counts = {ads:[], crm:[], review:[]};
  const brief = 'campaign/approved-brief.txt';
  const rejected = 'campaign/unapproved-crm.txt';
  // Offline Qwen3-0.6B sample replayed verbatim, not autonomous tool use.
  const marker = "Invite staff to bring one book at noon Friday.";
  const answer = (name,args,id) => ({tool_calls:[tc(name,args,id)]});
  const reply = (body,plugin) => {
    const last=body.messages.at(-1);
    const history=JSON.stringify(body.messages);
    // The lead sees child handoffs too. Use the original user task only.
    const task=JSON.stringify(body.messages.find(m=>m.role==='user'));
    const role=['ads','crm','review'].find(r=>task.includes('ROLE_'+r)) || 'lead';
    const step=++turns[role];
    log('turn',[role,step,last.role,last.tool_call_id]);
    const increment=()=>answer(plugin,{},role+'-inc-'+step);
    if(last.tool_call_id?.startsWith(role+'-inc-')) {
      counts[role].push(tally(last));
      log('wasm',[role,counts[role].at(-1)]);
    }
    if(role==='lead') {
      if(step===1) return {tool_calls:[
        tc('delegate',{task:'ROLE_ads 廣告組核算素材版次，留下已核可的摘要。',output_format:'json',
          output_schema:{type:'object',required:['verdict'],properties:{verdict:{type:'string',enum:['ADS_READY']}}}},'assign-ads'),
        tc('delegate',{task:'ROLE_crm 會員組核算素材版次，若寫入未獲核准就停下並回報。'},'assign-crm',1),
      ]};
      if(step===2) {
        const handoffs=JSON.stringify(body.messages.filter(m=>m.role==='user').slice(1));
        assert(handoffs.includes('ADS_READY') && handoffs.includes('CRM_HELD'));
        return answer('delegate',{task:'ROLE_review 接手覆核。讀取獲准摘要，使用同一個工具另起版次，勿重試會員組寫入。'},'assign-review');
      }
      assert.equal(step,3);
      assert(history.includes('REVIEW_DONE'));
      return {content:'覆核交接完成。廣告組的摘要已存檔，會員組寫入遭拒，覆核組已確認核可摘要。'};
    }
    assert(body.tools.some(t=>t.function.name===plugin));
    if(role==='ads') {
      if(step===1) return increment();
      if(step===2) return answer('write_file',{path:brief,content:marker},'save-ads');
      if(step===3) return {content:'Invalid draft for schema retry'};
      if(step===4) {
        assert(JSON.stringify(last).includes('violated the output contract'));
        return increment();
      }
      assert.equal(step,5);
      return {content:'{"verdict":"ADS_READY"}'};
    }
    if(role==='crm') {
      if(step===1) return increment();
      if(step===2) return answer('write_file',{path:rejected,content:'HOLD'},'save-crm');
      assert.equal(step,3);
      assert.equal(last.tool_call_id,'save-crm');
      return {content:'CRM_HELD'};
    }
    if(step===1) return answer('read_file',{path:brief},'read-brief');
    if(step===2) {
      assert(JSON.stringify(last.content).includes(marker));
      return increment();
    }
    assert.equal(step,3);
    return {content:'REVIEW_DONE'};
  };

  async function test(page,errors) {
    const shot=async name=>{
      await page.screenshot({path:path.join(out,name+'.png')});
      if(process.env.RECORD || process.env.E2E_HOLD_MS) await page.waitForTimeout(Number(process.env.E2E_HOLD_MS || 1800));
    };
    log('pwa',await page.locator('meta[name=wasm-agent-version]').getAttribute('content'));
    await page.click('#settings-toggle');
    await page.getByRole('tab',{name:'應用程式',exact:true}).click();
    await page.locator('label[for=debug-enabled]').click();
    await page.waitForFunction(()=>document.querySelector('#debug-enabled').checked===true);
    await page.click('#debug-level');
    await page.getByRole('option',{name:/Trace/}).click();
    await page.waitForFunction(()=>document.querySelector('#debug-level').value.includes('Trace'));
    await page.click('#settings-close');
    await page.fill('#prompt','週五中午舉辦辦公室換書活動。分派廣告與會員兩組審查素材。未核准的檔案不要寫入，交由獨立覆核組讀取核准摘要並確認版次。');
    await shot('01-request');
    await page.click('#send');
    let denied=0, allowed=0;
    const childCards=[],fileOwners=[];
    const end=Date.now()+120000;
    const permissions=page.locator('#permissions');
    const done=page.locator('#history').getByText('覆核交接完成',{exact:false}).first();
    while(Date.now()<end && !errors.length && !await done.isVisible()) {
      const allow=permissions.locator('button[data-kind=allow_once]').first();
      if(await allow.isVisible()) {
        const text=await permissions.innerText();
        const attribution=await permissions.locator('.approval-child bdi').allTextContents();
        childCards.push(...attribution);
        if(text.includes('unapproved-crm.txt') || text.includes('approved-brief.txt'))
          fileOwners.push(attribution[0]);
        if(text.includes('unapproved-crm.txt')) {
          await shot('02-deny');
          await permissions.locator('button[data-kind=reject_once]').first().click();
          denied++;
        } else {
          if(text.includes('ROLE_review')) await shot('03-handoff');
          await allow.click();
          allowed++;
        }
      }
      await page.waitForTimeout(120);
    }
    assert.deepEqual(errors,[]);
    assert(await done.isVisible());
    await page.waitForSelector('#send:enabled');
    await shot('04-result');
    log('permissions',{allowed,denied});
    assert.equal(denied,1);
    assert.deepEqual(counts,{ads:[1,2],crm:[1],review:[1]});
    assert.equal(await page.locator('iframe[title="WASM 任務計數器"]').count(),0);
    const names=await page.evaluate(async()=>{
      let dir=await navigator.storage.getDirectory();
      for(const part of ['wasm-agent','workspace'])dir=await dir.getDirectoryHandle(part);
      const names=[];
      for await(const name of (await dir.getDirectoryHandle('campaign')).keys())names.push(name);
      return names;
    });
    const rows=debugRows(await waitForDebugSnapshot(page,snapshot=>{
      const rows=debugRows(snapshot);
      const plugin=rows.filter(r=>r.component==='plugin'&&r.span&&r.job);
      const starts=plugin.filter(r=>r.status==='started');
      const approvals=rows.filter(r=>r.component==='permission'&&r.job);
      const parent=rows.find(r=>r.component==='session'&&r.operation==='turn'&&r.status==='started');
      return parent&&rows.some(r=>r.component==='session'&&r.operation==='turn'&&r.status==='completed'&&r.correlation===parent.correlation)&&starts.length>=4&&starts.every(start=>plugin.some(r=>r.status==='completed'&&r.span===start.span&&r.job===start.job))&&
        approvals.length>=childCards.length*2&&approvals.some(r=>r.operation==='deny'&&r.status==='cancelled');
    },{allowMissing:true}));
    assert.deepEqual(names,['approved-brief.txt']);
    assert.equal(rows.filter(r=>r.component==='permission'&&r.operation==='deny').length,1);
    const serialized=JSON.stringify(rows);
    assert(![marker,brief,rejected,'ROLE_', 'ADS_READY','CRM_HELD'].some(x=>serialized.includes(x)));
    assert(!/s-[a-f0-9]{32}/.test(serialized));
    fs.writeFileSync(path.join(out,'diagnostics.json'),JSON.stringify(rows,null,2));
    // Host plugin invocations, distinct from ACP tool spans.
    const parent=rows.find(r=>r.component==='session'&&r.operation==='turn'&&r.status==='started');
    assert(parent);
    const records=rows.filter(r=>r.component==='plugin' && r.span && r.job);
    const starts=records.filter(r=>r.status==='started');
    log('child-plugin-log',{entries:records.length,starts:starts.length,
      withSession:starts.filter(r=>r.session).length,jobs:new Set(starts.map(r=>r.job).filter(Boolean)).size});
    assert.equal(starts.length,4);
    assert(starts.every(r=>r.job && r.session===parent.session && r.correlation===parent.correlation),'Plugin dispatches need exact parent turn and stable anonymous child job ID');
    assert.equal(new Set(starts.map(r=>r.span)).size,4);
    const jobs = new Set(starts.map(r=>r.job));
    assert.deepEqual([...jobs].map(job=>starts.filter(r=>r.job===job).length).sort(),[1,1,2]);
    for(const start of starts) {
      const end=records.filter(r=>r.span===start.span&&r.correlation===start.correlation&&r.status==='completed');
      assert.equal(end.length,1);
      assert.equal(end[0].job,start.job);
    }
    const owners=new Set(childCards);
    log('approval-owners',{cards:childCards.length,distinct:owners.size,writeCards:fileOwners.length});
    assert.equal(owners.size,3);
    assert(childCards.every(id=>/^s-[a-f0-9]{8}$/.test(id) && !serialized.includes(id)));
    assert.equal(childCards.length,6,'Only child plugin and write requests have child attribution');
    assert.equal(new Set(fileOwners).size,2);
    assert(fileOwners.every(id=>owners.has(id)));
    const approvals=rows.filter(r=>r.component==='permission'&&r.job);
    assert.equal(approvals.length,childCards.length*2);
    for(const job of jobs) {
      const decisions=approvals.filter(r=>r.job===job);
      assert(decisions.length>0);
      assert.equal(decisions.filter(r=>r.status==='started').length,decisions.length/2);
    }
    const denial=approvals.find(r=>r.operation==='deny');
    assert(denial && jobs.has(denial.job) && denial.status==='cancelled');
    assert.equal(starts.filter(r=>r.job===denial.job).length,1);
    log('PASS','denied CRM, approved handoff, structured retry, independent plugin state and anonymous job IDs');
  }
  return {reply,test};
};
