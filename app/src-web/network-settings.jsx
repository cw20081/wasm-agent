import React,{useEffect,useState} from 'react';
import {Button,Group,Select,Stack,Text,TextInput} from '@mantine/core';
import {networkGrants,revokeNetworkGrant} from './plugin-network.js';
import {registeredProxySchemes,selectProxyScheme,proxyGrants,revokeProxyGrant,pluginSchemeSettings,setPluginSchemeSettings} from './proxy-scheme.js';


// Internal scheme bindings live in each plugin's settings: the broker
// matches non-http(s) requests against these, rewrites the scheme to the
// configured target, and hands the HTTP request to that plugin.
function PluginSchemeSettings({tr,pkg}){
  const [rows,setRows]=useState(()=>pluginSchemeSettings(pkg));
  const [error,setError]=useState('');
  const save=next=>{try{setRows(setPluginSchemeSettings(pkg.id,next));setError('');}
    catch{setError(tr('ui.proxy.scheme_invalid'));}};
  return <Stack gap={2}><Text fw={600} size="sm">{pkg.name}</Text>
    {rows.map((row,index)=><Group key={index}>
      <TextInput aria-label={tr('ui.proxy.scheme_name')} value={row.scheme} w={110}
        onChange={e=>setRows(rows.map((r,i)=>i===index?{...r,scheme:e.currentTarget.value}:r))}/>
      <Text size="sm">:// →</Text>
      <Select aria-label={tr('ui.proxy.scheme_target')} value={row.targetScheme} w={100}
        data={['http','https']}
        onChange={value=>setRows(rows.map((r,i)=>i===index?{...r,targetScheme:value||'http'}:r))}/>
      <Text size="sm">://</Text>
      <Button variant="subtle" size="compact-xs" onClick={()=>save(rows)}>{tr('ui.proxy.scheme_save')}</Button>
      <Button variant="subtle" size="compact-xs" onClick={()=>save(rows.filter((_,i)=>i!==index))}>{tr('ui.tools.network_revoke')}</Button>
    </Group>)}
    <Group><Button variant="subtle" size="compact-xs"
      onClick={()=>setRows([...rows,{scheme:'',targetScheme:'http'}])}>{tr('ui.proxy.scheme_add')}</Button></Group>
    {error&&<Text role="alert" c="red" size="sm">{error}</Text>}
  </Stack>;
}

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
  return <section className="settings-block" data-policy-revision={version}>
    <h3>{tr('ui.network.title')}</h3><Text size="sm">{tr('ui.network.description')}</Text>
    {syncError&&<Text role="alert" c="red">{tr('ui.network.sync_error')}</Text>}
    <Text fw={600} size="sm">{tr('ui.network.agent')}</Text>
    <Group><TextInput aria-label={tr('ui.network.origin')} aria-invalid={invalidField==='agent'} error={invalidField==='agent'?error:undefined} placeholder="https://example.com" value={value} onChange={e=>{setValue(e.currentTarget.value);if(invalidField==='agent'){setInvalidField('');setError('');}}}/><Button onClick={add}>{tr('ui.network.add')}</Button></Group>
    {error&&!invalidField&&<Text role="alert" c="red">{error}</Text>}
    {agents.map(origin=><Group key={origin}><Text size="sm">{origin}</Text><Button variant="subtle" size="compact-xs" onClick={()=>policy.remove(origin).catch(()=>setError(tr('ui.network.sync_error')))}>{tr('ui.tools.network_revoke')}</Button></Group>)}
    <Text fw={600} size="sm">{tr('ui.network.browser')}</Text>
    <Text size="sm">{tr('ui.network.browser_description')}</Text>
    <Group><TextInput aria-label={tr('ui.network.browser')} aria-invalid={invalidField==='browser'} error={invalidField==='browser'?error:undefined} placeholder="https://example.com" value={browserValue} onChange={e=>{setBrowserValue(e.currentTarget.value);if(invalidField==='browser'){setInvalidField('');setError('');}}}/><Button onClick={addBrowser}>{tr('ui.network.add')}</Button></Group>
    {browserOrigins.map(origin=><Group key={origin}><Text size="sm">{origin}</Text><Button variant="subtle" size="compact-xs" onClick={()=>browserPolicy.remove(origin).catch(()=>setError(tr('ui.network.sync_error')))}>{tr('ui.tools.network_revoke')}</Button></Group>)}
    {packages.filter(pkg=>pkg.workspaceManifest&&networkGrants(pkg.id).length).map(pkg=><Stack key={pkg.id} gap={2}><Text fw={600} size="sm">{pkg.name}</Text>{networkGrants(pkg.id).map(origin=><Group key={origin}><Text size="sm">{origin}</Text><Button variant="subtle" size="compact-xs" onClick={()=>revokeNetworkGrant(pkg.id,origin)}>{tr('ui.tools.network_revoke')}</Button></Group>)}</Stack>)}
    {packages.some(pkg=>pkg.workspaceManifest&&pkg.headless)&&<><Text fw={600} size="sm">{tr('ui.proxy.title')}</Text>
    <Text size="sm">{tr('ui.proxy.settings_description')}</Text>
    {packages.filter(pkg=>pkg.workspaceManifest&&pkg.headless).map(pkg=><PluginSchemeSettings key={'schemes-'+pkg.id} tr={tr} pkg={pkg}/>)}
    </>}
    {registeredProxySchemes().length>0&&<><Text fw={600} size="sm">{tr('ui.proxy.carrier_title')}</Text>
    <Text size="sm">{tr('ui.proxy.description')}</Text>
    {registeredProxySchemes().map(row=><Group key={row.scheme}><Text size="sm">{row.scheme}:// → {row.targetScheme}://</Text>
      {row.plugins.map(plugin=><Button key={plugin.id} variant={row.selected===plugin.id?'filled':'subtle'} size="compact-xs"
        onClick={()=>selectProxyScheme(row.scheme,plugin.id)}>{plugin.name}</Button>)}
    </Group>)}
    {packages.filter(pkg=>proxyGrants(pkg.id).length).map(pkg=><Stack key={'proxy-'+pkg.id} gap={2}><Text fw={600} size="sm">{pkg.name}</Text>{proxyGrants(pkg.id).map(scope=><Group key={scope}><Text size="sm">{scope}</Text><Button variant="subtle" size="compact-xs" onClick={()=>revokeProxyGrant(pkg.id,scope)}>{tr('ui.tools.network_revoke')}</Button></Group>)}</Stack>)}
    </>}
  </section>;
}
