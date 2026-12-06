import {fetchBytes,workspacePackageFiles,workspaceRoot} from './plugin-inspect.js';
import {maxPluginBytes} from './plugin-fetch.js';
import {extractArchive} from './plugin-archive.js';
import {pluginNetworkFetch} from './plugin-network.js';
import {guestNetHandler} from './plugin-guest-net.js'; // PROBE: guest-net

const downloadFolder='wasm-plugin-downloads';
const bridgeDir='__wasm_agent_bridge__';
const downloadPath=/^\/workspace\/wasm-plugin-downloads\/([0-9a-f-]{36})\/manifest\.json$/;
export const isWorkspaceDownload = path => downloadPath.test(path);
async function digest(bytes) {
  const hash=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(hash),value=>value.toString(16).padStart(2,'0')).join('');
}

export async function removeWorkspaceDownload(manifest) {
  const id=downloadPath.exec(manifest)?.[1];
  if (!id) return;
  const root=await workspaceRoot();
  const folder=await root.getDirectoryHandle(downloadFolder);
  await folder.removeEntry(id,{recursive:true});
}

export async function downloadWorkspacePlugin(value,source,signal) {
  const entries=value.workspaceAssets ?? [];
  const archives=value.workspaceArchives ?? [];
  if(!Array.isArray(entries) || !Array.isArray(archives) || (!entries.length&&!archives.length) || entries.length>4095 || archives.length>16)
    throw Error('Invalid workspaceAssets paths');
  const seen=new Set();
  const paths=entries.map(entry=>{
    const path=typeof entry==='string'?entry:entry?.path;
    if(typeof path!=='string' || path.length>1024 || !/^(?:[\w.-]+\/)*[\w.-]+$/.test(path) ||
       path==='manifest.json' || path.split('/').some(part=>part==='.' || part==='..') || seen.has(path))
      throw Error('Invalid workspaceAssets paths');
    const inline=typeof entry==='object' ? entry?.base64 : undefined;
    if(inline!==undefined && (typeof inline!=='string' || inline.length>65536 || inline.length%4!==0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(inline)))
      throw Error('Invalid inline workspace asset: '+path);
    const url=inline===undefined ? new URL(typeof entry==='string'?path:entry.url,source ?? document.baseURI) : null;
    const sha256=typeof entry==='string'?undefined:entry.sha256;
    if(sha256!==undefined && (typeof sha256!=='string' || !/^[a-f0-9]{64}$/.test(sha256)))
      throw Error('Invalid workspace asset SHA-256: '+path);
    if(inline!==undefined && !sha256) throw Error('Inline workspace asset requires SHA-256: '+path);
    if(url && (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.hash ||
       (source ? new URL(source).protocol : location.protocol)==='https:' && url.protocol!=='https:')
      ) throw Error('Invalid workspace asset URL');
    seen.add(path);
    return {path,url,sha256,inline};
  });
  const id=crypto.randomUUID();
  const root=await workspaceRoot(true);
  const parent=await root.getDirectoryHandle(downloadFolder,{create:true});
  const dir=await parent.getDirectoryHandle(id,{create:true});
  const manifest='/workspace/'+downloadFolder+'/'+id+'/manifest.json';
  let total=0;
  async function write(path,bytes) {
    const parts=path.split('/');
    let target=dir;
    for(const part of parts.slice(0,-1)) target=await target.getDirectoryHandle(part,{create:true});
    const file=await target.getFileHandle(parts.at(-1),{create:true});
    const writable=await file.createWritable();
    try {await writable.write(bytes);await writable.close();}
    catch(error){await writable.abort().catch(()=>{});throw error;}
  }
  try {
    for(const archive of archives) {
      signal.throwIfAborted();
      if(!archive || typeof archive.url!=='string' || !/^[a-f0-9]{64}$/.test(archive.sha256 || '') || !['zip','tar.gz','gzip'].includes(archive.format))throw Error('Invalid workspace archive');
      const url=new URL(archive.url,source ?? document.baseURI);
      if(!['http:','https:'].includes(url.protocol) || url.username || url.password || url.hash || ((source ? new URL(source).protocol : location.protocol)==='https:' && url.protocol!=='https:'))throw Error('Invalid workspace archive URL');
      const compressed=await fetchBytes(url.href,signal);
      if(await digest(compressed)!==archive.sha256)throw Error('Workspace archive SHA-256 mismatch');
      const items=await extractArchive(compressed,archive.format);
      const prefix=archive.stripPrefix ?? '';
      if(prefix && (!/^(?:[\w.-]+\/)+$/.test(prefix) || prefix.split('/').some(part=>part==='.' || part==='..')))throw Error('Invalid archive prefix');
      const selected=archive.files;
      if(selected!==undefined && (!Array.isArray(selected)||selected.some(path=>typeof path!=='string') || new Set(selected).size!==selected.length))throw Error('Invalid archive files');
      const found=new Set();
      for(let [path,bytes] of items) {
        if(path===null)path=archive.path;
        if(typeof path!=='string')throw Error('Gzip archive requires a destination path');
        if(prefix) {if(!path.startsWith(prefix))throw Error('Archive entry outside prefix');path=path.slice(prefix.length);}
        if(selected && !selected.includes(path))continue;
        if(!/^(?:[\w.-]+\/)*[\w.-]+$/.test(path) || path==='manifest.json' || path.split('/').some(part=>part==='.' || part==='..') || seen.has(path))throw Error('Invalid or duplicate archive path: '+path);
        found.add(path);seen.add(path);total+=bytes.length;
        if(total>maxPluginBytes || seen.size>4095)throw Error('Package exceeds limits');
        await write(path,bytes);
      }
      if(selected && selected.some(path=>!found.has(path)))throw Error('Archive is missing a selected file');
    }
    for(const {path,url,sha256,inline} of paths) {
      signal.throwIfAborted();
      let bytes;
      try {
        bytes=inline===undefined ? await fetchBytes(url.href,signal) : Uint8Array.from(atob(inline),c=>c.charCodeAt(0));
      } catch(error) {
        if(signal.aborted) throw error;
        const status=Number.isInteger(error?.status) ? `HTTP ${error.status}` : String(error?.message || error)
          .replace(/https?:\/\/[^\s]+/gi,'[url]').replace(/[\r\n\u0000-\u001f]/g,' ').slice(0,200);
        console.error('[WASM Plugin] resource download failed:',{resource:path,origin:url?.origin ?? 'inline',reason:status});
        throw Error(`Plugin resource download failed: ${path} (origin ${url?.origin ?? 'inline'}; ${status})`);
      }
      total+=bytes.length;
      if(total>maxPluginBytes) throw Error('Package exceeds 512 MiB');
      if(sha256) { const actual=await digest(bytes); if(actual!==sha256) throw Error(`Workspace asset SHA-256 mismatch: ${path} (expected ${sha256}, received ${actual}, source ${url?.href ?? 'inline'})`); }
      await write(path,bytes);
    }
    await write('manifest.json',new TextEncoder().encode(JSON.stringify(value)));
    return manifest;
  } catch(error) {
    await removeWorkspaceDownload(manifest).catch(()=>{});
    throw error;
  }
}

export function isWorkspaceManifest(value) {
  return typeof value==='string' && /^\/workspace\/(?:[^/]+\/)+[^/]+\.json$/i.test(value) &&
    value.slice(11).split('/').every(part=>part!=='.' && part!=='..' && !/[\\\0?#]/.test(part));
}

export function workspaceFrameUrl(pkg) {
  const view=!globalThis.crossOriginIsolated && pkg.viewFallback ? pkg.viewFallback : pkg.view;
  return new URL('plugin-frame.html'+(view.includes('?') ? '?'+view.split('?')[1] : ''),document.baseURI).href;
}

export async function readWorkspacePlugin(pkg,signal) {
  const root=pkg.workspaceManifest.slice(0,pkg.workspaceManifest.lastIndexOf('/'));
  const files=(await workspacePackageFiles(root,signal)).filter(({path})=>path!==pkg.workspaceManifest.split('/').at(-1));
  const entry=pkg.view.split('?')[0];
  if (!files.some(({path})=>path===entry)) throw Error('Missing package entry: '+entry);
  const encoder=new TextEncoder();
  const hashes=[];
  for(const {path,file} of files) {
    signal.throwIfAborted();
    hashes.push([path,await digest(await file.arrayBuffer())]);
  }
  const integrity=await digest(encoder.encode(JSON.stringify(hashes)));
  if(pkg.workspaceIntegrity && integrity!==pkg.workspaceIntegrity)
    throw Error('Workspace plugin files changed. Update the plugin before opening it.');
  const resources=pkg.workspaceResources;
  for(const path of Object.values(resources ?? {}))
    if(!files.some(file=>file.path===path)) throw Error('Missing mapped package resource: '+path);
  let bridge;
  if(pkg.workspaceMethods) {
    if(files.some(({path})=>path.startsWith(bridgeDir+'/'))) throw Error('Reserved bridge directory');
    const scripts=['javascript-plugin.js','javascript-plugin-start.js','wasm-tool-view.js'];
    const component=['browser-ui.js','browser-ui.core.wasm'];
    const bundle=await Promise.all([...scripts.map(name=>[name,name]),
      ...component.map(name=>[name,'runtime/ui-plugin/'+name])].map(async ([name,url])=>{
      const response=await fetch(new URL(url,document.baseURI),{signal});
      if(!response.ok) throw Error('Unable to load built-in plugin bridge: '+name);
      return {path:bridgeDir+'/'+name,file:await response.blob()};
    }));
    files.push(...bundle,{path:bridgeDir+'/config.json',
      file:new Blob([JSON.stringify({name:pkg.name,version:pkg.version,methods:pkg.workspaceMethods,startupError:pkg.workspaceStartupError})])});
    bridge={script:bridgeDir+'/javascript-plugin-start.js',config:'/'+bridgeDir+'/config.json'};
  }
  return {files,entry,integrity,resources,bridge};
}

export function mountWorkspacePlugin(frame,payload,signal,storage,launchConfig,network) {
  return new Promise((resolve,reject)=>{
    signal.throwIfAborted();
    const channel=new MessageChannel();
    const stateChannel=storage ? new MessageChannel() : null;
    const networkChannel=network ? new MessageChannel() : null;
    // PROBE: guest-net — dedicated channel for the unkernel guest's HTTP/DNS
    // egress. Always provided; the frame exposes it as wasmAgentGuestNet.
    const guestNetChannel=new MessageChannel();
    const guestNet=guestNetHandler((msg,transfer)=>{try{guestNetChannel.port1.postMessage(msg,transfer||[]);}catch{}});
    guestNetChannel.port1.onmessage=({data})=>guestNet.message(data);
    // PROBE: guest-net — bind cleanup to the effect-lifetime signal
    // (network.signal), NOT the mount signal: the mount signal carries
    // AbortSignal.timeout(30000) and would close this port 30s after mount,
    // long before the guest finishes booting. Mirrors the storage channel's
    // (storage.signal || signal) pattern. Headless mounts without a network
    // arg fall back to signal (same 30s limit as before — probe uses the UI).
    (network?.signal || signal).addEventListener('abort',()=>{guestNet.close();guestNetChannel.port1.close();},{once:true});
    if(networkChannel){
      networkChannel.port1.onmessage=async ({data})=>{
        if(!Number.isSafeInteger(data?.id))return;
        try {const result=await pluginNetworkFetch(network.pkg,data.request,network.signal);networkChannel.port1.postMessage({id:data.id,result},[result.data]);}
        catch(error){networkChannel.port1.postMessage({id:data.id,error:String(error.message||error)});}
      };
      network.signal.addEventListener('abort',()=>networkChannel.port1.close(),{once:true});
    }
    if(stateChannel) {
      stateChannel.port1.onmessage=event=>{
        try {storage.save(JSON.stringify(event.data?.state));}
        catch(error){console.error('[WASM Plugin] encrypted settings save failed:',error?.message || 'save failed');}
      };
      (storage.signal || signal).addEventListener('abort',()=>stateChannel.port1.close(),{once:true});
    }
    const abort=()=>finish(signal.reason);
    const finish=error=>{
      channel.port1.close();
      signal.removeEventListener('abort',abort);
      error?reject(error):resolve();
    };
    signal.addEventListener('abort',abort,{once:true});
    channel.port1.onmessage=({data})=>finish(data?.ok ? null : Error(data?.error || 'Workspace plugin could not start'));
    try {frame.contentWindow.postMessage({type:'wasm-agent-workspace-mount',...payload,launchConfig,...(storage?{storageState:storage.state}:{}),hasStorage:!!stateChannel,hasNetwork:!!networkChannel,hasGuestNet:true},'*',[channel.port2,...(stateChannel?[stateChannel.port2]:[]),...(networkChannel?[networkChannel.port2]:[]),guestNetChannel.port2]);}
    catch(error){channel.port2.close();stateChannel?.port1.close();stateChannel?.port2.close();networkChannel?.port1.close();networkChannel?.port2.close();guestNetChannel.port1.close();guestNetChannel.port2.close();finish(error);}
  });
}
