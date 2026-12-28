import React,{useEffect,useState} from 'react';
import {Button,Group,Paper,Stack,Text,TextInput} from '@mantine/core';
import {networkGrants,revokeNetworkGrant} from './plugin-network.js';
import {registeredProxySchemes,selectProxyScheme,proxyGrants,revokeProxyGrant} from './proxy-scheme.js';
import {InfoHeading} from './info-tip.jsx';

// Network permissions. Internal scheme bindings themselves are defined in
// each plugin's own block (independent setting); here the user only picks
// the carrier when several plugins bind the same scheme and revokes
// per-plugin destination grants. Every plugin gets its own bordered block
// so it is obvious which options belong to whom.
export function NetworkSettings({tr,packages}){
  const [version,update]=useState(0),[value,setValue]=useState(''),[error,setError]=useState('');
  const [syncError,setSyncError]=useState(()=>globalThis.wasmAgentOriginGrantsSyncError?.()||'');
  useEffect(()=>{const refresh=()=>update(n=>n+1);
    const onSyncError=()=>setSyncError(globalThis.wasmAgentOriginGrantsSyncError?.()||'sync');
    const onSyncOk=()=>setSyncError('');
    addEventListener('wasm-agent-network-grants',refresh);
    addEventListener('wasm-agent-network-grants-sync-error',onSyncError);
    addEventListener('wasm-agent-network-grants-sync-ok',onSyncOk);
    return()=>{removeEventListener('wasm-agent-network-grants',refresh);
      removeEventListener('wasm-agent-network-grants-sync-error',onSyncError);
      removeEventListener('wasm-agent-network-grants-sync-ok',onSyncOk);};},[]);
  const policy=globalThis.wasmAgentNetworkPolicy;
  const browserPolicy=globalThis.wasmAgentBrowserOriginPolicy;
  const [browserValue,setBrowserValue]=useState('');
  const [invalidField,setInvalidField]=useState('');
  const fail=(field,message)=>{setInvalidField(field);setError(message);};
  const add=async()=>{try{await policy.add(value);setValue('');setError('');setInvalidField('');}catch(e){fail('agent',tr(e?.message==='Invalid network origin'?'ui.network.invalid':'ui.network.sync_error'));}};
  const addBrowser=async()=>{try{await browserPolicy.add(browserValue);setBrowserValue('');setError('');setInvalidField('');}catch(error){fail('browser',tr(error?.message==='Invalid network origin'?'ui.network.invalid':'ui.network.sync_error'));}};
  const agents=policy?.list()||[];
  const browserOrigins=browserPolicy?.list()||[];
  const grantPlugins=packages.filter(pkg=>
    (pkg.workspaceManifest&&networkGrants(pkg.id).length)||proxyGrants(pkg.id).length);
  return <section className="settings-block" data-policy-revision={version}>
    <InfoHeading text={tr('ui.network.title')} hint={tr('ui.network.description')} size="md"/>
    {syncError&&<Text role="alert" c="red">{tr('ui.network.sync_error')}</Text>}
    <Text fw={600} size="sm">{tr('ui.network.agent')}</Text>
    <Group><TextInput aria-label={tr('ui.network.origin')} aria-invalid={invalidField==='agent'} error={invalidField==='agent'?error:undefined} placeholder="https://example.com" value={value} onChange={e=>{setValue(e.currentTarget.value);if(invalidField==='agent'){setInvalidField('');setError('');}}}/><Button onClick={add}>{tr('ui.network.add')}</Button></Group>
    {error&&!invalidField&&<Text role="alert" c="red">{error}</Text>}
    {agents.map(origin=><Group key={origin}><Text size="sm">{origin}</Text><Button variant="subtle" size="compact-xs" onClick={()=>policy.remove(origin).catch(()=>setError(tr('ui.network.sync_error')))}>{tr('ui.tools.network_revoke')}</Button></Group>)}
    <InfoHeading text={tr('ui.network.browser')} hint={tr('ui.network.browser_description')}/>
    <Group><TextInput aria-label={tr('ui.network.browser')} aria-invalid={invalidField==='browser'} error={invalidField==='browser'?error:undefined} placeholder="https://example.com" value={browserValue} onChange={e=>{setBrowserValue(e.currentTarget.value);if(invalidField==='browser'){setInvalidField('');setError('');}}}/><Button onClick={addBrowser}>{tr('ui.network.add')}</Button></Group>
    {browserOrigins.map(origin=><Group key={origin}><Text size="sm">{origin}</Text><Button variant="subtle" size="compact-xs" onClick={()=>browserPolicy.remove(origin).catch(()=>setError(tr('ui.network.sync_error')))}>{tr('ui.tools.network_revoke')}</Button></Group>)}
    {registeredProxySchemes().length>0&&<>
      <InfoHeading text={tr('ui.proxy.carrier_title')} hint={tr('ui.proxy.description')}/>
      {registeredProxySchemes().map(row=><Group key={row.scheme}><Text size="sm">{row.scheme}:// → {row.targetScheme}://</Text>
        {row.plugins.length>1
          ? row.plugins.map(plugin=><Button key={plugin.id} variant={row.selected===plugin.id?'filled':'subtle'} size="compact-xs"
              onClick={()=>selectProxyScheme(row.scheme,plugin.id)}>{plugin.name}</Button>)
          : <Text size="sm" c="dimmed">{row.plugins[0]?.name}</Text>}
      </Group>)}
    </>}
    {grantPlugins.map(pkg=><Paper key={pkg.id} withBorder radius="md" p="sm" data-plugin-block={pkg.id}>
      <Stack gap={4}>
        <Text fw={600} size="sm">{pkg.name}</Text>
        {pkg.workspaceManifest&&networkGrants(pkg.id).map(origin=><Group key={origin}><Text size="sm">{origin}</Text><Button variant="subtle" size="compact-xs" onClick={()=>revokeNetworkGrant(pkg.id,origin)}>{tr('ui.tools.network_revoke')}</Button></Group>)}
        {proxyGrants(pkg.id).map(scope=><Group key={scope}><Text size="sm">{scope}</Text><Button variant="subtle" size="compact-xs" onClick={()=>revokeProxyGrant(pkg.id,scope)}>{tr('ui.tools.network_revoke')}</Button></Group>)}
      </Stack>
    </Paper>)}
  </section>;
}
