import React, {useState} from 'react';
import {InfoHeading,InfoLabel} from './info-tip.jsx';
import {Button, Group, PasswordInput, Select, Stack, Switch, Text, TextInput} from '@mantine/core';
import {rpcTransportNotice, rpcTransports} from './companions.jsx';

export const acpSettings = '_wasm_agent/settings/acp-servers';
const empty = {id:'',name:'',endpoint:'',cwd:'',connection:'direct',secret:'',clearSecret:false,resume:true};

export function AcpSettings({catalog, updateCatalog, disabled, tr, companions}) {
  const [profile,setProfile] = useState(()=>({...empty,...catalog.servers.find(server=>server.id===catalog.selected)}));
  const [notice,setNotice] = useState('');
  const [pending,setPending] = useState(false);
  const transports = rpcTransports(companions, tr);
  const transportNotice = rpcTransportNotice(companions, tr);
  const transportAvailable = transports.some(option=>option.value===profile.connection);
  const busy = pending || disabled;
  const set = (field,value) => setProfile(current=>({...current,[field]:value}));
  const edit = id => {
    setNotice('');
    setProfile({...empty,...catalog.servers.find(server=>server.id===id)});
  };
  const submit = async action => {
    setPending(true);
    setNotice('');
    const id = profile.id || crypto.randomUUID();
    try {
      const result = await updateCatalog(action==='save' ? {...profile,action,id} : {action,id});
      setProfile({...empty,...result.servers.find(server=>server.id===id)});
      setNotice(tr('ui.saved.2a4c3223'));
    } catch (error) {
      setNotice(tr(String(error.message || error)));
    } finally {
      setPending(false);
    }
  };
  return <Stack gap="sm">
    <InfoHeading text={tr('ui.acp.servers')} hint={tr('ui.acp.servers_description')}/>
    <Group align="end">
      <Select label={tr('ui.acp.edit_server')} comboboxProps={{withinPortal:false}} data={catalog.servers.map(server=>({value:server.id,label:server.name}))}
        value={profile.id || null} onChange={edit} disabled={busy || !catalog.servers.length}/>
      <Button variant="default" disabled={busy} onClick={()=>edit(null)}>{tr('ui.acp.add_server')}</Button>
    </Group>
    <TextInput label={tr('ui.acp.server_name')} value={profile.name} disabled={busy} onChange={event=>set('name',event.currentTarget.value)}/>
    <TextInput label={tr('ui.acp.url')} type="url" autoComplete="off" value={profile.endpoint} disabled={busy} onChange={event=>set('endpoint',event.currentTarget.value)}/>
    <Select comboboxProps={{withinPortal:false}} label={tr('ui.connection.14970c1f')} data={transports} value={transportAvailable ? profile.connection : null}
      placeholder={tr('ui.proxy.unavailable')} allowDeselect={false} disabled={busy} onChange={value=>set('connection',value)}/>
    {transportNotice && <Text size="sm" c="dimmed">{transportNotice}</Text>}
    <TextInput label={<InfoLabel text={tr('ui.linux_workspace_absolute_path.692c0cc5')} hint={tr('ui.leave_blank_to_use_existing_session.9de17ee6')}/>} value={profile.cwd}
      disabled={busy} onChange={event=>set('cwd',event.currentTarget.value)}/>
    <PasswordInput label={tr('ui.server_secret_leave_blank_to_keep.825b297a')} autoComplete="off" value={profile.secret}
      disabled={busy || profile.clearSecret} onChange={event=>set('secret',event.currentTarget.value)}/>
    {profile.hasSecret && <Switch label={tr('ui.acp.clear_secret')} checked={profile.clearSecret} disabled={busy} onChange={event=>set('clearSecret',event.currentTarget.checked)}/>}
    <Switch label={tr('ui.resume_remote_conversation_on_unlock.f8a09710')} checked={profile.resume} disabled={busy} onChange={event=>set('resume',event.currentTarget.checked)}/>
    <Group>
      <Button disabled={busy || !transportAvailable || !profile.name.trim() || !profile.endpoint.trim()} onClick={()=>submit('save')}>{tr('ui.save.dba44ed3')}</Button>
      <Button color="red" variant="subtle" disabled={busy || !profile.id} onClick={()=>{if(confirm(tr('ui.acp.remove_confirm')))submit('remove');}}>
        {tr('ui.delete.3c8f5b36')}
      </Button>
    </Group>
    {notice && <Text role="status" size="sm">{notice}</Text>}
  </Stack>;
}
