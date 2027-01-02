// Shared browser regression fixture. This function is deliberately standalone:
// Playwright serializes it into the page. Companion tests serve its source as
// a test-only module for Firefox as well as Chromium. No production flush,
// logger internals, or privileged diagnostics access is used.
async function snapshotDebugOpfs({root=['wasm-agent','workspace'],allowMissing=false,pad=false}={}) {
  return navigator.locks.request('wasm-agent/debug-log',{signal:AbortSignal.timeout(5000)},async()=>{
    let dir=await navigator.storage.getDirectory();
    try {
      for(const name of [...root,'.wasm-agent-debug'])dir=await dir.getDirectoryHandle(name);
    }catch(error){
      // Only a not-yet-created directory may be absent. Once it is opened,
      // a disappearing file, parse failure, or other I/O error is real.
      if(allowMissing && error.name==='NotFoundError')return [];
      throw error;
    }
    const files=[];
    for await(const [name,handle] of dir.entries()){
      let file=await handle.getFile(),text=await file.text();
      if(pad){
        // Fill real log slots only in this disposable test workspace.
        // The caller must verify a new terminal record and actual rotation.
        const row=text.split('\n')[0]+'\n';
        if(!text || !row.startsWith('{"schema":"wasm-agent.debug.1",'))throw Error('Cannot pad invalid diagnostic slot');
        const stream=await handle.createWritable();
        await stream.write(row.repeat(Math.floor(65536/row.length)));
        await stream.close();
        file=await handle.getFile();text=await file.text();
      }
      if(file.size>65536)throw Error('Diagnostic slot exceeded 64 KiB');
      files.push({name,size:file.size,mtime:file.lastModified,text});
    }
    return files.sort((a,b)=>a.name.localeCompare(b.name));
  });
}

const assert=require('node:assert/strict');
const debugRows=files=>files.flatMap(file=>file.text.trim().split('\n').filter(Boolean).map(JSON.parse));
async function waitForDebugSnapshot(page,predicate,{timeout=15000,poll=100,...options}={}){
  const deadline=Date.now()+timeout;
  let files=[];
  do{
    files=await page.evaluate(snapshotDebugOpfs,options);
    if(files.length)options.allowMissing=false;
    if(predicate(files))return files;
    await page.waitForTimeout(poll);
  }while(Date.now()<deadline);
  // Counts only. Never dump fixture log text into CI output.
  throw Error('Diagnostic persistence condition not met: '+JSON.stringify({slots:files.length,rows:debugRows(files).length}));
}
async function assertDebugSnapshotStable(page,expected,{duration=650,poll=75,...options}={}){
  // Negative assertions must observe every snapshot, not merely wait until
  // one equals the baseline. Observe beyond the production batching delay.
  const deadline=Date.now()+duration;
  do{
    assert.deepEqual(await page.evaluate(snapshotDebugOpfs,options),expected);
    if(Date.now()>=deadline)return;
    await page.waitForTimeout(poll);
  }while(true);
}

module.exports={snapshotDebugOpfs,debugRows,waitForDebugSnapshot,assertDebugSnapshotStable};
