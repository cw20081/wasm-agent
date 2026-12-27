import React, {useCallback, useEffect, useState} from 'react';
import {Button, Group, PasswordInput, Select, Stack, Text, TextInput} from '@mantine/core';
import {InfoTip} from './info-tip.jsx';

export function CredentialStore({client, tr}) {
  const [names, setNames] = useState([]);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [notice, setNotice] = useState('');
  const refresh = useCallback(() => setNames(JSON.parse(client.secretNames())),[client]);
  useEffect(() => {
    try { refresh(); }
    catch (error) { setNotice(String(error)); }
  }, [refresh]);
  const change = remove => {
    if (remove && !confirm(tr('ui.secrets.confirm_delete', {name}))) return;
    try {
      client.changeSecret(name, remove ? undefined : value);
      refresh();
      setNotice(remove ? 'ui.secrets.deleted' : 'ui.saved.2a4c3223');
      setValue('');
    } catch (error) { setNotice(String(error)); }
  };
  return <Stack gap="sm">
    <Group gap={4}><InfoTip text={tr('ui.secrets.help')}/></Group>
    <Select comboboxProps={{withinPortal:false}} label={tr('ui.secrets.saved')} data={names} value={names.includes(name) ? name : null} onChange={selected => {setName(selected || '');setValue('');}}/>
    <TextInput label={tr('ui.secrets.name')} value={name} onChange={event => setName(event.currentTarget.value)} autoComplete="off"/>
    <PasswordInput label={tr('ui.secrets.value')} value={value} onChange={event => setValue(event.currentTarget.value)} autoComplete="new-password"/>
    <Group>
      <Button disabled={!name || !value} onClick={() => change(false)}>{tr('ui.save.dba44ed3')}</Button>
      <Button variant="default" disabled={!names.includes(name)} onClick={() => change(true)}>{tr('ui.remove.6135d415')}</Button>
    </Group>
    {notice && <Text role="status" size="sm">{tr(notice)}</Text>}
  </Stack>;
}
