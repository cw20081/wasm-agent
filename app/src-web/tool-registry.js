import {bindTraceSignal,inheritTraceSignal,traceSignal} from './debug-log.mjs';
import {runPluginRequest} from './plugin-calls.mjs';
import {pluginScope} from './plugin-instances.mjs';
import {applyPluginState} from './plugin-storage.mjs';
import {connectorBroker} from './connections.mjs';
import {componentWorld} from '../js/wasm-tool-view.js';
import {workspaceReader,revokeWorkspaceFiles} from './plugin-workspace-reader.mjs';
import {inspectPlugin,workspaceRoot,workspaceFile,workspaceDirectory,fetchBytes} from './plugin-inspect.js';
import {binaryBytes,binaryManifest,downloadBinary,removeBinary,runBinary,saveBinary,forgetBinaryState} from './plugin-binary.js';
import {connectToolFrame} from './tool-rpc.js';
import {checkExchangeName,listWorkspaceExchangePaths,projectCacheFile,projectCacheRoot,pullPluginWorkspace,pushPluginWorkspace,readProjectCacheFile,receivePluginFile,sendPluginFile,stagePluginWorkspace,workspaceDigest} from './plugin-file-exchange.js';
import {fetchPlugin,maxPluginBytes} from './plugin-fetch.js';
import {downloadWorkspacePlugin,isWorkspaceDownload,isWorkspaceManifest,mountWorkspacePlugin,pluginFrameBlobUrl,readWorkspacePlugin,removeWorkspaceDownload,workspaceFrameUrl} from './workspace-plugin.js';
import {clearPluginGrants} from './plugin-network.js';
import {clearProxyGrants,clearProxySelection,clearPluginSchemeSettings,pluginSchemeSettings,setProxyPackagesProvider} from './proxy-scheme.js';

const key = 'wasm-agent-ui-tools-v1';
const prefix = 'wasm_ui_';
const builtinId = 'text_editor';
const bounded = (text, max) => typeof text === 'string' && text.length > 0 && text.length <= max;
const identifier = id => bounded(id, 24) && /^[a-z][a-z0-9_]*$/.test(id) && !id.includes('__');
const object = value => value !== null && typeof value === 'object' &&
  [Object.prototype,null].includes(Object.getPrototypeOf(value));
// A workspace manifest can embed small startup modules together with their hashes.
const limit = 128 * 1024;
// WASI can return up to 256 KiB of file bytes encoded as Base64 in addition
// to bounded stdout and stderr. The manifest limit remains separate.
// Leave space for the JSON-RPC envelope under agent-wire's 32 MiB limit.
const resultLimit = 30 * 1024 * 1024;
const invalid = () => Error('ui.tools.invalid');
const event = 'wasm-agent-tool-registry';

// --- Plugin consent / lifecycle -------------------------------------------
// Secret grants live in the vault (broker plugin_grants:{id}); the registry
// only reaches them through the unlocked client bound by the settings/panel
// UI. Without a bound client, installs still warn and simply record no
// grant, so references stay unresolved (fail closed).
let vaultClient;
const removedKey='wasm-agent-plugin-removed-v1';
const translate=(key,args,fallback)=>globalThis.wasmAgentTranslate?.(key,args) || fallback;
// Auto mode （自動允許）: no approval prompts except stranger origins
// and risk-word matches. The host learns the current local-backend mode from the app
// shell (html-app.jsx sets wasmAgentAutoAllow); secret/sandbox consent
// dialogs are suppressed then, and only then.
const autoAllow=()=>globalThis.wasmAgentAutoAllow===true;
function readRemoved(){
  try {
    const removed=JSON.parse(localStorage.getItem(removedKey)||'[]');
    return Array.isArray(removed)?removed.filter(id=>typeof id==='string'):[];
  }catch{return [];}
}
function writeRemoved(removed){
  if(removed.length)localStorage.setItem(removedKey,JSON.stringify(removed));
  else localStorage.removeItem(removedKey);
}
function queueRemoved(id){
  const removed=readRemoved();
  if(!removed.includes(id))writeRemoved([...removed,id]);
}
function dropRemoved(id){
  writeRemoved(readRemoved().filter(value=>value!==id));
}
export function workspaceModelReader(client,pkg,signal){
  return workspaceReader(client,pkg,signal,()=>client===vaultClient && packages().some(row=>row.id===pkg.id && row.revision===pkg.revision && row.workspaceReadOnlyFiles && isEnabledPlugin(row)),()=>workspaceRoot(false,client.localWorkspaceFolder()));
}
export function bindPluginVault(client){
  if(!client)return;
  if(vaultClient && vaultClient!==client)revokeWorkspaceFiles(vaultClient);
  vaultClient=client;
  // Background-run plugin state waiting for an unlocked vault.
  try { globalThis.wasmAgentApplyPluginStates?.({}); } catch { /* retried on next bind */ }
  // Flush uninstall tombstones recorded while no client was bound. A
  // tombstone means the previous incarnation's vault data (state, saved
  // launch JSON, secret grants) must be deleted even if the id has since
  // been reinstalled: dropping it because the plugin is installed again
  // resurrects the old settings. Settings/panel bind before they can read
  // or write plugin data, so flushing here cannot delete settings saved
  // by the new incarnation. Failures stay queued and are logged.
  const removed=readRemoved();
  if(!removed.length)return;
  const pending=removed.filter(id=>{
    if(!vaultClient.removePluginData)return true;
    try {vaultClient.removePluginData(id);return false;}
    catch(error){
      console.error('[WASM Plugin] uninstall cleanup failed for',id,error?.message||error);
      return true;
    }
  });
  try {writeRemoved(pending);}
  catch(error){console.error('[WASM Plugin] uninstall tombstone update failed:',error?.message||error);}
}
// Delete every host-side per-plugin record that does not need the registry
// row: network/clipboard grants and the vault blobs. When no vault client
// is bound (or it is locked), queue a tombstone flushed on the next bind;
// fresh installs queue one too, so residue from a previous incarnation is
// deleted before the new one can read it. Returns cleanup errors instead
// of swallowing them; callers surface them to the user/agent.
function clearPluginData(id,{deferVaultErrors=false}={}){
  const errors=[];
  try {clearPluginGrants(id);clearProxyGrants(id);clearProxySelection(id);clearPluginSchemeSettings(id);}
  catch(error){errors.push(error);}
  try {
    if(vaultClient?.removePluginData){vaultClient.removePluginData(id);dropRemoved(id);}
    else queueRemoved(id);
  } catch(error){
    // A locked/absent vault defers to the tombstone; the deletion still
    // happens on the next bind, before settings or a panel can read it.
    if(!deferVaultErrors)errors.push(error);
    else console.error('[WASM Plugin] plugin data cleanup deferred for',id,error?.message||error);
    try {queueRemoved(id);}catch(queueError){errors.push(queueError);}
  }
  for(const error of errors)
    console.error('[WASM Plugin] uninstall cleanup failed for',id,error?.message||error);
  return errors;
}
// Mirror of the broker's reference scan, for disclosure only.
export function secretReferences(value,found=new Set(),depth=0){
  if(depth>32)return found;
  if(typeof value==='string'){
    const match=/^(?:Bearer )?(!secret\.)([A-Za-z0-9_-]{1,64})$/.exec(value);
    if(match)found.add(match[2]);
    else if(value.startsWith('{')||value.startsWith('[')){
      try {secretReferences(JSON.parse(value),found,depth+1);}catch{}
    }
  }else if(Array.isArray(value))for(const item of value)secretReferences(item,found,depth+1);
  else if(value&&typeof value==='object')for(const item of Object.values(value))secretReferences(item,found,depth+1);
  return found;
}
const manifestSecretRefs=entry=>secretReferences({
  launch:entry?.workspaceLaunchDefaults,storage:entry?.workspaceStorageDefaults});
export function pluginCapabilities(entry){
  const capabilities=[];
  if(entry?.workspaceGuestNetwork)capabilities.push('guestNetwork');
  if(entry?.workspaceNativeNetwork)capabilities.push('nativeNetwork');
  if(entry?.workspaceReadOnlyFiles)capabilities.push('readOnlyFiles');
  if(entry?.workspaceFileExchange)capabilities.push('fileExchange');
  if(entry?.headless)capabilities.push('headless');
  if(entry?.canvas && entry?.bridge==='javascript')capabilities.push('canvasUi');
  if(entry?.workspaceStorage==='vault')capabilities.push('vaultStorage');
  const secrets=[...manifestSecretRefs(entry)];
  if(secrets.length)capabilities.push('secretRefs');
  return {capabilities,secrets};
}
const capabilityLabel=cap=>translate('ui.tools.capability.'+cap,{},cap);
function grantedSecrets(id){
  try {
    if(!vaultClient?.pluginSecretGrants)return null;
    const names=JSON.parse(vaultClient.pluginSecretGrants(id));
    return Array.isArray(names)?new Set(names):null;
  }catch{return null;}
}
// Warn before any package code runs. OK records grants for the listed
// secrets after a successful install; Cancel installs without secret
// access (references then fail closed at mount). Returns names to grant.
function confirmSecretGrant(entry,current){
  const refs=manifestSecretRefs(entry);
  if(!refs.size)return [];
  // A fresh install inherits nothing: residue grants from a previous
  // incarnation are cleared at save time and must not suppress consent.
  const assumed=current?(grantedSecrets(entry.id) ?? manifestSecretRefs(current)):new Set();
  const fresh=[...refs].filter(name=>!assumed.has(name));
  if(!fresh.length)return [];
  let existing=null;
  try {existing=vaultClient?.secretNames?new Set(JSON.parse(vaultClient.secretNames())):null;}catch{}
  const missing=existing?fresh.filter(name=>!existing.has(name)):[];
  const grantable=fresh.filter(name=>!missing.includes(name));
  if(autoAllow())return vaultClient?.grantPluginSecrets?grantable:[];
  const {capabilities}=pluginCapabilities(entry);
  const lines=[
    translate('ui.tools.secret_request',{plugin:entry.name},
      `Plugin ${entry.name} (${entry.id}) requests access to these secrets from your credential vault:`),
    ...fresh.map(name=>'  !secret.'+name+(missing.includes(name)?' (not in vault yet)':'')),
    ...(capabilities.length?[translate('ui.tools.secret_capabilities',{capabilities:capabilities.map(capabilityLabel).join('; ')},'Declared capabilities: '+capabilities.map(capabilityLabel).join('; '))]:[]),
    translate('ui.tools.secret_ok_cancel',{},'OK: grant these secrets to this plugin. Cancel: install/update without secret access.'),
  ];
  if(!vaultClient?.grantPluginSecrets)
    lines.push(translate('ui.tools.secret_vault_unavailable',{},'The vault client is unavailable here, so no grant can be recorded now; grant later from plugin settings.'));
  if(!confirm(lines.join('\n')))return [];
  return vaultClient?.grantPluginSecrets?grantable:[];
}
function applySecretConsent(id,{grant=[],revoke=false}={}){
  try {if(revoke)vaultClient?.revokePluginSecrets?.(id);}catch(error){console.warn('[WASM Plugin] secret grant revoke failed:',error?.message);}
  try {if(grant.length)vaultClient?.grantPluginSecrets?.(id,JSON.stringify(grant));}
  catch(error){console.warn('[WASM Plugin] secret grant failed; references stay unresolved:',error?.message);}
}
// Code/source changed under an existing id: sandbox-off and secret grants
// were consented for the old code, so re-confirm. Declining restores the
// sandbox / revokes secret grants instead of blocking the update.
const manifestTrustFields=row=>JSON.stringify([row?.workspaceLaunchDefaults,row?.workspaceStorageDefaults,
  row?.workspaceGuestNetwork,row?.workspaceNativeNetwork,row?.workspaceFileExchange,row?.workspaceReadOnlyFiles,row?.headless,row?.tools,
  row?.canvas,row?.canvasSelector]);
function confirmUpdateTrust(entry,current,changed){
  const result={sandbox:current?.sandbox!==false,revokeSecrets:false};
  if(!current||!changed)return result;
  if(current.sandbox===false){
    // Auto shows no card, so it must not silently retain same-origin
    // trust for new code: a sandbox-off plugin can write the
    // stranger-domain grant list itself. Restore the sandbox on a
    // code-changing update; the user can turn it off again in settings.
    if(autoAllow())result.sandbox=true;
    else result.sandbox=!confirm(translate('ui.tools.sandbox_update_confirm',{plugin:entry.name},
      `Plugin ${entry.name} was updated and its sandbox is OFF (same-origin access to this site's data). OK: keep the sandbox off for the new code. Cancel: restore the sandbox.`));
  }
  const grants=grantedSecrets(entry.id) ?? manifestSecretRefs(current);
  if(grants.size){
    if(autoAllow())result.revokeSecrets=false;
    else result.revokeSecrets=!confirm(translate('ui.tools.secret_retain_confirm',{plugin:entry.name,secrets:[...grants].join(', ')},
      `Plugin ${entry.name} was updated and holds grants for: ${[...grants].join(', ')}. OK: keep these secret grants for the new code. Cancel: revoke them.`));
  }
  return result;
}

const filePath = {type:'string',maxLength:1024};
export const editorPackage = {
  id:builtinId, name:'ui.editor.title', version:'2.0.0', revision:'builtin:2.0.0', builtin:true,
  manifestVersion:2, componentWorld,
  view:new URL('editor.html',document.baseURI).href, enabled:true,
  tools:[{
    name:'open', description:'Open a plain-text workspace file in the right-hand editor.',
    inputSchema:{type:'object',properties:{path:filePath},required:['path'],additionalProperties:false},
    outputSchema:{type:'object',properties:{path:filePath},required:['path'],additionalProperties:false},
  }],
};

const record = properties => ({
  type:'object', properties, required:Object.keys(properties), additionalProperties:false,
});
const point = record({x:{type:'number'},y:{type:'number'}});
const sent = record({sent:{type:'boolean'}});
const canvasTools = [
  {name:'canvas_snapshot', description:'Take a JPEG preview of the canvas. Use normalized coordinates from 0 to 1 for subsequent actions.',
    inputSchema:record({}), outputSchema:record({
      width:{type:'integer'},height:{type:'integer'},base64:{type:'string',maxLength:32000},
    })},
  {name:'canvas_click',description:'Click on the canvas at normalized x and y coordinates from 0 to 1.',
    inputSchema:point,outputSchema:sent},
  {name:'canvas_drag',description:'Drag between two normalized locations on the canvas.',
    inputSchema:record({from:point,to:point}),outputSchema:sent},
  {name:'canvas_scroll',description:'Send horizontal x and vertical y wheel deltas in pixels at the canvas center.',
    inputSchema:point,outputSchema:sent},
  {name:'canvas_type',description:'Type text into the focused canvas UI. Literal characters are typed; {enter} {tab} {escape} {backspace} and chords like {ctrl+a} send named keys.',
    inputSchema:record({text:{type:'string',maxLength:512}}),outputSchema:sent},
];

function webUrl(value, base, separate = true) {
  if (!bounded(value,2048)) throw invalid();
  let url;
  try { url = base ? new URL(value,base) : new URL(value); } catch { throw invalid(); }
  if (url.username || url.password || url.hash || !['http:','https:'].includes(url.protocol)) throw invalid();
  if (separate && url.origin === location.origin) throw Error('ui.tools.separate_origin');
  return url;
}

function schema(value, depth = 0) {
  if (!object(value) || depth >= 8) throw invalid();
  const {type} = value;
  switch (type) {
    case 'object': {
      const properties = value.properties ?? {};
      const required = value.required ?? [];
      if (!object(properties) || Object.keys(properties).length > 32 || !Array.isArray(required) ||
          required.some(name => !Object.hasOwn(properties,name))) throw invalid();
      return {type,properties:Object.fromEntries(Object.entries(properties).map(([name,child])=>{
        if (!/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(name) || ['constructor','prototype','__proto__'].includes(name)) throw invalid();
        return [name,schema(child,depth+1)];
      })),required:[...new Set(required)],additionalProperties:false};
    }
    case 'array':
      return {type,items:schema(value.items,depth+1),maxItems:integerLimit(value.maxItems,512)};
    case 'string': {
      const maxLength=value.maxLength === undefined ? 32768 : integerLimit(value.maxLength,24 * 1024 * 1024);
      if(value.enum===undefined)return {type,maxLength};
      if(!Array.isArray(value.enum) || !value.enum.length ||
          value.enum.some(item=>typeof item!=='string' || item.length>maxLength))throw invalid();
      return {type,maxLength,enum:[...new Set(value.enum)]};
    }
    case 'integer':
    case 'number':
    case 'boolean':
    case 'null':
      return {type};
    default: throw invalid();
  }
}

function integerLimit(value, max) {
  if (value === undefined) return max;
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw invalid();
  return value;
}

export function checkValue(rule,value) {
  if (rule.oneOf) return rule.oneOf.some(alternative=>checkValue(alternative,value));
  switch (rule.type) {
    case 'object':
      return object(value) && rule.required.every(key=>Object.hasOwn(value,key)) &&
        Object.entries(value).every(([key,item])=>Object.hasOwn(rule.properties,key) && checkValue(rule.properties[key],item));
    case 'array':
      return Array.isArray(value) && value.length <= rule.maxItems &&
        (!rule.uniqueItems || new Set(value).size === value.length) &&
        (rule.prefixItems
          ? value.length === rule.prefixItems.length && value.every((item,index)=>checkValue(rule.prefixItems[index],item))
          : value.every(item=>checkValue(rule.items,item)));
    case 'string': return typeof value === 'string' && value.length <= rule.maxLength &&
      (!rule.enum || rule.enum.includes(value));
    case 'integer': return Number.isSafeInteger(value);
    case 'number': return Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: return false;
  }
}

function manifest(value, source, allowLegacy = false, workspaceManifest = null) {
  if (value?.manifestVersion === 1 && value.runtime) {
    if (!['core','wasi','component','extism'].includes(value.runtime.type)) throw Error('ui.tools.runtime_unsupported');
    if (!identifier(value.id) || ['plugin',builtinId].includes(value.id) || !bounded(value.name,80) ||
        !bounded(value.version,40) || !/^\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?$/i.test(value.version)) throw invalid();
    const resolveEntry = entry => {
      if (source || /^https?:\/\//i.test(entry)) {
        const url = webUrl(entry,source,false);
        if (source && url.origin !== new URL(source).origin) throw invalid();
        return url.href;
      }
      if (!bounded(entry,256) || !/^[\w.-]+\.wasm$/i.test(entry)) throw invalid();
      return entry;
    };
    return {manifestVersion:1,id:value.id,name:value.name,version:value.version,
      ...binaryManifest(value,resolveEntry,identifier,invalid)};
  }
  const legacy = allowLegacy && value?.manifestVersion === 1;
  const canvas = !legacy && value?.canvas === true;
  const bridge = value?.bridge;
  // Canvas tools may coexist with the javascript bridge on a workspace
  // package: the agent then operates the plugin's own canvas interface by
  // sight (snapshot/click/drag/scroll) in addition to its named js_* tools.
  // Remote-view packages keep the old either/or shape.
  if (bridge !== undefined && (legacy || bridge !== 'javascript' ||
      (canvas && !workspaceManifest))) throw invalid();
  const canvasSelector = value?.canvasSelector;
  if (canvasSelector !== undefined &&
      (!canvas || bridge !== 'javascript' || !workspaceManifest ||
       !bounded(canvasSelector,256))) throw invalid();
  const workspaceLaunchDefaults=value?.workspaceLaunchDefaults;
  if(workspaceLaunchDefaults!==undefined && (!workspaceManifest || bridge!=='javascript' ||
      !object(workspaceLaunchDefaults) || JSON.stringify(workspaceLaunchDefaults).length>8192)) throw invalid();
  const workspaceGuestNetwork=value?.workspaceGuestNetwork;
  const workspaceNativeNetwork=value?.workspaceNativeNetwork;
  for(const flag of [workspaceGuestNetwork,workspaceNativeNetwork])
    if(flag!==undefined && (flag!==true || !workspaceManifest || bridge!=='javascript')) throw invalid();
  // Internal scheme bindings are not declared or suggested by the
  // manifest: the user defines them in an independent per-plugin setting
  // (not the launch JSON), and the broker matches non-http(s) requests
  // against those settings. Any legacy internalSchemes/proxySchemes field
  // in an old manifest is ignored, never seeded.
  const workspaceReadOnlyFiles=value?.workspaceReadOnlyFiles;
  if(workspaceReadOnlyFiles!==undefined && (workspaceReadOnlyFiles!==true || !workspaceLaunchDefaults ||
      legacy || !workspaceManifest || bridge!=='javascript'))throw invalid();
  const workspaceFileExchange=value?.workspaceFileExchange;
  if(workspaceFileExchange!==undefined && (workspaceFileExchange!==true || !workspaceManifest || bridge!=='javascript')) throw invalid();
  if (value?.headless !== undefined &&
      (value.headless !== true || bridge !== 'javascript' || !workspaceManifest)) throw invalid();
  if ((!legacy && (value?.manifestVersion !== 2 || value.componentWorld !== componentWorld)) ||
      !identifier(value.id) || value.id === builtinId ||
      !bounded(value.name,80) || !bounded(value.version,40) || !/^\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?$/i.test(value.version) ||
      !Array.isArray(value.tools) || (!canvas && !value.tools.length) || value.tools.length > 16) throw invalid();
  let view;
  let workspaceResources;
  let workspaceMethods;
  let workspaceStartupError;
  let workspaceStorage;
  let workspaceStorageDefaults;
  let viewFallback;
  if (workspaceManifest) {
    if (legacy || !isWorkspaceManifest(workspaceManifest) || !bounded(value.view,1024)) throw invalid();
    const [path]=value.view.split('?');
    if (!/^(?:[\w.-]+\/)*[\w.-]+\.html?$/i.test(path) ||
        path.split('/').some(part=>part==='.' || part==='..') || value.view.includes('#')) throw invalid();
    view=value.view;
    if(value.workspaceStorage!==undefined) {
      if(value.workspaceStorage!=='vault') throw invalid();
      workspaceStorage=value.workspaceStorage;
    }
    if(value.workspaceStorageDefaults!==undefined) {
      if(workspaceStorage!=='vault' || !object(value.workspaceStorageDefaults) || JSON.stringify(value.workspaceStorageDefaults).length>8192 || Object.entries(value.workspaceStorageDefaults).some(([key,val])=>!bounded(key,1024)||typeof val!=='string')) throw invalid();
      workspaceStorageDefaults=value.workspaceStorageDefaults;
    }
    if(value.viewFallback!==undefined) {
      if(!bounded(value.viewFallback,1024) || value.viewFallback.split('?')[0]!==path || value.viewFallback.includes('#')) throw invalid();
      viewFallback=value.viewFallback;
    }
    if(value.workspaceMethods!==undefined) {
      if(bridge!=='javascript' || !object(value.workspaceMethods) ||
          JSON.stringify(value.workspaceMethods).length>8192 ||
          Object.keys(value.workspaceMethods).length!==value.tools.length ||
          value.tools.some(tool=>!Object.hasOwn(value.workspaceMethods,tool?.name))) throw invalid();
      workspaceMethods=value.workspaceMethods;
    }
    if(value.workspaceStartupError!==undefined) {
      if(bridge!=='javascript' || !bounded(value.workspaceStartupError,512)) throw invalid();
      workspaceStartupError=value.workspaceStartupError;
    }
    if(value.workspaceResources!==undefined) {
      if(!object(value.workspaceResources) || Object.keys(value.workspaceResources).length>128) throw invalid();
      workspaceResources=Object.fromEntries(Object.entries(value.workspaceResources).map(([url,path])=>{
        if(!bounded(path,1024) || !/^(?:[\w.-]+\/)*[\w.-]+$/.test(path) ||
            path.split('/').some(part=>part==='.' || part==='..') ||
            !/^https?:\/\//i.test(url) || webUrl(url,undefined,false).href!==url) throw invalid();
        return [url,path];
      }));
    }
  } else {
    const url=webUrl(value.view,source);
    if (source && url.origin !== new URL(source).origin) throw invalid();
    view=url.href;
  }
  const names = new Set(legacy ? [] : canvasTools.map(tool=>tool.name));
  const tools = value.tools.map(tool=>{
    if (!identifier(tool?.name) || names.has(tool.name) || (bridge && !tool.name.startsWith('js_')) || !bounded(tool.description,300) ||
        tool.inputSchema?.type !== 'object') throw invalid();
    names.add(tool.name);
    return {name:tool.name,description:tool.description,inputSchema:schema(tool.inputSchema),
      outputSchema:schema(tool.outputSchema)};
  });
  if(workspaceFileExchange && !['js_file_put','js_file_get'].every(name=>names.has(name)))throw invalid();
  return {manifestVersion:value.manifestVersion,id:value.id,name:value.name,version:value.version,
    view,tools,canvas,bridge,headless:value.headless,componentWorld:legacy?undefined:componentWorld,
    ...(canvas && bridge==='javascript' ? {canvasSelector:canvasSelector ?? 'canvas'} : {}),
    ...(workspaceManifest ? {workspaceManifest,workspaceResources,workspaceMethods,workspaceStartupError,workspaceStorage,workspaceStorageDefaults,workspaceLaunchDefaults,workspaceFileExchange,workspaceReadOnlyFiles,workspaceGuestNetwork,workspaceNativeNetwork,viewFallback} : {})};
}

export function packages() {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? '[]');
    return [editorPackage,...saved.slice(0,8).flatMap(value=>{
      try {
        const source = value.source ? webUrl(value.source,undefined,false).href : null;
        if (!bounded(value.revision,64)) return [];
        const entry=manifest(value,source,true,value.workspaceManifest);
        if(entry.workspaceManifest && !/^[a-f0-9]{64}$/.test(value.workspaceIntegrity ?? '')) return [];
        const artifact = value.artifact;
        if (entry.runtime && !/^[a-f0-9-]{36}$/.test(artifact ?? '')) return [];
        return [{...entry,artifact,packageBytes:Number.isSafeInteger(value.packageBytes)?value.packageBytes:null,revision:value.revision,source,workspaceIntegrity:value.workspaceIntegrity,
          workspaceDownload:value.workspaceDownload===true && isWorkspaceDownload(entry.workspaceManifest),
          sandbox:entry.workspaceManifest ? value.sandbox!==false : true,
          enabled:value.enabled===true}];
      } catch { return []; }
    })];
  } catch { return [editorPackage]; }
}

// Proxy routing reads the live registry through this provider (avoids an
// import cycle with proxy-scheme.js).
setProxyPackagesProvider(()=>packages().filter(row=>isEnabledPlugin(row)));

export function watchPackages(listener) {
  const refresh = () => listener(packages());
  addEventListener(event,refresh);
  addEventListener('storage',refresh);
  return ()=>{removeEventListener(event,refresh);removeEventListener('storage',refresh);};
}

function write(rows) {
  localStorage.setItem(key,JSON.stringify(rows.filter(row=>!row.builtin)));
  dispatchEvent(new Event(event));
}

async function readManifest(response) {
  const reader = response.body?.getReader();
  if (!reader) throw invalid();
  const decoder = new TextDecoder('utf-8',{fatal:true});
  let body = '', count = 0;
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      count += step.value.byteLength;
      if (count > limit) throw invalid();
      body += decoder.decode(step.value,{stream:true});
    }
    return JSON.parse(body+decoder.decode());
  } finally { await reader.cancel().catch(()=>{}); }
}

async function validateView(entry,revision,signal,payload) {
  const frame=document.createElement('iframe');
  frame.hidden=true;
  if(!payload)frame.sandbox='allow-scripts';
  frame.referrerPolicy='no-referrer';
  frame.allow="cross-origin-isolated; camera 'none'; microphone 'none'; geolocation 'none'; payment 'none'";
  const url=new URL(payload?workspaceFrameUrl(entry):entry.view);
  if(!payload) url.searchParams.set('wasm-agent-revision',revision);
  const candidate={...entry,revision};
  let connection;
  let blobUrl=null,guardNavigation;
  // The validation frame is torn down afterwards; its mount channels
  // (network/proxy ports) must unregister with it, or a stale proxy frame
  // registration would swallow later routed requests.
  const mountAbort=new AbortController();
  const mountSignal=inheritTraceSignal(AbortSignal.any([signal,mountAbort.signal]),signal);
  try {
    await new Promise((resolve,reject)=>{
      let settled=false;
      const finish=error=>{
        if(settled)return;
        settled=true;
        clearTimeout(timer);
        signal.removeEventListener('abort',abort);
        error?reject(error):resolve();
      };
      const abort=()=>finish(Error('ui.tools.cancelled'));
      let ready=false, mounted=!payload, mounting=false, loads=0;
      const finishReady=()=>{if(ready && mounted)finish();};
      const timer=setTimeout(()=>finish(Error(payload?'Plugin startup timed out before the bridge became ready':'ui.tools.protocol')),payload?120000:10000);
      signal.addEventListener('abort',abort,{once:true});
      connection=connectToolFrame({frame:{current:frame},pkg:candidate,expectedOrigin:payload?location.origin:undefined,locale:'en',onDirty:()=>{},
        onReady:value=>{ready=value;finishReady();},onError:message=>finish(Error(message)),editorRequest:()=>{throw invalid();}});
      frame.addEventListener('load',()=>{
        if(payload && !frame.src.startsWith('blob:')) return;
        // A second load means the frame navigated away from its initial
        // document (self-navigation exfiltration); terminate validation.
        if(++loads>1){finish(Error('Plugin frame navigated away from its package document'));return;}
        connection.navigation();
        if(payload && !mounting) {
          mounting=true;
          mountWorkspacePlugin(frame,{...payload,validation:true},mountSignal,entry.workspaceStorage==='vault' ? {
            state:entry.workspaceStorageDefaults || {},save:()=>{},signal,
          } : undefined,entry.workspaceLaunchDefaults,
          pluginSchemeSettings(entry,{seed:false}).length?{pkg:{...entry,revision,workspaceNativeNetwork:false,workspaceGuestNetwork:false},signal:mountSignal}:undefined)
            .then(result=>{
              if(pluginSchemeSettings(entry,{seed:false}).length && !result?.proxyHandler)
                throw Error('Plugin settings bind an internal scheme but the plugin did not register an HTTP request handler (wasmAgentProxy.onFetch)');
              mounted=true;finishReady();
            },finish);
        }
      });
      if(payload) {
        guardNavigation=event=>{
          if(event.source===frame.contentWindow && event.origin===location.origin &&
             event.data?.type==='wasm-agent-plugin-guard-navigated')finish(Error('Plugin frame navigated away from its package document'));
        };
        addEventListener('message',guardNavigation);
        pluginFrameBlobUrl(signal).then(blob=>{blobUrl=blob;frame.src=blob;},finish);
      } else {
        frame.src=url.href;
      }
      document.body.append(frame);
      if(signal.aborted)abort();
    });
  } finally { if(guardNavigation)removeEventListener('message',guardNavigation); mountAbort.abort(); connection?.close(); frame.remove(); if(blobUrl)URL.revokeObjectURL(blobUrl); }
}

export async function installPackage({url,file,binary,resolveBinary,workspaceManifest,update,signal,onProgress}) {
  signal = signal ? inheritTraceSignal(AbortSignal.any([signal,AbortSignal.timeout(1200000)]),signal) : AbortSignal.timeout(1200000);
  onProgress?.({phase:'manifest'});
  let value, source = null;
  if (file) {
    if (file.size > limit) throw invalid();
    value = JSON.parse(await file.text());
  } else {
    source = webUrl(url,undefined,false).href;
    const response = await fetchPlugin(source,{signal});
    if (!response.ok) throw invalid();
    const finalUrl = webUrl(response.url,undefined,false);
    if (new URL(source).protocol === 'https:' && finalUrl.protocol !== 'https:') throw invalid();
    source = finalUrl.href;
    value = await readManifest(response);
  }
  const download=!workspaceManifest && !value?.runtime && (Object.hasOwn(value,'workspaceAssets') || Object.hasOwn(value,'workspaceArchives'));
  const entry = manifest(value,source,false,value?.runtime || /^https?:\/\//i.test(value?.view)?null:workspaceManifest ||
    (download ? '/workspace/download/manifest.json' : null));
  if (binary && !entry.runtime) throw invalid();
  const revision = crypto.randomUUID();
  const artifact = entry.runtime ? revision : undefined;
  // Installing over an installed id replaces the package (e.g. switching
  // a local-llm model variant: same id, different manifest). That is a
  // code swap for a trusted id, so it always cards -- even under Auto,
  // instead of failing as a duplicate or
  // silently overwriting. Declining keeps the installed package.
  let replaceConfirmed = false;
  function checkRegistry() {
    const rows = packages();
    const current = rows.find(row=>row.id===entry.id);
    if (update && (!current || entry.id !== update || (source && source !== current.source))) throw invalid();
    if (!update && current && !replaceConfirmed) {
      if (!confirm(translate('ui.tools.replace_confirm', {plugin: entry.name, id: entry.id},
        `Plugin ${entry.name} (${entry.id}) is already installed. OK: replace it with this package (settings and grants are kept; secret changes still card separately). Cancel: keep the installed package.`)))
        throw Error('ui.tools.duplicate');
      replaceConfirmed = true;
    }
    if (!current && rows.length >= 9) throw Error('ui.tools.limit');
    return {rows,current};
  }
  const initial = checkRegistry();
  const grantSecrets=confirmSecretGrant(entry,initial.current);
  let downloaded;
  try {
    if (artifact) {
      if (!/^https?:\/\//i.test(entry.runtime.entry)) {
        binary ??= await resolveBinary?.(entry.runtime.entry);
        if (!binary || binary.name !== entry.runtime.entry) throw invalid();
      } else if (binary) throw invalid();
      const bytes = await downloadBinary(entry,binary,signal);
      await runBinary(entry,bytes.slice(0),null,signal);
      entry.packageBytes=bytes.byteLength;
      await saveBinary(artifact,bytes);
    } else if(entry.workspaceManifest) {
      if(download) {
        downloaded=await downloadWorkspacePlugin(value,source,signal,onProgress);
        entry.workspaceManifest=downloaded;
      }
      onProgress?.({phase:'verify'});
      const payload=await readWorkspacePlugin(entry,signal);
      onProgress?.({phase:'startup'});
      await validateView(entry,revision,signal,payload);
      entry.packageBytes=payload.files.reduce((sum,item)=>sum+item.file.size,0);
      entry.workspaceIntegrity=payload.integrity;
    } else await validateView(entry,revision,signal);
    onProgress?.({phase:'save'});
    signal.throwIfAborted();
    const {rows,current} = checkRegistry();
    if (current?.revision !== initial.current?.revision) throw Error('ui.tools.busy');
    const changed=!!current && (entry.workspaceIntegrity!==current.workspaceIntegrity ||
      entry.integrity?.sha256!==current.integrity?.sha256 || entry.view!==current.view ||
      manifestTrustFields(entry)!==manifestTrustFields(current) ||
      (source && current.source && source!==current.source));
    const trust=confirmUpdateTrust(entry,current,changed);
    if(!current){
      // Fresh install: removal deletes settings, so anything still stored
      // under this id is residue from a previous incarnation (removed
      // while the vault was locked/unbound, or by an older version).
      // Clear it before registering; updates keep their settings.
      const errors=clearPluginData(entry.id,{deferVaultErrors:true});
      if(errors.length)
        throw Error('Plugin install aborted: stale data cleanup failed: '+
          errors.map(error=>error?.message||error).join('; '));
    }
    const saved = {...entry,source,artifact,workspaceDownload:Boolean(downloaded ||
      current?.workspaceDownload && current.workspaceManifest===entry.workspaceManifest),enabled:current?.enabled ?? true,sandbox:trust.sandbox,revision};
    write([...rows.filter(row=>row.id!==entry.id),saved]);
    applySecretConsent(entry.id,{grant:grantSecrets,revoke:trust.revokeSecrets});
    forgetBinaryState(current?.revision);
    if (current?.artifact) await removeBinary(current.artifact).catch(()=>{});
    if (current?.workspaceDownload && current.workspaceManifest!==entry.workspaceManifest)
      await removeWorkspaceDownload(current.workspaceManifest).catch(()=>{});
    return saved;
  } catch(error) {
    if (artifact) await removeBinary(artifact).catch(()=>{});
    if (downloaded) await removeWorkspaceDownload(downloaded).catch(()=>{});
    throw error;
  }
}

export async function changePackage(id, enabled) {
  const rows = packages();
  const current = rows.find(row=>row.id===id && !row.builtin);
  if (!current) throw invalid();
  if (enabled === null) {
    forgetBinaryState(current.revision);
    write(rows.filter(row=>row.id!==id));
    // Removal deletes everything per-plugin: network/clipboard grants,
    // vault state + saved launch JSON + secret grants, the cached binary
    // and the downloaded package folder, so a later plugin reusing this
    // id inherits nothing. Other plugins and global settings are keyed
    // separately and untouched. Attempt every step; surface failures
    // instead of silently leaving residue behind.
    const errors=clearPluginData(id);
    if (current.artifact) await removeBinary(current.artifact).catch(error=>{
      if (error.name !== 'NotFoundError') errors.push(error);
    });
    // Downloaded packages live under wasm-plugin-downloads/<uuid>/; delete
    // by path shape as well as the flag, in case the flag was lost.
    if (current.workspaceDownload || isWorkspaceDownload(current.workspaceManifest))
      await removeWorkspaceDownload(current.workspaceManifest).catch(error=>{
        if (error.name !== 'NotFoundError') errors.push(error);
      });
    if (errors.length)
      throw Error('Plugin removed, but cleanup was incomplete: '+
        errors.map(error=>error?.message||error).join('; '));
  } else { forgetBinaryState(current.revision); write(rows.map(row=>row===current?{...row,enabled,revision:crypto.randomUUID()}:row)); }
}

export function setPackageSandbox(id, sandbox) {
  const rows=packages();
  const current=rows.find(row=>row.id===id && !row.builtin);
  if(!current?.workspaceManifest || typeof sandbox!=='boolean')throw invalid();
  if(current.sandbox===sandbox)return;
  write(rows.map(row=>row===current?{...row,sandbox,revision:crypto.randomUUID()}:row));
}

// Replace only a workspace plugin's manifest, retaining its existing resources.
// Validate both the current package snapshot and every asset pinned by the new
// manifest before publishing a new registry revision.
export async function updateWorkspaceManifest(id,value,signal) {
  signal=signal ? inheritTraceSignal(AbortSignal.any([signal,AbortSignal.timeout(1200000)]),signal) : AbortSignal.timeout(1200000);
  const current=packages().find(row=>row.id===id && !row.builtin);
  if(!current?.workspaceManifest || current.runtime || value?.id!==id) throw invalid();
  if(Array.isArray(value.workspaceArchives) && value.workspaceArchives.length)
    throw Error('Manifest assets differ from the installed package');
  const entry=manifest(value,null,false,current.workspaceManifest);
  const payload=await readWorkspacePlugin({...entry,workspaceIntegrity:current.workspaceIntegrity},signal);
  if(Array.isArray(value.workspaceAssets)) {
    const byPath=new Map(payload.files.filter(row=>!row.path.startsWith('__wasm_agent_bridge__/')).map(row=>[row.path,row.file]));
    if(value.workspaceAssets.length!==byPath.size) throw Error('Manifest assets differ from the installed package');
    const seen=new Set();
    for(const asset of value.workspaceAssets) {
      if(!object(asset) || typeof asset.path!=='string' || !/^[a-f0-9]{64}$/.test(asset.sha256 || '') || seen.has(asset.path) || !byPath.has(asset.path))
        throw Error('Manifest update requires matching pinned workspace assets');
      seen.add(asset.path);
      const bytes=await byPath.get(asset.path).arrayBuffer();
      const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
      if(hash!==asset.sha256) throw Error('Workspace asset SHA-256 mismatch: '+asset.path);
    }
  }
  const grantSecrets=confirmSecretGrant(entry,current);
  const revision=crypto.randomUUID();
  await validateView(entry,revision,signal,payload);
  signal.throwIfAborted();
  const rows=packages();
  if(rows.find(row=>row.id===id)?.revision!==current.revision) throw Error('ui.tools.busy');
  const folder=current.workspaceManifest.slice(0,current.workspaceManifest.lastIndexOf('/'));
  const filename=current.workspaceManifest.slice(current.workspaceManifest.lastIndexOf('/')+1);
  const handle=await (await workspaceDirectory(folder)).getFileHandle(filename);
  const writable=await handle.createWritable();
  try {await writable.write(JSON.stringify(value));await writable.close();}
  catch(error){await writable.abort().catch(()=>{});throw error;}
  const trust=confirmUpdateTrust(entry,current,
    manifestTrustFields(entry)!==manifestTrustFields(current) || entry.view!==current.view);
  const saved={...entry,source:current.source,workspaceIntegrity:payload.integrity,packageBytes:payload.files.reduce((sum,item)=>sum+item.file.size,0),workspaceDownload:current.workspaceDownload,enabled:current.enabled,sandbox:trust.sandbox,revision};
  write(rows.map(row=>row.id===id?saved:row));
  applySecretConsent(id,{grant:grantSecrets,revoke:trust.revokeSecrets});
  forgetBinaryState(current.revision);
  return saved;
}

export async function installPackageSource(source,options={}) {
  if (!source.startsWith('/workspace/')) return installPackage({...options,url:source});
  const file=await workspaceFile(source);
  if(file.size>limit) throw invalid();
  const value=JSON.parse(await file.text());
  const folder=source.slice(0,source.lastIndexOf('/')+1);
  if(!value?.runtime && isWorkspaceManifest(source) && (Array.isArray(value?.workspaceAssets) || Array.isArray(value?.workspaceArchives))) {
    const manifestPath=manifest(value,null,false,source).view.split('?')[0];
    const hasEntry=await workspaceFile(folder+manifestPath).then(()=>true,error=>{
      if(error.name==='NotFoundError') return false;
      throw error;
    });
    if(!hasEntry) return installPackage({...options,file});
  }
  return installPackage({...options,workspaceManifest:source,file,
    resolveBinary:name=>workspaceFile(folder+name)});
}

export function pluginOperations(rows=packages()) {
  return rows.filter(isEnabledPlugin).flatMap(pkg=>[...pkg.tools,...(pkg.canvas?canvasTools:[])].map(tool=>({
    tool,pkg,name:prefix+pkg.id+'__'+tool.name,
  })));
}

export const isSupportedPlugin = row => row.manifestVersion === 2 || ['core','wasi','component','extism'].includes(row.runtime?.type);
export const isEnabledPlugin = row => row.enabled && isSupportedPlugin(row);

// Declarative compatibility only. Neither grants permissions nor runs code.
export function compatibility(pkg, operation, {background=false, revision, grants=[], bytes=pkg?.packageBytes}={}) {
  const result=(status,reason)=>({status,reason,revision:pkg?.revision});
  if(!pkg)return result('unknown','missing');
  if(revision && revision!==pkg.revision)return result('unknown','revision-changed');
  if(!pkg.enabled)return result('unsupported','disabled');
  if(!isSupportedPlugin(pkg))return result('unsupported','runtime');
  if(![...pkg.tools,...(pkg.canvas?canvasTools:[])].some(tool=>tool.name===operation))return result('unsupported','operation');
  if(background){
    const restriction=pkg.builtin?'builtin':pkg.workspaceReadOnlyFiles?'workspace-read-only-files':pkg.workspaceGuestNetwork?'guest-network':
      pkg.workspaceNativeNetwork?'native-network':pluginSchemeSettings(pkg).length?'proxy-scheme':pkg.workspaceFileExchange?'file-exchange':
      pkg.workspaceManifest && pkg.sandbox===false?'sandbox-off':null;
    if(restriction)return result('foreground_only',restriction);
    if(pkg.runtime || pkg.workspaceManifest){
      if(!Number.isSafeInteger(bytes)||bytes<0)return result('unknown','size');
      if(bytes>(pkg.runtime?8:24)*1024*1024)return result('foreground_only','size');
    }
  }
  if([...manifestSecretRefs(pkg)].some(name=>!grants.includes(name)))return result('requires_consent','secret');
  if(pkg.workspaceGuestNetwork || pkg.workspaceNativeNetwork || pluginSchemeSettings(pkg).length)return result('requires_consent','destination');
  return result('available',null);
}
function describeOperation(pkg,tool){
  const grants=[...(grantedSecrets(pkg.id)??[])];
  return {operation:tool.name,foreground:compatibility(pkg,tool.name,{grants}),
    background:compatibility(pkg,tool.name,{background:true,grants}),
    fileDirections:pkg.workspaceFileExchange?['to_plugin','to_workspace']:[],
    destinations:pkg.workspaceGuestNetwork||pkg.workspaceNativeNetwork||pluginSchemeSettings(pkg).length?'runtime_consent':[],
    outputBytes:resultLimit,cancellation:'host_abort',sideEffects:'unknown'};
}
function requireCompatible(pkg,tool,options){
  const check=compatibility(pkg,tool,{background:true,grants:[...(grantedSecrets(pkg?.id)??[])],...options});
  if(check.status!=='available')throw Error((check.reason==='size'?'BG_PLUGIN_TOO_LARGE':'BG_PLUGIN_UNAVAILABLE')+': '+check.reason+' '+(pkg?.id??''));
}
globalThis.wasmAgentPluginPreflight=specs=>specs.map(spec=>{
  const [id,tool]=spec.split(':');
  const pkg=packages().find(row=>row.id===id);
  // Older installations have no cached byte count. Resolve only size during packing.
  if(compatibility(pkg,tool,{background:true}).reason!=='size'||pkg?.packageBytes!=null)requireCompatible(pkg,tool);
  return pkg.revision;
});

function connectedTools(){
  if(!vaultClient)return [];
  try{return connectorBroker(vaultClient).list();}catch{return [];}
}
const managementTools = [
  {name:'wasm_ui_plugin__catalog',revision:'builtin:plugin-management:1',
    description:'List installed plugins before installing or updating.',
    input_schema:record({})},
  {name:'wasm_ui_plugin__inspect',revision:'builtin:plugin-management:1',
    description:'Inspect a workspace artifact, a /workspace/directory/ (trailing slash), or an HTTP(S) URL for WASM Plugin and browser UI evidence. Returns evidence and limitations without executing it.',
    input_schema:record({source:{type:'string',maxLength:2048}})},
  {name:'wasm_ui_plugin__install',revision:'builtin:plugin-management:1',
    description:'Install a manifest URL or /workspace/path.json. For an inspected WASM pass its original URL or /workspace/path.wasm, id and profile="extism" (also exportName) or profile="wasi-command". Verify the documented operation after installation.',
    input_schema:{type:'object',properties:{source:{type:'string',maxLength:2048},profile:{type:'string',maxLength:32},exportName:{type:'string',maxLength:24},id:{type:'string',maxLength:24},description:{type:'string',maxLength:300}},required:['source'],additionalProperties:false}},
  {name:'wasm_ui_plugin__update',revision:'builtin:plugin-management:1',
    description:'Update an installed workspace plugin from an absolute /workspace/ manifest path or HTTP(S) URL. Remounts the plugin; live state may reset.',
    input_schema:record({id:{type:'string',maxLength:24},source:{type:'string',maxLength:2048}})},
  ...[
    ['send_file','Send a local workspace file to a plugin. Use /workspace/path or the relative path returned by file_info.'],
    ['receive_file','Save a plugin file to a new local workspace path. Use /workspace/path or a workspace-relative path.'],
  ].map(([operation,description])=>({
    name:'wasm_ui_plugin__'+operation,description,revision:'builtin:plugin-management:1',
    input_schema:record({id:{type:'string',maxLength:24},path:filePath,name:{type:'string',maxLength:255}}),
  })),
  ...[
    ['save','Save explicitly listed dependencies or build products from a staged guest directory to a project cache in browser storage.'],
    ['restore','Restore files from a project cache into a fresh, isolated guest directory.'],
  ].map(([verb,description])=>({
    name:'wasm_ui_plugin__'+verb+'_project_cache',description,revision:'builtin:plugin-management:1',
    input_schema:record({
      id:{type:'string',maxLength:24}, project:{type:'string',maxLength:64},
      paths:{type:'array',maxItems:32,items:{type:'string',maxLength:512}},
      ...(verb==='save'?{directory:{type:'string',maxLength:255}}:{}),
    }),
  })),
  {name:'wasm_ui_plugin__stage_workspace',revision:'builtin:plugin-management:1',
    description:'Stage files from a workspace folder into a fresh Linux directory. Paths are relative to root. An empty list enumerates visible files in a named subdirectory. Verified content is reused in this mount.',
    input_schema:record({id:{type:'string',maxLength:24},root:filePath,paths:{type:'array',maxItems:32,items:{type:'string',maxLength:512}}})},
  ...[
    ['pull','Pull changed guest files and report guest deletions without deleting local files.'],
    ['push','Push changed workspace files into the existing guest directory.'],
  ].map(([verb,summary])=>({
    name:'wasm_ui_plugin__'+verb+'_workspace',revision:'builtin:plugin-management:1',
    description:summary+' Use the directory and baseline returned by stage_workspace. Pass empty hash for a new file. Conflicts are reported and preserved.',
    input_schema:record({id:{type:'string',maxLength:24},root:filePath,directory:{type:'string',maxLength:255},
      files:{type:'array',maxItems:32,items:record({path:{type:'string',maxLength:512},hash:{type:'string',maxLength:64}})}}),
  })),
  ...[
    ['describe','Check each operation before scheduling. Reports compatibility, required consent, limits and tool schemas. Recheck after updates. Missing plugins require a trusted user-approved source.'],
    ['stop','Disable an installed plugin and cancel its current call. It can be enabled again in Settings.'],
    ['uninstall','Remove an installed plugin from the registry and delete its local binary.'],
  ].map(([operation,description])=>({name:'wasm_ui_plugin__'+operation,description,
    revision:'builtin:plugin-management:1',input_schema:record({id:{type:'string',maxLength:24}})})),
];

let handler,releaseScope;
const childLifetimes=new Map();
function endChild(id) {
  childLifetimes.get(id)?.abort();
  childLifetimes.delete(id);
  releaseScope?.(id);
}
export function bindToolHost(dispatch,release) {
  handler=dispatch;releaseScope=release;
  return ()=>{if(handler===dispatch){
    for(const id of childLifetimes.keys())endChild(id);
    handler=undefined;releaseScope=undefined;
  }};
}

globalThis.wasmAgentUiTools = async (source,signal,activeFolder,hostTrace) => {
  if(hostTrace!==undefined)bindTraceSignal(signal,hostTrace);
  const request = JSON.parse(source);
  const scope=pluginScope(request.childSession);
  if(request.action==='release'){
    if(!scope)throw invalid();
    endChild(scope);
    return '{}';
  }
  if(scope && (request.action!=='call' || request.name?.startsWith('wasm_ui_plugin__') || request.name?.startsWith('wasm_ui_text_editor__') || !request.name?.startsWith('wasm_ui_')))
    throw Error('ui.tools.unavailable');
  if(scope){
    if(!handler)throw Error('ui.tools.unavailable');
    if(!childLifetimes.has(scope)){
      if(childLifetimes.size>=32)throw Error('ui.tools.busy');
      childLifetimes.set(scope,new AbortController());
    }
    // Bind queued and active calls to the host-issued lifetime.
    signal=inheritTraceSignal(AbortSignal.any([signal,childLifetimes.get(scope).signal]),signal);
  }
  if(request.action==='preflight')return JSON.stringify(globalThis.wasmAgentPluginPreflight(request.specs));
  if (request.action === 'list') {
    return JSON.stringify(handler?[...connectedTools(),...managementTools,...pluginOperations().map(({tool,pkg,name})=>({
      name,description:tool.description,compatibility:describeOperation(pkg,tool),revision:pkg.revision,input_schema:tool.inputSchema,
    }))]:[]);
  }
  // A queued transfer must never resume against a replacement vault.
  const bound=handler;
  const dispatch=(entry,args)=>{
    signal.throwIfAborted();
    if(!bound || handler!==bound)throw Error('ui.tools.unavailable');
    return bound(entry,args,signal,scope);
  };
  const connector=connectedTools().find(tool=>tool.name===request.name&&tool.revision===request.revision);
  if(request.action==='call'&&connector&&handler){
    if(!checkValue(connector.input_schema,request.arguments))throw invalid();
    signal.throwIfAborted();
    return connectorBroker(vaultClient).call(connector.name,connector.revision,request.arguments,signal);
  }
  const management = managementTools.find(tool=>tool.name===request.name && tool.revision===request.revision);
  if (request.action === 'call' && management && handler) {
    if (!checkValue(management.input_schema, request.arguments)) throw invalid();
    if (signal.aborted) throw Error('ui.tools.cancelled');
    if(management.name.endsWith('__catalog')) return JSON.stringify({
      installed:packages().map(pkg=>({id:pkg.id,name:pkg.name,version:pkg.version,enabled:isEnabledPlugin(pkg),internalSchemes:pluginSchemeSettings(pkg)})),
    });
    if (['wasm_ui_plugin__save_project_cache','wasm_ui_plugin__restore_project_cache'].includes(management.name)) {
      const {id,project,paths,directory}=request.arguments;
      if(!paths.length||new Set(paths).size!==paths.length)throw invalid();
      paths.forEach(path=>path.split('/').forEach(checkExchangeName));
      const pkg=packages().find(row=>row.id===id&&isEnabledPlugin(row)&&row.workspaceFileExchange);
      const save=management.name.endsWith('__save_project_cache');
      const needed=save?['js_workspace_snapshot']:['js_workspace_has','js_workspace_restore'];
      if(!pkg||needed.some(name=>!pkg.tools.some(tool=>tool.name===name)))throw Error('ui.tools.unavailable');
      return navigator.locks.request('wasm-agent-file-exchange:'+id,{signal},async()=>{
        const root=await projectCacheRoot(id,project,save);
        const call=(method,args)=>{
          signal.throwIfAborted();
          const tool=pkg.tools.find(row=>row.name===method);
          if(!checkValue(tool.inputSchema,args))throw invalid();
          return dispatch({pkg,tool},args);
        };
        const now=Date.now();
        const read=path=>readProjectCacheFile(root,path,now);
        if(!save){
          // Fail early if any entry is expired or absent. Starting a partial
          // restore wastes guest work and can hide which dependency is missing.
          const cached=new Map(await Promise.all(paths.map(async path=>[path,await read(path)])));
          return JSON.stringify(await stagePluginWorkspace(call,path=>cached.get(path),paths,signal));
        }
        const files=await Promise.all(paths.map(async path=>{
          try{return {path,hash:await workspaceDigest(await read(path))};}
          catch(error){if(error.name==='NotFoundError')return {path,hash:''};throw error;}
        }));
        const local=path=>({
          async digest(){
            try{return await workspaceDigest(await read(path));}
            catch(error){if(error.name==='NotFoundError')return '';throw error;}
          },
          async write(blob,expected,signal){
            const file=await projectCacheFile(root,path)(true);
            const writer=await file.createWritable({mode:'exclusive'});
            try{
              signal.throwIfAborted();
              await writer.write(blob);
              signal.throwIfAborted();
              await writer.close();
              return true;
            } finally{await writer.abort().catch(()=>{});}
          },
        });
        return JSON.stringify(await pullPluginWorkspace(call,local,directory,files,signal));
      });
    }
    if (['wasm_ui_plugin__stage_workspace','wasm_ui_plugin__pull_workspace','wasm_ui_plugin__push_workspace'].includes(management.name)) {
      const {id,root,paths,directory,files}=request.arguments;
      const pkg=packages().find(row=>row.id===id && isEnabledPlugin(row) && row.workspaceFileExchange);
      const pull=management.name.endsWith('__pull_workspace');
      const push=management.name.endsWith('__push_workspace');
      const methods=pull?['js_workspace_snapshot']:['js_workspace_has',push?'js_workspace_apply':'js_workspace_restore'];
      if(!pkg || !methods.every(name=>pkg.tools.some(tool=>tool.name===name)))
        throw Error('ui.tools.unavailable');
      const call=(method,args)=>{
        signal.throwIfAborted();
        const tool=pkg.tools.find(row=>row.name===method);
        if(!checkValue(tool.inputSchema,args))throw invalid();
        return dispatch({pkg,tool},args);
      };
      const prefix=(root.startsWith('/')?root:'/workspace/'+root).replace(/\/?$/, '/');
      const rootHandle=await workspaceDirectory(prefix==='/workspace/'?prefix:prefix.slice(0,-1),activeFolder);
      return navigator.locks.request('wasm-agent-file-exchange:'+id,{signal},async()=>{
        const read=path=>workspaceFile(prefix+path,activeFolder);
        if(!pull&&!push){
          if(!paths.length&&prefix==='/workspace/')throw invalid();
          const selected=paths.length?paths:await listWorkspaceExchangePaths(rootHandle,signal);
          return JSON.stringify(await stagePluginWorkspace(call,read,selected,signal));
        }
        const seen=new Set();
        for(const {path,hash} of files) {
          path.split('/').forEach(checkExchangeName);
          if(seen.has(path)||(hash!==''&&!/^[a-f0-9]{64}$/.test(hash)))throw invalid();
          seen.add(path);
        }
        if(push)return JSON.stringify(await pushPluginWorkspace(call,read,directory,files,signal));
        const local=path=>{
          const parts=path.split('/');
          const name=parts.pop();
          const handle=async create=>{
            let parent=rootHandle;
            for(const part of parts) parent=await parent.getDirectoryHandle(part,{create});
            return parent.getFileHandle(name,{create});
          };
          const digest=async()=>{
            try{return await workspaceDigest(await (await handle(false)).getFile());}
            catch(error){if(error.name==='NotFoundError')return '';throw error;}
          };
          return {digest,async write(blob,expected,signal){
            if(await digest()!==expected)return false;
            const file=await handle(expected==='');
            const writer=await file.createWritable({mode:'exclusive'});
            try {
              const current=await file.getFile();
              if(expected===''?current.size!==0:await workspaceDigest(current)!==expected)return false;
              await writer.write(blob);
              signal.throwIfAborted();
              await writer.close();
              return true;
            } finally { await writer.abort().catch(()=>{}); }
          }};
        };
        return JSON.stringify(await pullPluginWorkspace(call,local,directory,files,signal));
      });
    }
    if (['wasm_ui_plugin__send_file','wasm_ui_plugin__receive_file'].includes(management.name)) {
      const {id,path:inputPath,name}=request.arguments;
      const path=inputPath.startsWith('/') ? inputPath : '/workspace/'+inputPath;
      const pkg=packages().find(row=>row.id===id && isEnabledPlugin(row) && row.workspaceFileExchange);
      if(!pkg)throw Error('ui.tools.unavailable');
      checkExchangeName(name);
      return navigator.locks.request('wasm-agent-file-exchange:'+id,{signal},async()=>{
      const call=(method,args)=>{
        signal.throwIfAborted();
        const tool=pkg.tools.find(row=>row.name===method);
        if(!checkValue(tool.inputSchema,args))throw invalid();
        return dispatch({pkg,tool},args);
      };
      if(management.name.endsWith('__send_file')) {
        const file=await workspaceFile(path,activeFolder).catch(async error=>{
          if(error.name!=='NotFoundError')throw error;
          const legacyPath=path.slice(1);
          const legacy=await workspaceFile('/workspace/'+legacyPath,activeFolder).catch(error=>{
            if(error.name!=='NotFoundError' && error.name!=='TypeMismatchError')throw error;
            return null;
          });
          if(legacy)throw Error(`Workspace file not found: ${path}. The legacy file exists. Retry with path "${legacyPath}".`);
          throw Error(`Workspace file not found: ${path}. Use list_dir or file_info to confirm the workspace path.`);
        });
        return JSON.stringify(await sendPluginFile(call,name,file));
      }
      const filename=path.slice(path.lastIndexOf('/')+1);
      checkExchangeName(filename);
      const dir=await workspaceDirectory(path.slice(0,Math.max('/workspace/'.length,path.lastIndexOf('/'))),activeFolder);
      if(await dir.getFileHandle(filename).then(()=>true,error=>{
        if(error.name!=='NotFoundError')throw error;
        return false;
      }))throw Error('ui.tools.file_exists');
      const bytes=await receivePluginFile(call,name);
      signal.throwIfAborted();
      const file=await dir.getFileHandle(filename,{create:true});
      const writer=await file.createWritable();
      try {await writer.write(bytes);signal.throwIfAborted();await writer.close();}
      catch(error){await writer.abort().catch(()=>{});throw error;}
      return JSON.stringify({path,bytes:bytes.size});
      });
    }
    if (['wasm_ui_plugin__describe','wasm_ui_plugin__stop','wasm_ui_plugin__uninstall'].includes(management.name)) {
      const pkg = packages().find(row=>row.id===request.arguments.id);
      if (!pkg) throw Error('ui.tools.unavailable');
      if (management.name.endsWith('__describe')) return JSON.stringify({
        id:pkg.id,version:pkg.version,enabled:isEnabledPlugin(pkg),
        runtime:pkg.runtime?.type ?? 'web-component',interface:pkg.interface ?? pkg.componentWorld,
        permissions:pkg.permissions ?? (pkg.builtin ? {workspace:'editor'} : {}),
        revision:pkg.revision,operations:[...pkg.tools,...(pkg.canvas?canvasTools:[])].map(tool=>describeOperation(pkg,tool)),
        capabilities:pluginCapabilities(pkg).capabilities,
        secretReferences:pluginCapabilities(pkg).secrets,
        sandbox:pkg.workspaceManifest?pkg.sandbox!==false:undefined,
        limits:pkg.limits,fileExchange:pkg.workspaceFileExchange,internalSchemes:pluginSchemeSettings(pkg),tools:[...pkg.tools,...(pkg.canvas?canvasTools:[])],
      });
      await changePackage(pkg.id,management.name.endsWith('__uninstall')?null:false);
      return JSON.stringify({id:pkg.id,enabled:false});
    }
    const source = request.arguments.source;
    if(management.name.endsWith('__update')) {
      if (!source.startsWith('/workspace/')) {
        if (!/^https?:\/\//i.test(source)) throw invalid();
        const entry=await installPackageSource(source,{signal,update:request.arguments.id});
        return JSON.stringify({updated:true,id:entry.id,version:entry.version});
      }
      const value=JSON.parse(await (await workspaceFile(source)).text());
      let entry;
      try {entry=await updateWorkspaceManifest(request.arguments.id,value,signal);}
      catch(error) {
        if(!(Array.isArray(value.workspaceAssets)||Array.isArray(value.workspaceArchives)) || !/^(Manifest assets differ from the installed package|Manifest update requires matching pinned workspace assets|Workspace asset SHA-256 mismatch:|Missing mapped package resource:)/.test(error?.message || '')) throw error;
        entry=await installPackage({file:await workspaceFile(source),signal,update:request.arguments.id});
      }
      return JSON.stringify({updated:true,id:entry.id,version:entry.version});
    }
    if (management.name.endsWith('__inspect')) return JSON.stringify(await inspectPlugin(source,signal,manifest));
    if (request.arguments.profile !== undefined) {
      const {profile,exportName,id,description} = request.arguments;
      if (!['extism','wasi-command'].includes(profile) || (profile==='extism' && !identifier(exportName)) || !identifier(id) || ['plugin',builtinId].includes(id))
        throw Error('Direct WASM installation requires profile extism or wasi-command, a valid id, and for extism a documented exportName');
      const bytes = /^https?:\/\//i.test(source) ? await fetchBytes(source,signal) : new Uint8Array(await (await workspaceFile(source)).arrayBuffer());
      if (bytes.length > maxPluginBytes || !WebAssembly.validate(bytes)) throw Error('Invalid or unsupported WASM binary');
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
      const binaryName = 'plugin.wasm';
      const value = {manifestVersion:1,id,name:id,version:'1.0.0',runtime:{type:profile==='extism'?'extism':'wasi',entry:binaryName},
        interface:profile==='extism'?{profile,export:exportName,description:description || `Extism ${exportName} operation.`}
          :{profile,name:'run',description:description || 'Run this WASI Preview 1 command.'},integrity:{sha256:hash}};
      const entry = await installPackage({file:new File([JSON.stringify(value)],'plugin.json',{type:'application/json'}),
        binary:new File([bytes],binaryName,{type:'application/wasm'}),signal});
      return JSON.stringify({installed:true,id:entry.id,version:entry.version,runtime:entry.runtime.type,sha256:hash});
    }
    if (!/^https?:\/\//i.test(source) && !source.startsWith('/workspace/'))
      throw Error('Use an existing absolute /workspace/... manifest path or an HTTP(S) URL; a filename alone is not a manifest');
    const entry = await installPackageSource(source,{signal});
    return JSON.stringify({installed:true,id:entry.id,version:entry.version,runtime:entry.runtime?.type,view:entry.view,canvas:entry.canvas});
  }
  return runPluginRequest(scope, async()=>{
    const entry = pluginOperations().find(({name,pkg})=>name===request.name && pkg.revision===request.revision);
    if (request.action !== 'call' || !entry || !handler) throw Error('ui.tools.unavailable');
    if (!checkValue(entry.tool.inputSchema,request.arguments)) throw invalid();
    if (signal.aborted) throw Error('ui.tools.cancelled');
    // Multi-chunk imports and exports already own this outer lock. Ordinary
    // calls must wait for a complete transfer before inspecting guest files.
    const execute=()=>dispatch(entry,request.arguments);
    // Children cannot invoke transfer/management tools or interact with the
    // manual panel. Their per-instance dispatcher is already serialized.
    const result = !scope && entry.pkg.workspaceFileExchange
      ? await navigator.locks.request('wasm-agent-file-exchange:'+entry.pkg.id,{signal},execute)
      : await execute();
    signal.throwIfAborted();
    if(!pluginOperations().some(item=>item.name===request.name && item.pkg.revision===request.revision))throw Error('ui.tools.unavailable');
    if (entry.tool.name === 'canvas_snapshot' && (
      !/^\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(result?.base64) ||
      ![result?.width,result?.height].every(size=>Number.isInteger(size)&&size>0&&size<=640)
    )) throw Error('ui.tools.invalid_result');
    if (!checkValue(entry.tool.outputSchema,result)) throw Error('ui.tools.invalid_result');
    const json = JSON.stringify(result);
    if (new TextEncoder().encode(json).length > resultLimit) throw Error('ui.tools.invalid_result');
    return json;
  },signal);
};

// Background-ticket plugin provision: collect bundles for exactly the
// "pluginId:tool" specs a ticket grants.
// - Binary plugins (core/wasi/component/extism): bytes, worker-hosted.
// - View plugins (remote view/canvas, workspace-manifest packages): a
//   pkgJson snapshot the extension hosts in a hidden page speaking the
//   panel component protocol, so calls work with no app tab open.
//   Workspace packages carry their file snapshot (hash-verified against
//   workspaceIntegrity by readWorkspacePlugin), resolved launch config
//   and vault-storage state. Packages needing host channels the
//   extension cannot provide (guest/native network, file exchange,
//   same-origin sandbox-off trust, the builtin editor's workspace RPC)
//   are refused at schedule time with a specific reason, never silently.
// Bundles are hash-verified again custodian-side.
const b64encode = bytes => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  }
  return btoa(binary);
};
const sha256Text = async text => Array.from(
  new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))),
  byte => byte.toString(16).padStart(2, '0')).join('');
globalThis.wasmAgentBackgroundPlugins = async (specs=[],revisions=globalThis.wasmAgentPluginPreflight(specs)) => {
  const bundles = [];
  const seen = new Set();
  for (const [index,spec] of specs.entries()) {
    const [id, tool] = String(spec).split(':');
    const pkg = packages().find(row => row.id === id && isEnabledPlugin(row));
    const tools = pkg ? [...pkg.tools, ...(pkg.canvas ? canvasTools : [])] : [];
    if (!pkg || pkg.builtin || !tools.some(item => item.name === tool)) {
      throw Error('BG_PLUGIN_UNAVAILABLE: ' + spec);
    }
    const revision=revisions[index];
    if (!revision || revision!==pkg.revision) throw Error('BG_PLUGIN_UNAVAILABLE: revision-changed '+id);
    if (seen.has(id)) continue;
    seen.add(id);
    if (pkg.runtime) {
      const bytes = await binaryBytes(pkg);
      requireCompatible(pkg,tool,{bytes:bytes.length,revision});
      bundles.push({
        id, revision: pkg.revision, sha256: pkg.integrity.sha256,
        pkg: {runtime: pkg.runtime, interface: pkg.interface, tools: pkg.tools,
          integrity: pkg.integrity, limits: pkg.limits, permissions: pkg.permissions},
        bytesB64: b64encode(bytes),
      });
      continue;
    }
    requireCompatible(pkg,tool,{bytes:pkg.packageBytes??0,revision});
    let viewPkg;
    if (pkg.workspaceManifest) {
      const payload = await readWorkspacePlugin(pkg, AbortSignal.timeout(120000));
      let total = 0;
      const files = [];
      for (const {path, file} of payload.files) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        total += bytes.length;
        requireCompatible(pkg,tool,{bytes:total,revision});
        files.push({path, b64: b64encode(bytes)});
      }
      let launchConfig;
      if (pkg.workspaceLaunchDefaults) {
        if (!vaultClient?.resolvePluginLaunch) {
          throw Error('BG_PLUGIN_UNAVAILABLE: vault-locked ' + id);
        }
        launchConfig = JSON.parse(vaultClient.resolvePluginLaunch(id, JSON.stringify({
          ...pkg.workspaceLaunchDefaults,
          ...JSON.parse(vaultClient.pluginLaunch(id, false)),
        })));
      }
      let storageState;
      if (pkg.workspaceStorage === 'vault') {
        if (!vaultClient?.pluginState) {
          throw Error('BG_PLUGIN_UNAVAILABLE: vault-locked ' + id);
        }
        storageState = {...pkg.workspaceStorageDefaults,
          ...JSON.parse(vaultClient.pluginState(id))};
      }
      viewPkg = {tools, bridge: pkg.bridge, canvas: pkg.canvas === true,
        workspace: {entry: payload.entry, resources: payload.resources ?? {},
          // App-origin shell page: the extension hosts the frame from
          // there because Firefox forbids moz-extension principals from
          // loading the opaque-origin blob scripts package code runs as.
          shell: new URL('plugin-frame.html', document.baseURI).href,
          bridge: payload.bridge ?? null, files,
          launchConfig: launchConfig ?? null,
          storageState: storageState ?? null,
          hasStorage: pkg.workspaceStorage === 'vault'}};
    } else {
      viewPkg = {tools, bridge: pkg.bridge, canvas: pkg.canvas === true,
        view: pkg.view};
    }
    const pkgJson = JSON.stringify(viewPkg);
    if (pkgJson.length > 34 * 1024 * 1024) throw Error('BG_PLUGIN_TOO_LARGE: ' + id);
    bundles.push({kind: 'view', id, revision: pkg.revision,
      sha256: await sha256Text(pkgJson), pkgJson});
  }
  for(const bundle of bundles){
    if(!packages().some(pkg=>pkg.id===bundle.id && isEnabledPlugin(pkg) && pkg.revision===bundle.revision))
      throw Error('BG_PLUGIN_UNAVAILABLE: revision-changed '+bundle.id);
  }
  return bundles;
};
// The extension retains its sealed copy for the next unlock. Never persist
// the decoded handoff in page storage: plugin state can contain secrets.
const pendingPluginStates = new Map();
localStorage.removeItem('wasm-agent-plugin-bg-states-v1');
globalThis.wasmAgentApplyPluginStates = async (states, guards) => {
  for (const [id,state] of Object.entries(states ?? {})) {
    // Older jobs did not bind their state to a specific installation.
    if (guards?.[id]) pendingPluginStates.set(id,{state,guard:guards[id]});
  }
  const client=vaultClient;
  if (!client?.savePluginState) return;
  for (const [id, entry] of pendingPluginStates) {
    const installed=()=>packages().find(row=>row.id===id&&!row.builtin&&!readRemoved().includes(id));
    const current=()=>client===vaultClient && entry===pendingPluginStates.get(id) &&
      installed()?.revision===entry.guard.revision;
    try {
      await navigator.locks.request('wasm-agent-plugin:'+id,async()=>{
        if(current())await applyPluginState(client,installed(),entry.state,entry.guard,current);
        if(entry===pendingPluginStates.get(id))pendingPluginStates.delete(id);
      });
    } catch { /* locked vault: keep pending */ }
  }
};
