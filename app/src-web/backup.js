// Backup file contents are encrypted by the Rust vault before they reach disk.
import {withMaintenance} from './maintenance.js';
const vaultKey='wasm-agent/vault/v1';
const enc=new TextEncoder(), dec=new TextDecoder('utf-8',{fatal:true});
const to64=bytes=>{if(bytes.toBase64)return bytes.toBase64();let s='';for(let i=0;i<bytes.length;i+=32768)s+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(s);};
const from64=s=>Uint8Array.fromBase64?Uint8Array.fromBase64(s):Uint8Array.from(atob(s),c=>c.charCodeAt(0));
export const validPath=p=>typeof p==='string'&&p.length<=1024&&!p.startsWith('/')&&!p.includes('\\')&&p.split('/').every(x=>x&&x!=='.'&&x!=='..'&&!/[\x00-\x1f]/.test(x));
export async function dir(root,path,create=false){let d=root;for(const part of path.split('/').filter(Boolean))d=await d.getDirectoryHandle(part,{create});return d;}
async function optionalDir(root,path){try{return await dir(root,path);}catch(e){if(e.name==='NotFoundError')return null;throw e;}}
export async function readTree(root,base=''){
 const out=[];if(!root)return out;
 for await(const [name,entry] of root.entries()){
  const path=base?base+'/'+name:name;if(!validPath(path))throw Error('ui.backup.invalid');
  if(entry.kind==='directory')out.push(...await readTree(entry,path));
  else out.push({path,data:to64(new Uint8Array(await(await entry.getFile()).arrayBuffer()))});
 }
 return out;
}
export async function putTree(root,files){for(const {path,data} of files){const parts=path.split('/'),name=parts.pop(),parent=await dir(root,parts.join('/'),true);const file=await parent.getFileHandle(name,{create:true}),writer=await file.createWritable();try{await writer.write(from64(data));await writer.close();}catch(e){await writer.abort().catch(()=>{});throw e;}}}
function isGoose(path){return path==='AGENTS.md'||path==='.goosehints'||path==='.goose/browser-hooks.json'||path==='.goose/slash-commands.yaml'||path.startsWith('.goose/recipes/')||path.startsWith('.goose/skills/')||path.startsWith('.agents/skills/')||path.startsWith('.agents/plugins/');}
async function workspaceHandle(){
 return new Promise((resolve,reject)=>{const req=indexedDB.open('wasm-agent',1);req.onupgradeneeded=()=>req.result.createObjectStore('handles');req.onerror=()=>reject(req.error);req.onsuccess=()=>{const db=req.result,tx=db.transaction('handles','readonly'),q=tx.objectStore('handles').get('workspace');q.onsuccess=()=>resolve(q.result||null);q.onerror=()=>reject(q.error);tx.oncomplete=()=>db.close();};});
}
async function selectedWorkspace(root){const saved=await workspaceHandle();if(!saved)return optionalDir(root,'wasm-agent/workspace');if(await saved.queryPermission({mode:'read'})!=='granted')throw Error('ui.backup.workspace_permission');return saved;}
export async function exportBackup(client,AcpClient,selection){
 if(!Object.values(selection).some(Boolean))throw Error('ui.backup.select_one');
 return withMaintenance(async worker=>{
  const root=await navigator.storage.getDirectory(), files=[];
  if(selection.sessions){for(const f of await readTree(await optionalDir(root,'wasm-agent/log/v1')))if(f.path==='index'||f.path.startsWith('sessions/'))files.push({...f,area:'log'});}
  if(selection.settings){for(const f of await readTree(await optionalDir(root,'wasm-agent/log/v1/state')))files.push({...f,path:'state/'+f.path,area:'log'});for(const f of await readTree(await optionalDir(root,'wasm-agent/providers')))files.push({...f,area:'providers'});}
  if(selection.settings||selection.workspace){for(const f of await readTree(await selectedWorkspace(root)))if(selection.workspace||(selection.settings&&isGoose(f.path)))files.push({...f,area:'workspace'});}
  const settings={};if(selection.settings)for(const key of ['wasm-agent-browser-controller']){const value=localStorage.getItem(key);if(value!==null)settings[key]=value;}
  const background=selection.settings?await worker('backup-export'):null;
  const prepared=JSON.parse(client.prepareBackupVault(!!selection.settings));
  const payload={version:1,selection, vault:prepared.vault,files,settings,background};
  const bytes=enc.encode(JSON.stringify(payload));
  try{return {archive:JSON.parse(AcpClient.sealBackup(bytes,prepared.recovery)).archive,recovery:prepared.recovery};}
  finally{bytes.fill(0);}
 });
}
async function databaseNonEmpty(name){
 if(!indexedDB.databases)throw Error('ui.backup.browser_unsupported');
 const found=(await indexedDB.databases()).some(x=>x.name===name);if(!found)return false;
 return new Promise((resolve,reject)=>{const req=indexedDB.open(name);req.onerror=()=>reject(req.error);req.onsuccess=()=>{const db=req.result,names=[...db.objectStoreNames];if(!names.length){db.close();resolve(false);return;}const tx=db.transaction(names,'readonly');let nonempty=false;for(const n of names){const q=tx.objectStore(n).count();q.onsuccess=()=>{if(q.result)nonempty=true;};}tx.oncomplete=()=>{db.close();resolve(nonempty);};tx.onerror=()=>{db.close();reject(tx.error);};};});
}
async function assertFresh(root){
 if(localStorage.getItem(vaultKey)!==null)throw Error('ui.backup.not_empty');
 const tree=await optionalDir(root,'wasm-agent');if(tree){for await(const ignored of tree.values())throw Error('ui.backup.not_empty');}
 if(!indexedDB.databases)throw Error('ui.backup.browser_unsupported');
 const dbs=(await indexedDB.databases()).map(x=>x.name).filter(name=>name==='wasm-agent'||['wasm-agent-local-background:','wasm-agent-background-proxy:'].some(prefix=>name?.startsWith(prefix)));
 for(const name of dbs)if(await databaseNonEmpty(name))throw Error('ui.backup.not_empty');
 for(const k of Object.keys(localStorage))if(/^wasm-agent(?:[/:\-]|$)/.test(k))throw Error('ui.backup.not_empty');
}
function validate(p){
 if(!p||p.version!==1||typeof p.vault!=='string'||!p.selection||!Array.isArray(p.files)||!p.settings||typeof p.settings!=='object')throw Error('ui.backup.invalid');
 const vault=JSON.parse(p.vault);if(vault.version!==1||!Array.isArray(vault.slots)||!vault.blobs?.provider_config||!vault.blobs?.api_key)throw Error('ui.backup.invalid');
 const seen=new Set();for(const f of p.files){if(!['log','providers','workspace'].includes(f.area)||!validPath(f.path)||typeof f.data!=='string')throw Error('ui.backup.invalid');const id=f.area+'/'+f.path;if(seen.has(id))throw Error('ui.backup.invalid');seen.add(id);from64(f.data);if(f.area==='providers'&&!p.selection.settings||f.area==='log'&&!(p.selection.sessions&&(f.path==='index'||f.path.startsWith('sessions/'))||p.selection.settings&&f.path.startsWith('state/'))||f.area==='workspace'&&!(p.selection.workspace||p.selection.settings&&isGoose(f.path)))throw Error('ui.backup.invalid');}
 for(const [k,v] of Object.entries(p.settings))if(!p.selection.settings||!['wasm-agent-browser-controller','wasm-agent-renderer'].includes(k)||typeof v!=='string')throw Error('ui.backup.invalid');
 if(p.selection.settings&&(!p.background||!Array.isArray(p.background.schedules)||(p.background.extension!=null&&!Array.isArray(p.background.extension.schedules)))||!p.selection.settings&&p.background!==null)throw Error('ui.backup.invalid');
}
// Import requires an empty local environment. Check before the passkey
// binding ceremony so a non-empty device is rejected without creating an
// orphan credential the user then has to clean up.
export async function assertImportFresh(){await assertFresh(await navigator.storage.getDirectory());}
// Step 1: open the envelope (wrong code fails the AEAD check here) and
// validate, without writing anything. canBind means the payload vault
// carries a backup slot, so the code alone can rebind a new passkey.
export function prepareImport(AcpClient,archive,recovery){
 let clear;try{clear=AcpClient.openBackup(archive,recovery);}catch{throw Error('ui.backup.wrong_key');}
 let payload;try{payload=JSON.parse(dec.decode(clear));validate(payload);}finally{clear.fill(0);}
 return {payload,canBind:AcpClient.backupCanBind(payload.vault)};
}
// Step 2: a backup carrying settings (backup slot present) must rebind to
// this device's passkey or a new independent Vault key before
// anything is written; binding failure aborts the import with storage
// untouched. Only legacy/no-settings backups import unchanged. Then write
// everything, vault last, with rollback.
export async function commitImport(AcpClient,payload,recovery,{bind=false,keyOnly=false}={}){
 const canBind=AcpClient.backupCanBind(payload.vault);
 if(canBind&&bind===keyOnly)throw Error('ui.backup.bind_required');
 let vaultJson=payload.vault,outcome={passkeyBound:false,legacy:!canBind,recovery:null};
 // Freshness check, binding ceremony, and write all run under the
 // maintenance lock: checking first and binding outside it let another
 // tab create a vault during the ceremony (or the write fail after it),
 // leaving an orphan credential with no vault saved.
 await withMaintenance(async worker=>{
  const root=await navigator.storage.getDirectory();await assertFresh(root);
  if(canBind){
   try{outcome=JSON.parse(await AcpClient.rebindBackupVault(payload.vault,recovery,keyOnly));}
   catch(e){const err=Error('ui.backup.bind_failed');err.detail=String(e?.message||e);throw err;}
   if(!outcome.recovery||outcome.passkeyBound!==bind){const err=Error('ui.backup.bind_failed');err.detail='passkey was not bound';throw err;}
   vaultJson=outcome.vault;
  }
  const previous={};for(const k of Object.keys(payload.settings))previous[k]=localStorage.getItem(k);
  let started=false,backgroundWritten=false;try{
   await assertFresh(root);started=true;
   for(const area of ['log','providers','workspace']){const files=payload.files.filter(f=>f.area===area);if(files.length)await putTree(await dir(root,area==='log'?'wasm-agent/log/v1':'wasm-agent/'+area,true),files);}
   for(const [k,v] of Object.entries(payload.settings))localStorage.setItem(k,v);
   if(payload.background){await worker('backup-import',payload.background);backgroundWritten=true;}
   localStorage.setItem(vaultKey,vaultJson);
  }catch(e){if(started){if(backgroundWritten)await worker('backup-rollback');try{await root.removeEntry('wasm-agent',{recursive:true});}catch(x){if(x.name!=='NotFoundError')throw x;}localStorage.removeItem(vaultKey);for(const [k,v] of Object.entries(previous))v===null?localStorage.removeItem(k):localStorage.setItem(k,v);}throw e;}
  });
 return outcome;
}
export async function importBackup(AcpClient,archive,recovery){
 const {payload,canBind}=prepareImport(AcpClient,archive,recovery);
 return commitImport(AcpClient,payload,recovery,{bind:canBind});
}
