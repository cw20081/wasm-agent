const assert=require('node:assert/strict');
const http=require('node:http');
const fs=require('node:fs');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'../app/node_modules/playwright');

async function run({offline=false,policy={},hour=17,expected='sent'}={}){
  const queueSource=fs.readFileSync(process.env.QUEUE_SOURCE || 'app/pwa/job-queue.js');
  const server=http.createServer((req,res)=>{
    if(req.url==='/queue.js')res.writeHead(200,{'Content-Type':'text/javascript'}).end(queueSource);
    else res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><title>Follow up</title>');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let browser;
  try{
    browser=await chromium.launch({args:['--no-sandbox']});
    const ctx=await browser.newContext();
    const notifications=[];
    await ctx.exposeFunction('notified',message=>notifications.push(message));
    const open=async (now,zone)=>{
      const page=await ctx.newPage();
      const cdp=await ctx.newCDPSession(page);
      await cdp.send('Emulation.setTimezoneOverride',{timezoneId:zone});
      await page.clock.setFixedTime(new Date(now));
      await page.goto('http://127.0.0.1:'+server.address().port);
      await page.evaluate(async()=>{
        const {createJobQueue,canonicalJson}=await import('/queue.js');
        window.canonicalJson=canonicalJson;
        window.queue=createJobQueue({database:'follow-e2e',owners:async()=>new Set(),
          onDue:async()=>{},loadRuntime:async()=>{throw Error('no model for reminders')},
          onNotify:async(job,state,policy,text)=>window.notified(text)});
        window.send=async msg=>{
          let result;
          await queue.handle(msg,'tab',row=>{result=row});
          return result;
        };
      });
      return page;
    };
    const first=await open('2026-12-17T09:00:00+08:00','Asia/Taipei');
    const due=await first.evaluate(async()=>{
      const bytes=crypto.getRandomValues(new Uint8Array(32));
      const enc=data=>btoa(String.fromCharCode(...new Uint8Array(data)));
      const key=await crypto.subtle.importKey('raw',bytes,{name:'HMAC',hash:'SHA-256'},false,['sign']);
      await send({action:'policy',enabled:true,notifications:true});
      await send({action:'provision',macKey:enc(bytes),credentials:[]});
      const startAt='2026-12-18T09:00:00+08:00',due=Date.parse(startAt);
      const schedule=async id=>{
        const ticket={v:2,ticketId:crypto.randomUUID(),issuedBy:'app',parentTicketId:null,
          providerRef:null,secret:false,tier:'B',revokeEpoch:0,expiresAt:due+86400000,
          budget:{maxTurns:1,maxRuns:1,maxWallMs:60000,perRunDeadlineMs:60000},
          scope:{tools:[],writePaths:[],readPaths:[],origins:[],browserOrigins:[],browserActions:[],plugins:[],memory:'none'}};
        ticket.mac=enc(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(canonicalJson(ticket))));
        return send({action:'schedule-create',schedule:{id},due,ticket,payload:{task:id,startAt,sourceTurn:'turn-1'}});
      };
      const a=await schedule('decaf'), b=await schedule('cancelled');
      await send({action:'remove',id:b.id});
      await send({action:'snooze',id:a.id,due});
      return due+600000;
    });
    await first.close();
    const pages=await Promise.all([0,1].map(()=>open(due+1800000,'America/Los_Angeles')));
    await pages[0].evaluate(options=>send({action:'policy',...options}),policy);
    for(const page of pages)await page.clock.setFixedTime(new Date(due+(hour-17)*3600000+1800000));
    if(offline)await ctx.setOffline(true);
    await Promise.all(pages.map(page=>page.evaluate(()=>queue.wake())));
    if(process.argv.includes('--compare-reminders')){
      const rows=await pages[0].evaluate(()=>send({action:'list'}));
      return {offline,policy,hour,expected,actual:rows[0]?.delivery??rows[0]?.state,notifications:notifications.length};
    }
    assert.deepEqual(notifications,['decaf']);
    const [row]=await pages[0].evaluate(()=>send({action:'list'}));
    assert.equal(row.due,due);
    assert.equal(row.delivery,'sent');
    assert(!row.acknowledged);
    await pages[1].evaluate(id=>send({action:'acknowledge',id}),row.id);
    assert.equal(await pages[0].evaluate(async()=> (await send({action:'list'}))[0].acknowledged),true);
    console.log('PASS real IndexedDB, zone change, cancelled and delayed reminders, closed tabs, two concurrent wakes, one notification and acknowledgment');
  }finally{await browser?.close();server.close();}
}
async function main(){
  if(!process.argv.includes('--compare-reminders'))return run();
  // 17:10 in Los Angeles. Cases also cover late wakes on the same day.
  const window={daytime:true,startHour:18,endHour:20};
  const cases=[{}, {offline:true}, {policy:{notifications:false},expected:'disabled'},
    {policy:{daytime:true}}, {policy:{daytime:true},hour:22,expected:'quiet'},
    {policy:window,expected:'quiet'},{policy:window,hour:18},{policy:window,hour:20,expected:'quiet'},
    {policy:{daytime:true,startHour:21,endHour:6},hour:22},
    {policy:{daytime:true,startHour:21,endHour:6},hour:18,expected:'quiet'},
    {policy:window,offline:true,expected:'quiet'}];
  const results=[];
  for(const test of cases)results.push(await run(test));
  console.log('AB '+JSON.stringify(results));
}
main().catch(e=>{console.error(e);process.exitCode=1});
