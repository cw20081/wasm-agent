import test from 'node:test';
import assert from 'node:assert/strict';
import {workspaceTransition,restoreWorkspaceBeforeExpose} from '../../app/src-web/workspace-transition.mjs';
import {workspaceReader,grantWorkspaceFiles,pinWorkspaceFiles,revokeWorkspaceFiles} from '../../app/src-web/plugin-workspace-reader.mjs';

const dir=id=>({name:'models',id,async isSameEntry(other){return this.id===other.id;},
  async getFileHandle(){return {async isSameEntry(){return true;},async getFile(){return new File(['model'],id,{lastModified:1});}};}});

test('two directories with the same basename invalidate old grant and runtime exactly once on transition; back does not resurrect the grant',async()=>{
  const a=dir('A'),aAgain=dir('A'),b=dir('B'),path='/workspace/model.gguf';
  let root=a,epoch=0,labels=[],mounted=1;
  const client={localWorkspaceFolder:()=>root,pluginLaunch:()=>JSON.stringify({path})};
  const pkg={id:'reader',revision:'one',workspaceReadOnlyFiles:true},signal=new AbortController().signal;
  const changed=name=>{revokeWorkspaceFiles(client);mounted=0;epoch++;labels.push(name);};
  const label=name=>labels.push(name);
  const select=dest=>workspaceTransition(client,async()=>{root=dest;return dest?.name||'sandbox';},()=>true,changed,label);
  await grantWorkspaceFiles(client,pkg,await pinWorkspaceFiles([path],root));
  const read=()=>workspaceReader(client,pkg,signal,()=>true,()=>root);
  const stale=read();assert.equal((await stale(path)).name,'A');
  assert.equal(await select(aAgain),false);assert.equal(epoch,0);assert.equal(mounted,1);assert.equal((await stale(path)).name,'A');
  assert.equal(await select(b),true);assert.equal(epoch,1);assert.equal(mounted,0);
  await assert.rejects(stale(path));
  assert.equal(await select(a),true);assert.equal(epoch,2);
  await assert.rejects(stale(path));await assert.rejects(read()(path));
  assert.equal(await select(null),true);assert.equal(epoch,3);
  assert.equal(await select(null),false);assert.equal(epoch,3);
});

test('cancelled picker, unchanged sandbox, stale Vault, and comparison failure',async()=>{
  let before=null, current=true,changed=0,labels=0;
  const client={localWorkspaceFolder:()=>before},run=fn=>workspaceTransition(client,fn,()=>current,()=>changed++,()=>labels++);
  assert.equal(await run(async()=>''),false);assert.equal(changed+labels,0);
  current=false;assert.equal(await run(async()=>{before=dir('A');return 'models';}),false);assert.equal(changed+labels,0);
  current=true;before={async isSameEntry(){throw Error('permission lost');}};
  assert.equal(await run(async()=>{before=dir('B');return 'models';}),true);assert.equal(changed,1);
});

test('fresh Vault unlock remains usable if IndexedDB rejects workspace restoration',async()=>{
  let fallback=0;
  const client={localWorkspaceFolder:()=>null,restoreWorkspace:async()=>{throw Error('IndexedDB is unavailable');},
    useSandbox:async()=>{fallback++;throw Error('IndexedDB is unavailable');}};
  assert.deepEqual(await restoreWorkspaceBeforeExpose(client),{workspaceName:'ui.sandbox.05fdf304',error:'ui.workspace_restore_warning'});
  assert.equal(fallback,0,'fresh known sandbox needs no IndexedDB cleanup');
  const ok={...client,restoreWorkspace:async()=> 'projects'};
  assert.deepEqual(await restoreWorkspaceBeforeExpose(ok),{workspaceName:'projects',error:''});
  let root=dir('stale');const future={...client,localWorkspaceFolder:()=>root,useSandbox:async()=>{root=null;}};
  assert.equal((await restoreWorkspaceBeforeExpose(future)).workspaceName,'ui.sandbox.05fdf304');
  const unsafe={...client,localWorkspaceFolder:()=>dir('stale')};
  await assert.rejects(restoreWorkspaceBeforeExpose(unsafe));
});
