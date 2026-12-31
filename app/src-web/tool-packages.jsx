import React,{useEffect,useLayoutEffect,useState} from 'react';
import {Button,FileButton,Group,Paper,Progress,Stack,Switch,Text,Textarea,TextInput} from '@mantine/core';
import {InfoHeading} from './info-tip.jsx';
import {workspaceFilePaths,pinWorkspaceFiles,grantWorkspaceFiles,revokeWorkspaceFiles} from './plugin-workspace-reader.mjs';
import {workspaceRoot} from './plugin-inspect.js';
import {PluginSchemeSettings} from './scheme-settings.jsx';
import {bindPluginVault,changePackage,installPackage,installPackageSource,isSupportedPlugin,packages,pluginCapabilities,secretReferences,watchPackages,updateWorkspaceManifest,setPackageSandbox} from './tool-registry.js';
import {clipboardGranted,networkGrants,revokeClipboardGrant,revokeNetworkGrant} from './plugin-network.js';
const runtimeLabels={core:'ui.tools.core',wasi:'ui.tools.wasi',component:'ui.tools.component'};

export function usePackages() {
  const [rows,setRows]=useState(packages);
  useEffect(()=>watchPackages(setRows),[]);
  return rows;
}

export function ToolPackages({tr,rows,client,onLaunchChange,runningIds=[],onForceClose}) {
  // Flush uninstall tombstones before any launch/state UI can read them.
  useLayoutEffect(()=>{bindPluginVault(client);},[client]);
  const [url,setUrl]=useState('');
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const [progress,setProgress]=useState(null);
  const importFiles=(files,update)=>{
    if (!files.length) return;
    const manifests=files.filter(file=>/\.json$/i.test(file.name));
    const binaries=files.filter(file=>/\.wasm$/i.test(file.name));
    perform(async onProgress=>{
      if (manifests.length!==1 || binaries.length>1 || manifests.length+binaries.length!==files.length)
        throw Error('ui.tools.invalid');
      const current=update && rows.find(row=>row.id===update);
      if(current?.workspaceManifest && !binaries.length) {
        const value=JSON.parse(await manifests[0].text());
        try {return await updateWorkspaceManifest(update,value);}
        catch(error) {
          if(!(Array.isArray(value.workspaceAssets)||Array.isArray(value.workspaceArchives)) || !/^(Manifest assets differ from the installed package|Manifest update requires matching pinned workspace assets|Workspace asset SHA-256 mismatch:|Missing mapped package resource:)/.test(error?.message || ''))throw error;
          return installPackage({file:manifests[0],update,onProgress});
        }
      }
      return installPackage({file:manifests[0],binary:binaries[0],update,onProgress});
    });
  };
  const perform=async action=>{
    setBusy(true);
    setNotice('');
    try {await action(setProgress);}
    catch(error){
      const message=error.message||'ui.tools.install_failed';
      const missing=/ui\.secrets\.missing: ([A-Za-z0-9_-]+)/.exec(message);
      setNotice(missing ? `${tr('ui.secrets.missing')} (${missing[1]})` : message);
    }
    finally{setBusy(false);setProgress(null);}
  };
  return <Stack gap="sm">
    <InfoHeading text={tr('ui.tools.examples_title')} hint={tr('ui.tools.description')}/>
    <Group gap="xs">
      {[['ui.tools.example_photocraft','https://raw.githubusercontent.com/cw20081/wasm-agent/main/examples/photocraft/manifest.json'],
        ['ui.tools.example_deckcraft','https://raw.githubusercontent.com/cw20081/wasm-agent/main/examples/deckcraft/manifest.json'],
        ['ui.tools.example_unkernel','https://raw.githubusercontent.com/cw20081/wasm-agent/main/examples/unkernel-workspace/manifest.json']]
        .map(([label,manifest])=><Button key={manifest} variant="default" size="compact-sm" disabled={busy} onClick={()=>setUrl(manifest)}>{tr(label)}</Button>)}
    </Group>
    <TextInput label={tr('ui.tools.manifest_url')} value={url} onChange={event=>setUrl(event.currentTarget.value)} />
    <Group gap="xs">
      <Button disabled={busy||!url.trim()} onClick={()=>perform(async onProgress=>{await installPackageSource(url.trim(),{onProgress});setUrl('');})}>{tr('ui.tools.install')}</Button>
      <FileButton multiple accept=".json,.wasm" disabled={busy} onChange={files=>importFiles(files)}>
        {props=><Button variant="default" disabled={busy} {...props}>{tr('ui.tools.import')}</Button>}
      </FileButton>
    </Group>
    {progress&&<Stack gap={4} role="status" aria-live="polite">
      <Text size="sm">{tr(`ui.tools.progress.${progress.phase}`)}{progress.name ? ` · ${progress.name}` : ''}{progress.count ? ` (${progress.completed}/${progress.count})` : ''}</Text>
      {progress.loaded>0&&<Text size="xs">{(progress.loaded/1048576).toFixed(1)} MiB{progress.total>0 ? ` / ${(progress.total/1048576).toFixed(1)} MiB` : ''}</Text>}
      <Progress value={progress.total>0 ? Math.min(100,100*progress.loaded/progress.total) : 100} animated={!(progress.total>0)} />
    </Stack>}
    {rows.map(row=><Paper key={row.id} withBorder radius="md" p="sm" data-plugin-block={row.id}><Stack gap="xs">
      <Group gap="xs">
        <Text fw={600}>{row.builtin?tr(row.name):row.name}</Text>
        <Text size="xs" c="dimmed">{row.version}</Text>
        <Text size="xs" c="dimmed">{row.componentWorld || tr(runtimeLabels[row.runtime?.type] ?? 'ui.tools.upgrade_required')}</Text>
        {runningIds.includes(row.id)&&<>
          <Text size="xs" c="green">{tr('ui.tools.running')}</Text>
          <Button size="compact-sm" variant="default" color="red" onClick={()=>onForceClose?.(row.id)}>{tr('ui.tools.force_close')}</Button>
        </>}
      </Group>
      {!row.builtin&&<>
        {row.view&&<Text size="xs" c="dimmed">{row.workspaceManifest || new URL(row.view).origin}</Text>}
        <CapabilitySummary row={row} tr={tr}/>
        {client&&<SecretGrants row={row} client={client} tr={tr}/>}
        <Group gap="xs">
          <Switch style={{flexShrink:0}} label={tr('ui.tools.enabled')} disabled={busy||!isSupportedPlugin(row)} checked={row.enabled&&isSupportedPlugin(row)} onChange={event=>{
            const checked=event.currentTarget.checked;
            perform(()=>changePackage(row.id,checked));
          }}/>
          {row.source||row.workspaceManifest&&!row.workspaceDownload?<Button variant="default" disabled={busy} onClick={()=>perform(onProgress=>installPackageSource(row.source||row.workspaceManifest,{update:row.id,onProgress}))}>{tr('ui.tools.update')}</Button>:
            <FileButton multiple accept=".json,.wasm" disabled={busy} onChange={files=>importFiles(files,row.id)}>
              {props=><Button variant="default" disabled={busy} {...props}>{tr('ui.tools.update')}</Button>}
            </FileButton>}
          {row.workspaceStorage==='vault'&&client&&<FileButton accept="application/json,.json" disabled={busy} onChange={file=>{if(!file)return;perform(async()=>{
            if(file.size>256*1024)throw Error('ui.tools.invalid');
            const value=JSON.parse(await file.text());
            if(!value || Array.isArray(value) || typeof value!=='object')throw Error('ui.tools.invalid');
            // A plugin manifest is not a plugin settings JSON document. Users
            // may select it here when updating an existing package; apply the
            // normal manifest update/install validation instead of treating its
            // numeric and array fields as storage values.
            if(value.manifestVersion !== undefined && Array.isArray(value.tools)) {
              if(value.id !== row.id) throw Error('Plugin manifest ID does not match the selected plugin');
              try {return await updateWorkspaceManifest(row.id,value);}
              catch(error) {
                if(!(Array.isArray(value.workspaceAssets)||Array.isArray(value.workspaceArchives)) || !/^(Manifest assets differ from the installed package|Manifest update requires matching pinned workspace assets|Workspace asset SHA-256 mismatch:|Missing mapped package resource:)/.test(error?.message || ''))throw error;
                return installPackage({file,update:row.id});
              }
            }
            const state=Object.fromEntries(Object.entries(value).map(([key,item])=>{
              if(!key || key.length>1024 || (typeof item!=='string' && (!item || typeof item!=='object')))throw Error('ui.tools.invalid');
              return [key,typeof item==='string'?item:JSON.stringify(item)];
            }));
            // Importing never grants secrets by itself; ask separately and
            // record consent only on an explicit OK.
            const refs=[...secretReferences(state)];
            client.importPluginState(row.id,JSON.stringify(state));
            if(refs.length && client.grantPluginSecrets &&
               confirm(tr('ui.tools.secret_import_confirm',{plugin:row.name,secrets:refs.join(', ')})))
              client.grantPluginSecrets(row.id,JSON.stringify(refs));
            setNotice('ui.tools.settings_imported_reopen');
          });}}>{props=><Button variant="default" disabled={busy} {...props}>{tr('ui.tools.import_settings_json')}</Button>}</FileButton>}
          <Button variant="subtle" disabled={busy} onClick={()=>{
            if(confirm(tr('ui.tools.remove_confirm',{plugin:row.name})))
              perform(()=>changePackage(row.id,null));
          }}>{tr('ui.tools.remove')}</Button>
        </Group>
        {row.workspaceManifest&&<Switch label={tr('ui.tools.sandbox')} checked={row.sandbox!==false} disabled={busy}
          description={tr(row.sandbox!==false?'ui.tools.sandbox_on_help':'ui.tools.sandbox_off_help')}
          onChange={event=>{const enabled=event.currentTarget.checked;perform(()=>setPackageSandbox(row.id,enabled));}}/>}
        {row.workspaceManifest&&<NetworkGrants id={row.id} tr={tr}/>}
        {row.workspaceManifest&&row.headless&&<PluginSchemeSettings key={'schemes-'+row.id} tr={tr} pkg={row}/>}
        {row.workspaceLaunchDefaults&&client&&<LaunchSettings key={row.revision} pkg={row} client={client}
          tr={tr} busy={busy} perform={perform} onSaved={()=>onLaunchChange?.(row.id)}/>}
      </>}
    </Stack></Paper>)}
    {notice&&<Text role="alert">{tr(notice)}</Text>}
  </Stack>;
}

function LaunchSettings({pkg,client,tr,busy,perform,onSaved}) {
  const [draft,setDraft]=useState(null);
  const load=()=>perform(()=>setDraft(JSON.stringify({
    ...pkg.workspaceLaunchDefaults,...JSON.parse(client.pluginLaunch(pkg.id,false)),
  },null,2)));
  if(draft===null)return <Button variant="default" disabled={busy} onClick={load}>{tr('ui.tools.launch_settings')}</Button>;
  return <Stack gap="xs">
    <Textarea label={tr('ui.tools.launch_settings')} description={tr('ui.tools.launch_settings_help')}
      value={draft} onChange={event=>setDraft(event.currentTarget.value)} autosize minRows={4} maxRows={16}
      spellCheck={false} styles={{input:{fontFamily:'monospace'}}}/>
    <Group gap="xs">
      <Button disabled={busy} onClick={()=>perform(async ()=>{
        const value=JSON.parse(draft);
        if(!value||Array.isArray(value)||typeof value!=='object')throw Error('ui.tools.invalid');
        // Only this user gesture pins the listed exact files, not merged or resolved secrets.
        const paths=pkg.workspaceReadOnlyFiles?workspaceFilePaths(value):[];
        let pinned;
        if(paths.length){
          if(!confirm(tr('ui.tools.workspace_file_confirm',{plugin:pkg.name,paths:paths.join('\n')})))return;
          pinned=await pinWorkspaceFiles(paths,await workspaceRoot(false,client.localWorkspaceFolder()));
          if(packages().find(row=>row.id===pkg.id)?.revision!==pkg.revision)throw Error('ui.tools.busy');
        }
        client.savePluginLaunch(pkg.id,JSON.stringify(value));
        revokeWorkspaceFiles(client,pkg.id);
        if(pinned)grantWorkspaceFiles(client,pkg,pinned);
        // Saving a config that references secrets is where the user grants
        // them; the broker resolves only granted names.
        const refs=[...secretReferences(value)];
        if(refs.length && client.grantPluginSecrets &&
           confirm(tr('ui.tools.secret_launch_confirm',{plugin:pkg.name,secrets:refs.join(', ')})))
          client.grantPluginSecrets(pkg.id,JSON.stringify(refs));
        onSaved();
        setDraft(null);
      })}>{tr('ui.tools.launch_save')}</Button>
      {pkg.workspaceReadOnlyFiles&&<Button variant="default" disabled={busy} onClick={()=>{revokeWorkspaceFiles(client,pkg.id);onSaved();setDraft(null);}}>{tr('ui.tools.workspace_file_revoke')}</Button>}
      <Button variant="default" onClick={()=>setDraft(JSON.stringify(pkg.workspaceLaunchDefaults,null,2))}>{tr('ui.tools.launch_defaults')}</Button>
    </Group>
  </Stack>;
}

function CapabilitySummary({row,tr}) {
  const {capabilities,secrets}=pluginCapabilities(row);
  if(!capabilities.length && row.sandbox!==false)return null;
  const labels=capabilities.map(cap=>tr('ui.tools.capability.'+cap));
  if(secrets.length)labels.push(secrets.map(name=>'!secret.'+name).join(', '));
  if(row.sandbox===false)labels.push(tr('ui.tools.capability.sandboxOff'));
  return <Text size="xs" c="dimmed">{tr('ui.tools.capabilities')}: {labels.join(' · ')}</Text>;
}

function SecretGrants({row,client,tr}) {
  const [grants,setGrants]=useState(null);
  useEffect(()=>{
    try {setGrants(client.pluginSecretGrants?JSON.parse(client.pluginSecretGrants(row.id)):[]);}
    catch{setGrants([]);}
  },[client,row.id,row.revision]);
  if(!grants?.length)return null;
  return <Group gap="xs"><Text size="xs">{tr('ui.tools.secret_grants')}: {grants.join(', ')}</Text>
    <Button size="compact-xs" variant="subtle" onClick={()=>{
      client.revokePluginSecrets?.(row.id);setGrants([]);
    }}>{tr('ui.tools.secret_revoke_all')}</Button></Group>;
}

function NetworkGrants({id,tr}) {
  const [grants,setGrants]=useState(()=>networkGrants(id));
  useEffect(()=>{const update=()=>setGrants(networkGrants(id));addEventListener('wasm-agent-network-grants',update);return()=>removeEventListener('wasm-agent-network-grants',update);},[id]);
  return <Stack gap={2}><InfoHeading text={tr('ui.tools.network_grants')} hint={tr('ui.tools.network_help')}/>{grants.map(origin=><Group key={origin} gap="xs"><Text size="xs">{origin}</Text><Button size="compact-xs" variant="subtle" onClick={()=>revokeNetworkGrant(id,origin)}>{tr('ui.tools.network_revoke')}</Button></Group>)}
    {clipboardGranted(id)&&<Group gap="xs"><Text size="xs">{tr('ui.tools.clipboard_grant')}</Text><Button size="compact-xs" variant="subtle" onClick={()=>revokeClipboardGrant(id)}>{tr('ui.tools.network_revoke')}</Button></Group>}</Stack>;
}
