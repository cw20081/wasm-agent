// Host lifecycle: compare actual selected folder handles, not their names.
// A canceled picker or a re-selection of the same entry is not a change.
// If identity comparison fails, invalidate conservatively.
export async function workspaceTransition(client,select,isCurrent,onChanged,onLabel){
  const before=client.localWorkspaceFolder();
  const label=await select();
  if(!isCurrent() || !label)return false;
  const after=client.localWorkspaceFolder();
  let same=before===after;
  if(!same && before && after){
    try{same=await before.isSameEntry(after);}catch{}
  }
  if(!isCurrent())return false;
  if(!same){onChanged(label);return true;}
  onLabel(label);
  return false;
}


// Workspace restoration is optional during a fresh Vault unlock. The new
// Rust client starts in the sandbox; an inaccessible IndexedDB handle must
// not make otherwise valid chat credentials unusable (or revive stale grants).
export async function restoreWorkspaceBeforeExpose(client){
  try{
    const name=await client.restoreWorkspace(false);
    return {workspaceName:name,error:''};
  }catch{
    // Do not describe an old folder as a sandbox on restoration failure.
    // Currently restoreWorkspace only installs a handle after successful
    // access; this extra guard protects future changes to that contract.
    if(client.localWorkspaceFolder()!==null)await client.useSandbox();
    if(client.localWorkspaceFolder()!==null)throw Error('Workspace could not be reset safely');
    return {workspaceName:'ui.sandbox.05fdf304',error:'ui.workspace_restore_warning'};
  }
}
