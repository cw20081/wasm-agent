// Only the host RPC envelope contains the execution owner. Neither tool
// arguments, model names nor user-authored subagent labels select a runtime.
export function pluginScope(value) {
  if (value === undefined) return null; // ordinary foreground/manual service
  if(typeof value!=='string' || !/^s-[a-f0-9]{32}$/.test(value))
    throw Error('Invalid child plugin session');
  return value;
}
export const instanceKey=(identity,scope)=>scope ? JSON.stringify([scope,identity]) : identity;

// Synchronous reservation; never evict a live sibling or reuse its runtime
// on memory pressure. Revisions identify shared immutable code, not owners.
export function createPluginInstances({change=()=>{},dispose=()=>{},limit=32}={}) {
  const entries=new Map();
  function get(pkg,scope) {
    if(!scope || pkg.builtin || (pkg.workspaceManifest && pkg.sandbox===false))
      throw Error('A subagent requires a sandboxed plugin. Enable its sandbox or use it in the foreground.');
    const key=instanceKey(pkg.revision,scope);
    if(entries.has(key))return entries.get(key);
    if(entries.size>=limit)throw Error('ui.tools.busy');
    const entry={key,id:pkg.id,revision:pkg.revision,scope};
    entries.set(key,entry);
    change([...entries.values()]);
    return entry;
  }
  function remove(matches) {
    let changed=false;
    for(const [key,item] of entries)if(matches(item)){
      entries.delete(key);dispose(item);changed=true;
    }
    if(changed)change([...entries.values()]);
  }
  return {get,remove};
}
