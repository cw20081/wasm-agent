import React,{useState} from 'react';
import {Button,Group,Select,Stack,Text,TextInput} from '@mantine/core';
import {pluginSchemeSettings,setPluginSchemeSettings} from './proxy-scheme.js';
import {InfoHeading} from './info-tip.jsx';

// Internal scheme bindings are an independent per-plugin setting (stored
// separately from the package and its launch JSON). The user defines the
// scheme name here; the broker matches non-http(s) requests against it,
// rewrites the scheme to http/https and hands the request to this plugin.
export function PluginSchemeSettings({tr,pkg}){
  const [rows,setRows]=useState(()=>pluginSchemeSettings(pkg));
  const [error,setError]=useState('');
  const save=next=>{try{setRows(setPluginSchemeSettings(pkg.id,next));setError('');}
    catch{setError(tr('ui.proxy.scheme_invalid'));}};
  return <Stack gap={4}>
    <InfoHeading text={tr('ui.proxy.title')} hint={tr('ui.proxy.settings_description')}/>
    {rows.map((row,index)=><Group key={index} gap="xs">
      <TextInput aria-label={tr('ui.proxy.scheme_name')} value={row.scheme} w={110}
        onChange={e=>setRows(rows.map((r,i)=>i===index?{...r,scheme:e.currentTarget.value}:r))}/>
      <Text size="sm">:// →</Text>
      <Select aria-label={tr('ui.proxy.scheme_target')} value={row.targetScheme} w={100}
        data={['http','https']} comboboxProps={{withinPortal:false}}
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
