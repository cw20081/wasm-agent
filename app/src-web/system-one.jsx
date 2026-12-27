import React, {useEffect, useState} from 'react';
import {InfoHeading} from './info-tip.jsx';
import {Autocomplete, Button, Checkbox, NativeSelect, Stack, Text} from '@mantine/core';

const endpoint = '_wasm_agent/settings/system-one';

export function SystemOneSettings({request, tr}) {
  const [settings, setSettings] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const errorMessage = failure => {
    const message = String(failure?.message || failure);
    return message.match(/ui\.system_one\.(?:test_format|test_answer|invalid_url|invalid)/)?.[0] || message;
  };
  const [tested, setTested] = useState(false);
  useEffect(() => {
    let active = true;
    request(endpoint, {action:'get'}).then(value => {
      if (active) setSettings(value);
    }, failure => {
      if (active) setError(errorMessage(failure));
    });
    return () => { active = false; };
  },[request]);
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      setSettings(await request(endpoint, {action:'save', enabled:settings.enabled, profile:settings.profile, model:settings.model}));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  const test = async () => {
    setBusy(true);
    setError('');
    setTested(false);
    try {
      await request(endpoint, {action:'test', profile:settings.profile, model:settings.model});
      setTested(true);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  const selected = settings?.profiles.find(profile => profile.id === settings.profile);
  return <section className="settings-block">
    <InfoHeading text={tr('ui.system_one.title')} hint={tr('ui.system_one.description')} size="md"/>
    {error && <Text size="sm" role="alert">{tr(error)}</Text>}
    {settings && <Stack gap="xs">
      <Checkbox label={tr('ui.system_one.use')} checked={settings.enabled}
        onChange={event => setSettings({...settings, enabled:event.currentTarget.checked})} disabled={busy}/>
      <NativeSelect label={tr('ui.system_one.profile')} value={settings.profile} disabled={busy}
        onChange={event => {setTested(false); setError(''); setSettings({...settings, profile:event.currentTarget.value,model:''});}}
        data={[{value:'', label:tr('ui.system_one.select_profile')}, ...settings.profiles.map(profile => ({
          value:profile.id, label:profile.name
        }))]}/>
      {selected && <Autocomplete label={tr('ui.model.c98e118e')} placeholder={selected.model}
        value={settings.model} data={selected.model ? [selected.model] : []} disabled={busy}
        onChange={model => {setTested(false); setError(''); setSettings({...settings,model});}}/>}
      <Text size="sm">{tr('ui.system_one.compatibility')}</Text>
      <Button variant="default" onClick={test} disabled={busy || !selected}>{tr('ui.system_one.test')}</Button>
      {tested && <Text size="sm" role="status">{tr('ui.system_one.test_success')}</Text>}
      {settings.enabled && !selected && <Text size="sm" role="alert">{tr('ui.system_one.invalid')}</Text>}
      <Button onClick={save} disabled={busy || (settings.enabled && !selected)}>{tr('ui.save.dba44ed3')}</Button>
    </Stack>}
  </section>;
}

const routesEndpoint = '_wasm_agent/settings/model-routes';
const routeCategories = ['high', 'low', 'text', 'media'];

// Task-type model routing: the advanced detail of System 1. Each
// category may name a saved profile (any provider) plus a model;
// empty means the current provider. Recipe settings override these.
export function ModelRoutesSettings({request, tr}) {
  const [settings, setSettings] = useState(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    request(routesEndpoint, {action:'get'}).then(value => {
      if (active) setSettings(value);
    }, failure => {
      if (active) setError(String(failure?.message || failure));
    });
    return () => { active = false; };
  }, [request]);
  const save = async () => {
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      setSettings(await request(routesEndpoint, {
        action:'save', enabled:settings.enabled,
        routes:settings.routes, fallback:settings.fallback,
      }));
      setSaved(true);
    } catch (failure) {
      const message = String(failure?.message || failure);
      setError(message.includes('ui.routes.') ? 'ui.routes.invalid' : message);
    } finally {
      setBusy(false);
    }
  };
  const row = (key, choice, update) => <Stack gap="xs" key={key}>
    <NativeSelect label={tr('ui.routes.' + key)} value={choice?.profile || ''} disabled={busy}
      onChange={event => {
        setSaved(false);
        const profile = event.currentTarget.value;
        update(profile ? {profile, model:choice?.model || ''} : null);
      }}
      data={[{value:'', label:tr('ui.routes.use_current')},
        ...(settings?.profiles || []).map(profile => ({value:profile.id, label:profile.name}))]}/>
    {choice?.profile && <Autocomplete label={tr('ui.model.c98e118e')}
      placeholder={settings.profiles.find(p => p.id === choice.profile)?.model || ''}
      value={choice.model || ''} disabled={busy}
      data={settings.profiles.filter(p => p.id === choice.profile && p.model).map(p => p.model)}
      onChange={model => { setSaved(false); update({profile:choice.profile, model}); }}/>}
  </Stack>;
  return <section className="settings-block">
    <InfoHeading text={tr('ui.routes.title')} hint={tr('ui.routes.description')} size="md"/>
    {error && <Text size="sm" role="alert">{tr(error)}</Text>}
    {settings && <Stack gap="sm">
      <Checkbox label={tr('ui.routes.enable')} checked={settings.enabled} disabled={busy}
        onChange={event => { setSaved(false); setSettings({...settings, enabled:event.currentTarget.checked}); }}/>
      {routeCategories.map(category => row(category, settings.routes?.[category],
        choice => setSettings({...settings, routes:{...settings.routes, [category]:choice}})))}
      {row('fallback', settings.fallback,
        choice => setSettings({...settings, fallback:choice}))}
      {saved && <Text size="sm" role="status">{tr('ui.routes.saved')}</Text>}
      <Button onClick={save} disabled={busy}>{tr('ui.save.dba44ed3')}</Button>
    </Stack>}
  </section>;
}
