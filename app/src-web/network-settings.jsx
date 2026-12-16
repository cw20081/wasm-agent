import React,{useEffect,useState} from 'react';
import {Button,Group,Stack,Text,TextInput} from '@mantine/core';
import {networkGrants,revokeNetworkGrant} from './plugin-network.js';

export function NetworkSettings({tr,packages}){
  const [version,update]=useState(0),[value,setValue]=useState(''),[error,setError]=useState('');
  useEffect(()=>{const refresh=()=>update(n=>n+1);addEventListener('wasm-agent-network-grants',refresh);return()=>removeEventListener('wasm-agent-network-grants',refresh);},[]);
  const policy=globalThis.wasmAgentNetworkPolicy;
  const browserPolicy=globalThis.wasmAgentBrowserOriginPolicy;
  const [browserValue,setBrowserValue]=useState('');
  const add=async()=>{try{await policy.add(value);setValue('');setError('');}catch{setError(tr('ui.network.invalid'));}};
  const addBrowser=async()=>{try{await browserPolicy.add(browserValue);setBrowserValue('');setError('');}catch(error){setError(tr(error?.message==='Invalid network origin'?'ui.network.invalid':'ui.network.sync_error'));}};
  const agents=policy?.list()||[];
  const browserOrigins=browserPolicy?.list()||[];
  return <section className="settings-block" data-policy-revision={version}>
    <h3>{tr('ui.network.title')}</h3><Text size="sm">{tr('ui.network.description')}</Text>
    <Text fw={600} size="sm">{tr('ui.network.agent')}</Text>
    <Group><TextInput aria-label={tr('ui.network.origin')} placeholder="https://example.com" value={value} onChange={e=>setValue(e.currentTarget.value)}/><Button onClick={add}>{tr('ui.network.add')}</Button></Group>
    {error&&<Text role="alert" c="red">{error}</Text>}
    {agents.map(origin=><Group key={origin}><Text size="sm">{origin}</Text><Button variant="subtle" size="compact-xs" onClick={()=>policy.remove(origin).catch(()=>setError(tr('ui.network.sync_error')))}>{tr('ui.tools.network_revoke')}</Button></Group>)}
    <Text fw={600} size="sm">{tr('ui.network.browser')}</Text>
    <Text size="sm">{tr('ui.network.browser_description')}</Text>
    <Group><TextInput aria-label={tr('ui.network.browser')} placeholder="https://example.com" value={browserValue} onChange={e=>setBrowserValue(e.currentTarget.value)}/><Button onClick={addBrowser}>{tr('ui.network.add')}</Button></Group>
    {browserOrigins.map(origin=><Group key={origin}><Text size="sm">{origin}</Text><Button variant="subtle" size="compact-xs" onClick={()=>browserPolicy.remove(origin).catch(()=>setError(tr('ui.network.sync_error')))}>{tr('ui.tools.network_revoke')}</Button></Group>)}
    {packages.filter(pkg=>pkg.workspaceManifest&&networkGrants(pkg.id).length).map(pkg=><Stack key={pkg.id} gap={2}><Text fw={600} size="sm">{pkg.name}</Text>{networkGrants(pkg.id).map(origin=><Group key={origin}><Text size="sm">{origin}</Text><Button variant="subtle" size="compact-xs" onClick={()=>revokeNetworkGrant(pkg.id,origin)}>{tr('ui.tools.network_revoke')}</Button></Group>)}</Stack>)}
  </section>;
}
