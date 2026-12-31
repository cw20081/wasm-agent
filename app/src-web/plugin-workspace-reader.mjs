// Host only. Neither a manifest default, imported launch JSON, plugin state nor
// an agent-supplied path is approval. Never send directory or writable handles.
const prefix='/workspace/', denied=()=>Error('Workspace file not approved for this plugin launch');
const sessions=new WeakMap();
const validPath=p=>typeof p==='string' && p.startsWith(prefix) && p.length<=1024 &&
  p.slice(prefix.length).split('/').every(s=>s && s.length<=255 && !s.startsWith('.') && !/[\\\x00-\x1f\x7f]/.test(s));
export function workspaceFilePaths(value){
  const paths=new Set();
  function visit(node,depth){
    if(depth>32)throw Error('Plugin launch settings are too deeply nested');
    if(typeof node==='string' && node.startsWith(prefix)){
      if(!validPath(node))throw Error('Invalid workspace file path in launch settings');
      paths.add(node);
      if(paths.size>32)throw Error('Select no more than 32 workspace files');
    }else if(node && typeof node==='object')for(const v of Object.values(node))visit(v,depth+1);
  }
  visit(value,0);return [...paths].sort();
}
async function fileHandle(root,path){
  const names=path.slice(prefix.length).split('/');let dir=root;
  for(const name of names.slice(0,-1))dir=await dir.getDirectoryHandle(name);
  return dir.getFileHandle(names.at(-1));
}
// Capture immutable snapshots only after the owner confirms these exact paths.
// No file bytes enter the host JS heap.
export async function pinWorkspaceFiles(paths,root){
  if(paths.length>32 || !paths.every(validPath))throw denied();
  const files=new Map();
  for(const path of paths){
    const handle=await fileHandle(root,path);
    files.set(path,{handle,file:await handle.getFile()});
  }
  return {root,files};
}
export function revokeWorkspaceFiles(client,id){
  if(id===undefined)sessions.delete(client);else sessions.get(client)?.delete(id);
}
export function grantWorkspaceFiles(client,pkg,pinned){
  if(!pkg.workspaceReadOnlyFiles || !pkg.revision || !pinned.files.size)throw denied();
  const raw=client.pluginLaunch(pkg.id,false),paths=workspaceFilePaths(JSON.parse(raw));
  if(paths.length!==pinned.files.size || !paths.every(p=>pinned.files.has(p)))throw denied();
  if(!sessions.has(client))sessions.set(client,new Map());
  sessions.get(client).set(pkg.id,{...pinned,revision:pkg.revision,raw});
}
export function workspaceReader(client,pkg,signal,current,getRoot){
  if(!pkg.workspaceReadOnlyFiles || !client)return undefined;
  const grant=sessions.get(client)?.get(pkg.id);
  const check=path=>{
    if(signal.aborted || !grant || sessions.get(client)?.get(pkg.id)!==grant || grant.revision!==pkg.revision ||
      !grant.files.has(path) || !current() || client.pluginLaunch(pkg.id,false)!==grant.raw)throw denied();
  };
  return async path=>{
    check(path);const {handle,file}=grant.files.get(path),root=await getRoot();
    if(!await root.isSameEntry(grant.root))throw denied();
    const handleNow=await fileHandle(root,path);
    if(!await handleNow.isSameEntry(handle))throw denied();
    const now=await handleNow.getFile();
    if(now.size!==file.size || now.lastModified!==file.lastModified)throw denied();
    if(!await (await getRoot()).isSameEntry(grant.root))throw denied();
    check(path);return file; // Never return a substituted snapshot.
  };
}
