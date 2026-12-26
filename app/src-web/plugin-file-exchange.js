const chunkSize=12*1024;
const maxSize=16*1024*1024;
const projectCacheMaxAge=30*24*60*60*1000;

export function checkExchangeName(name) {
  if(typeof name!=='string'||!name.trim()||name.length>255||name==='.'||name==='..'||/[\\/\x00-\x1f]/.test(name))
    throw Error('ui.tools.invalid');
}

export async function sendPluginFile(call,name,file) {
  checkExchangeName(name);
  if(file.size>maxSize)throw Error('ui.tools.file_limit');
  for(let offset=0;offset<file.size||offset===0;offset+=chunkSize) {
    const bytes=new Uint8Array(await file.slice(offset,offset+chunkSize).arrayBuffer());
    const data=btoa(String.fromCharCode(...bytes));
    await call('js_file_put',{name,offset,data,eof:offset+bytes.length===file.size});
  }
  return {name,bytes:file.size};
}

export async function receivePluginFile(call,name) {
  checkExchangeName(name);
  const parts=[];
  let offset=0;
  for(;;) {
    const result=await call('js_file_get',{name,offset});
    if(typeof result?.eof!=='boolean'||typeof result?.data!=='string'||result.data.length>chunkSize*4/3)
      throw Error('ui.tools.invalid_result');
    const bytes=Uint8Array.from(atob(result.data),char=>char.charCodeAt(0));
    if((!bytes.length&&!result.eof)||offset+bytes.length>maxSize)throw Error('ui.tools.file_limit');
    parts.push(bytes);
    offset+=bytes.length;
    if(result.eof)return new Blob(parts);
  }
}

export async function stagePluginWorkspace(call, read, paths, signal) {
  if (!paths.length || paths.length > 32 || new Set(paths).size !== paths.length)
    throw Error('Select 1 to 32 distinct workspace files');
  let total = 0;
  let sent = 0;
  const files = [];
  for (const path of paths) {
    signal.throwIfAborted();
    const file = await read(path);
    total += file.size;
    if (file.size > maxSize || total > 32 * 1024 * 1024) throw Error('ui.tools.file_limit');
    const hash = await workspaceDigest(file);
    if ((await call('js_workspace_has', {hash})) !== true) {
      await sendPluginFile(call, 'workspace-' + hash, file);
      sent += file.size;
    }
    files.push({path, hash});
  }
  const restored = await call('js_workspace_restore', {files});
  return {...restored, baseline:files, transferredBytes: sent, totalBytes: total};
}

export async function workspaceDigest(file) {
  if (file.size > maxSize) throw Error('ui.tools.file_limit');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
  return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
}

export async function pullPluginWorkspace(call, local, directory, files, signal) {
  const seen = new Set();
  // Validate the entire selection before touching the guest or local files.
  for (const {path,hash} of files) {
    if (seen.has(path) || (hash !== '' && !/^[a-f0-9]{64}$/.test(hash)))
      throw Error('Invalid workspace baseline');
    seen.add(path);
  }
  const results = [];
  let transferredBytes = 0;
  for (const {path,hash} of files) {
    signal.throwIfAborted();
    const target = await local(path);
    const snapshot = await call('js_workspace_snapshot', {directory,path,base:hash});
    const current = await target.digest();
    if (snapshot.state === 'missing') {
      results.push({path,state:hash === '' && current === '' ? 'unchanged' : 'guest-deleted',hash});
      continue;
    }
    if (snapshot.state === 'unchanged') {
      results.push({path,state:current === hash ? 'unchanged' : 'local-changed',hash});
      continue;
    }
    if (snapshot.state === 'unavailable') {
      results.push({path,state:'unavailable',hash});
      continue;
    }
    if (snapshot.state !== 'changed' || !/^[a-f0-9]{64}$/.test(snapshot.hash) ||
        !Number.isSafeInteger(snapshot.size) || snapshot.size < 0 || snapshot.size > maxSize)
      throw Error('ui.tools.invalid_result');
    if (current === snapshot.hash) {
      results.push({path,state:'unchanged',hash:current});
      continue;
    }
    if (current !== hash) {
      results.push({path,state:'conflict',hash});
      continue;
    }
    if (transferredBytes + snapshot.size > 32*1024*1024)
      throw Error('Workspace transfer reached 32 MiB. Pull a smaller batch.');
    const blob = await receivePluginFile(call,snapshot.name);
    transferredBytes += blob.size;
    if (blob.size !== snapshot.size || await workspaceDigest(blob) !== snapshot.hash)
      throw Error('Guest snapshot changed during transfer');
    const saved = await target.write(blob,hash,signal);
    results.push({path,state:saved?'pulled':'conflict',hash:saved?snapshot.hash:hash});
  }
  return {results,transferredBytes};
}

export async function pushPluginWorkspace(call, read, directory, files, signal) {
  const results=[];
  let total=0,transferredBytes=0;
  for(const {path,hash:base} of files) {
    signal.throwIfAborted();
    let file;
    try{file=await read(path);}
    catch(error){
      if(error.name!=='NotFoundError')throw error;
      results.push({path,state:base===''?'unchanged':'local-deleted',hash:base});
      continue;
    }
    total+=file.size;
    if(total>32*1024*1024)throw Error('ui.tools.file_limit');
    const hash=await workspaceDigest(file);
    if(hash===base){
      results.push({path,state:'unchanged',hash});
      continue;
    }
    if(await call('js_workspace_has',{hash})!==true){
      await sendPluginFile(call,'workspace-'+hash,file);
      transferredBytes+=file.size;
    }
    const {state}=await call('js_workspace_apply',{directory,path,base,hash});
    results.push({path,state,hash:state==='conflict'?base:hash});
  }
  return {results,transferredBytes};
}

// Cache only the explicitly selected paths. The iframe has an opaque origin,
// so the host owns the durable files and the plugin keeps its sandbox.
export async function projectCacheRoot(plugin,project,create) {
  checkExchangeName(plugin);
  if(!/^[a-zA-Z0-9_-]{1,64}$/.test(project))throw Error('Invalid project cache name');
  let dir=await navigator.storage.getDirectory();
  for(const folder of ['wasm-agent','linux-cache',plugin,project])
    dir=await dir.getDirectoryHandle(folder,{create});
  return dir;
}

export function projectCacheFile(root,path) {
  const parts=path.split('/');
  parts.forEach(checkExchangeName);
  const name=parts.pop();
  return async create=>{
    let dir=root;
    for(const part of parts)dir=await dir.getDirectoryHandle(part,{create});
    return dir.getFileHandle(name,{create});
  };
}

export async function readProjectCacheFile(root,path,now) {
  const file=await (await projectCacheFile(root,path)(false)).getFile();
  if(now-file.lastModified>=projectCacheMaxAge){
    throw new DOMException('Project cache expired for '+path,'NotFoundError');
  }
  return file;
}

export async function listWorkspaceExchangePaths(root,signal) {
  const paths=[];
  let entries=0;
  async function visit(dir,prefix,depth){
    if(depth>16)throw Error('Workspace directory exceeds 16 levels');
    for await(const [name,entry] of dir.entries()){
      signal.throwIfAborted();
      if(++entries>1024)throw Error('Select specific paths for directories with more than 1024 entries');
      checkExchangeName(name);
      if(name.startsWith('.'))continue;
      const path=prefix+name;
      if(path.length>512)throw Error('Workspace path exceeds 512 characters');
      if(entry.kind==='directory')await visit(entry,path+'/',depth+1);
      else if(entry.kind==='file'){
        paths.push(path);
        if(paths.length>32)throw Error('Select specific paths for directories with more than 32 files');
      }
    }
  }
  await visit(root,'',1);
  return paths.sort();
}
