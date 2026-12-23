// Inspect artifacts without executing their code. Results describe observed evidence.
import {runBinary} from './plugin-binary.js';
import {fetchPlugin,maxPluginBytes as maxBytes,maxWorkspaceBytes} from './plugin-fetch.js';
import {inspectWebGraph} from './workspace-web-graph.js';

function workspaceParts(path, allowRoot = false) {
  if (typeof path !== 'string' || !path.startsWith('/workspace/')) throw Error('Invalid workspace path');
  const relative = path.slice('/workspace/'.length);
  if (!relative && allowRoot) return [];
  const parts = relative.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\\') || part.includes('\0'))) throw Error('Invalid workspace path');
  return parts;
}

export async function workspaceRoot(create=false, activeFolder=undefined) {
  if (activeFolder !== undefined) return activeFolder ?? sandboxWorkspaceRoot(create);
  const handle = await new Promise((resolve, reject) => {
    const request = indexedDB.open('wasm-agent', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('handles');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result, tx = db.transaction('handles', 'readonly');
      const get = tx.objectStore('handles').get('workspace');
      get.onsuccess = () => resolve(get.result || null);
      get.onerror = () => reject(get.error);
      tx.oncomplete = () => db.close();
    };
  });
  return handle ?? sandboxWorkspaceRoot(create);
}

async function sandboxWorkspaceRoot(create) {
  let dir = await navigator.storage.getDirectory();
  for (const name of ['wasm-agent', 'workspace']) dir = await dir.getDirectoryHandle(name,{create});
  return dir;
}

export async function workspaceDirectory(path, activeFolder) {
  let dir = await workspaceRoot(false, activeFolder);
  for (const part of workspaceParts(path, true)) dir = await dir.getDirectoryHandle(part);
  return dir;
}

export async function workspaceFile(path, activeFolder) {
  const parts = workspaceParts(path);
  let dir = await workspaceRoot(false, activeFolder);
  for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
  return (await dir.getFileHandle(parts.at(-1))).getFile();
}

// A package is confined to one selected directory. Do not follow paths supplied
// by its contents, and cap traversal before retaining unbounded file data.
export async function workspacePackageFiles(path, signal) {
  const root = await workspaceDirectory(path);
  const files = [];
  let total = 0;
  async function visit(dir, prefix, depth) {
    if (depth > 32) throw Error('Package directory nesting exceeds 32');
    for await (const [name, handle] of dir.entries()) {
      signal?.throwIfAborted();
      if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name)) throw Error('Invalid package file name');
      const relative = prefix ? `${prefix}/${name}` : name;
      if (handle.kind === 'directory') await visit(handle, relative, depth + 1);
      else if (handle.kind === 'file') {
        if (files.length >= 4096) throw Error('Package exceeds 4096 files');
        const file = await handle.getFile();
        total += file.size;
        if (file.size > maxWorkspaceBytes || total > maxWorkspaceBytes) throw Error('Package exceeds 2 GiB');
        files.push({path:relative,file});
      } else throw Error('Unsupported package entry');
    }
  }
  await visit(root,'',0);
  files.sort((a,b)=>a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return files;
}

export async function fetchBytes(url, signal, onProgress) {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw Error('An HTTP or HTTPS URL is required');
  const response = await fetchPlugin(parsed.href, {signal,onProgress});
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  const finalUrl = new URL(response.url);
  if (!['http:', 'https:'].includes(finalUrl.protocol) || (parsed.protocol === 'https:' && finalUrl.protocol !== 'https:')) throw Error('Unsafe download redirect');
  if (Number(response.headers.get('content-length')) > maxBytes) throw Error('Artifact exceeds 512 MiB');
  const reader = response.body?.getReader();
  if (!reader) throw Error('Response body unavailable');
  const chunks = []; let size = 0;
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) throw Error('Artifact exceeds 512 MiB');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  bytes.finalUrl = finalUrl.href;
  return bytes;
}

async function inspectWasm(bytes,signal) {
  if (bytes.length < 8 || ![0,97,115,109].every((v,i) => bytes[i] === v)) throw Error('Invalid WebAssembly header');
  const version = Array.from(bytes.slice(4,8));
  const kind = version.join(',') === '1,0,0,0' ? 'core-module' : version.join(',') === '13,0,1,0' ? 'component' : 'unknown';
  let imports, exports, valid;
  if (kind === 'core-module') {
    try {
      const module = await WebAssembly.compile(bytes);
      valid = true;
      imports = WebAssembly.Module.imports(module).slice(0,100);
      exports = WebAssembly.Module.exports(module).slice(0,100);
    } catch { valid = false; }
  }
  const wasiPreview1 = imports?.some(field=>field.module==='wasi_snapshot_preview1') &&
    exports?.some(field=>field.name==='_start' && field.kind==='function');
  let witFunctions, parserError;
  const byteLength=bytes.length;
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)), byte=>byte.toString(16).padStart(2,'0')).join('');
  if (kind==='component') {
    try {
      witFunctions=await runBinary({interface:{type:'inspect-component'},limits:{timeoutMs:10000}},
        bytes.buffer,null,signal);
    } catch(error) {
      signal.throwIfAborted();
      parserError=error.message;
    }
  }
  const extism = imports?.some(item=>item.module==='extism:host/env');
  return {kind, bytes:byteLength, sha256, valid, imports, exports, wasiPreview1,extism,witFunctions,parserError,
    conclusion:kind==='core-module'
      ? 'Core WASM needs a documented scalar ABI or a compatible WASI command manifest. Imports and exports alone do not establish a callable signature or UI.'
      : 'Inspect the discovered WIT signatures. Installation also checks imports, resource limits and instantiation.'};
}

function inspectWit(bytes) {
  const text = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  const requiredPackage = /\bpackage\s+wasm-agent:ui-plugin@1\.0\.0\s*;/.test(text);
  const pluginWorld = /\bworld\s+plugin\s*\{/.test(text);
  const toolExport = /\bexport\s+tool\s*;/.test(text);
  const invoke = /\binvoke\s*:\s*func\s*\(/.test(text);
  return {kind:'wit-source',requiredPackage,pluginWorld,toolExport,invoke,
    conclusion:'These are source-level indicators. Compare the complete signatures and verify the actual component and browser bindings.'};
}

function describeManifest(source,entry) {
  const secretReferences=[...new Set(JSON.stringify({
    launch:entry.workspaceLaunchDefaults,storage:entry.workspaceStorageDefaults,
  }).match(/!secret\.[A-Za-z0-9_-]{1,64}/g) ?? [])].map(ref=>ref.slice(8));
  return {source,kind:'manifest',manifestValid:true,runtime:entry.runtime?.type ?? 'web-component',
    world:entry.componentWorld,view:entry.view,canvas:entry.canvas,tools:entry.tools.map(t=>t.name),
    capabilities:{guestNetwork:!!entry.workspaceGuestNetwork,nativeNetwork:!!entry.workspaceNativeNetwork,
      fileExchange:!!entry.workspaceFileExchange,headless:!!entry.headless,
      vaultStorage:entry.workspaceStorage==='vault'},
    secretReferences,
    conclusion:entry.runtime?.type==='core'
      ? 'Manifest declares a scalar ABI. Installation checks the SHA-256, imports and exact export signature.'
      : entry.runtime?.type==='wasi'
        ? 'Manifest declares a WASI Preview 1 command. Installation checks integrity, permitted imports, bounded memory and _start.'
        : entry.runtime?.type==='component'
          ? 'Manifest maps a Component export. Installation checks integrity, the binary WIT signature and instantiation.'
        : 'Manifest validation passed. Verify the runtime handshake and UI after installation.'};
}

export async function inspectPlugin(source, signal, validateManifest) {
  if (typeof source !== 'string' || !source || source.length > 2048) throw Error('Provide a URL or workspace path');
  if (!/^https?:\/\//i.test(source)) {
    if (source.startsWith('/workspace/') && source.endsWith('/')) {
      const directory = source === '/workspace/' ? source : source.slice(0,-1);
      const files = await workspacePackageFiles(directory,signal);
      const names = files.map(({path})=>path);
      const web = await inspectWebGraph(files);
      return {source,kind:'workspace-directory',fileCount:files.length,
        bytes:files.reduce((sum,{file})=>sum+file.size,0),
        web,
        evidence:names.filter(name=>/\.(?:html?|m?js|css|wasm|wit|json)$/i.test(name)).slice(0,100),
        conclusion:'Files were enumerated without executing them. A directory listing does not establish installability or a supported bridge.'};
    }
    const file = await workspaceFile(source);
    if (file.size > maxBytes) throw Error('Artifact exceeds 512 MiB');
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (file.name.toLowerCase().endsWith('.wasm')) return {source, ...await inspectWasm(bytes,signal)};
    if (file.name.toLowerCase().endsWith('.wit')) return {source,...inspectWit(bytes)};
    if (file.name.toLowerCase().endsWith('.json')) {
      const value = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
      const entry = validateManifest(value, null, false,
        value?.runtime || /^https?:\/\//i.test(value?.view) ? null : source);
      return describeManifest(source,entry);
    }
    throw Error('Supported workspace artifacts are .wasm, .wit and plugin manifest .json files');
  }
  const url = new URL(source);
  if (url.hostname === 'github.com' && url.pathname.split('/')[3] === 'blob') {
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 5) throw Error('Invalid GitHub file URL');
    const raw = `https://raw.githubusercontent.com/${parts[0]}/${parts[1]}/${parts.slice(3).join('/')}`;
    return inspectPlugin(raw,signal,validateManifest);
  }
  if (url.hostname === 'github.com' && /^\/[\w.-]+\/[\w.-]+\/?$/.test(url.pathname)) {
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2 || !parts.slice(0,2).every(p=>/^[A-Za-z0-9_.-]+$/.test(p))) throw Error('Use a GitHub repository URL');
    const repo = `${parts[0]}/${parts[1].replace(/\.git$/, '')}`;
    const api = `https://api.github.com/repos/${repo}`;
    const metadata = JSON.parse(new TextDecoder().decode(await fetchBytes(api, signal)));
    const tree = JSON.parse(new TextDecoder().decode(await fetchBytes(`${api}/git/trees/${encodeURIComponent(metadata.default_branch)}?recursive=1`, signal)));
    const paths = (tree.tree || []).filter(x=>x.type==='blob').map(x=>x.path);
    const matches = paths.filter(p=>/(^|\/)(manifest\.json|wasm-agent-plugin\.json|[^/]+\.wit|[^/]+\.wasm|[^/]+\.html|trunk\.toml|cargo\.toml)$/i.test(p));
    return {source,kind:'github-repository',repository:repo,branch:metadata.default_branch,truncated:!!tree.truncated,
      evidence:matches.slice(0,100),conclusion:'File names are leads, not compatibility proof. Read WIT, manifests and web build instructions; a hosted manifest must pass validation and the UI handshake.'};
  }
  const bytes = await fetchBytes(url.href, signal);
  if ([0,97,115,109].every((v,i)=>bytes[i]===v)) return {source,...await inspectWasm(bytes,signal)};
  if (url.pathname.toLowerCase().endsWith('.wit')) return {source,...inspectWit(bytes)};
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return {source,kind:'archive',bytes:bytes.length,
    conclusion:'Archive downloaded. Direct archive inspection and installation are not supported; inspect its individual manifest and artifacts.'};
  const text = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(text)) return {source,kind:'html',bytes:bytes.length,
    conclusion:'HTML page downloaded. Inspect its published manifest, browser assets and available interface to establish compatibility.'};
  let value;
  try { value = JSON.parse(text); } catch { throw Error('Downloaded content is not a WASM binary, WIT file, supported manifest, HTML page or ZIP archive'); }
  const entry = validateManifest(value,bytes.finalUrl,false,
    (value?.workspaceAssets || value?.workspaceArchives) && !value?.runtime ? '/workspace/download/manifest.json' : null);
  return describeManifest(source,entry);
}
