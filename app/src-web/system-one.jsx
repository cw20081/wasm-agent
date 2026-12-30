import React, {useEffect, useState} from 'react';
import {InfoHeading} from './info-tip.jsx';
import {Autocomplete, Button, Checkbox, NativeSelect, Stack, Text, NumberInput, Group} from '@mantine/core';

const endpoint = '_wasm_agent/settings/system-one';

export function SystemOneSettings({request, tr, onSaved}) {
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
      onSaved?.();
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
        onChange={event => {setTested(false); setError(''); const profile=event.currentTarget.value;setSettings({...settings, profile,model:settings.profiles.find(p=>p.id===profile)?.model||''});}}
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

// Task-type model routing is a System 1 feature. Each eligible row
// binds a specific saved profile + exact model and its declared capabilities.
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
      setError(message.match(/ui\.routes\.(?:invalid|system_one_required)/)?.[0] || message);
    } finally {
      setBusy(false);
    }
  };
  // All rows sharing the exact provider + model share its declaration.
  // A new binding has no inherited capabilities unless that exact model
  // has already been declared in another row.
  const setChoice = (key, choice) => setSettings(previous => {
    let entries = {...previous.routes, fallback:previous.fallback};
    const same = other => other?.profile === choice?.profile && other?.model === choice?.model;
    if (choice?.profile && choice.model) {
      const prior = entries[key];
      if (!same(prior)) {
        const known = Object.entries(entries).find(([name,other])=>name!==key&&same(other));
        if (known) choice = {...choice,capabilities:known[1].capabilities||{}};
      }
      for (const [name,other] of Object.entries(entries)) {
        if (name!==key && same(other)) entries[name]={...other,capabilities:choice.capabilities||{}};
      }
    }
    entries[key]=choice;
    const {fallback,...routes}=entries;
    return {...previous,routes,fallback};
  });
  const row = (key, choice, update) => {
    const cap = choice?.capabilities || {};
    const changeCap = (name, value) => {
      setSaved(false);
      update({...choice, capabilities:{...cap,[name]:value}});
    };
    return <Stack gap="xs" key={key}>
      <NativeSelect label={tr('ui.routes.' + key)} value={choice?.profile || ''} disabled={busy}
        onChange={event => {
          setSaved(false);
          const profile = event.currentTarget.value;
          const selected = settings.profiles.find(p => p.id === profile);
          update(profile ? {profile, model:selected?.model || '', capabilities:{}} : null);
        }}
        data={[{value:'', label:tr('ui.routes.use_current')},
          ...(settings?.profiles || []).map(profile => ({value:profile.id, label:profile.name}))]}/>
      {choice?.profile && <>
        <Autocomplete label={tr('ui.routes.model_required')}
          required placeholder={settings.profiles.find(p => p.id === choice.profile)?.model || ''}
          value={choice.model || ''} disabled={busy}
          data={settings.profiles.filter(p => p.id === choice.profile && p.model).map(p => p.model)}
          onChange={model => { setSaved(false); update({profile:choice.profile, model, capabilities:{}}); }}/>
        <Text size="sm" c="dimmed">{tr('ui.routes.capability_hint')}</Text>
        <Group gap="xs">
          {['toolCalling','vision','audio','structuredOutput','reasoning'].map(name =>
            <Checkbox key={name} label={tr('ui.routes.capability.'+name)}
              checked={cap[name]===true} disabled={busy||!choice.model?.trim()}
              onChange={event=>changeCap(name,event.currentTarget.checked)}/>)}
        </Group>
        <NumberInput label={tr('ui.routes.capability.contextTokens')} min={1} max={100000000}
          value={cap.contextTokens??''} disabled={busy||!choice.model?.trim()}
          onChange={value=>changeCap('contextTokens',typeof value==='number'?value:null)}/>
        {!cap.toolCalling && <Text size="xs" c="orange">{tr('ui.routes.capability_required')}</Text>}
      </>}
    </Stack>;
  };
  const missingModel = settings && [...Object.values(settings.routes || {}),settings.fallback]
    .some(choice=>choice?.profile && (!choice.model?.trim() || ['auto','openrouter/auto'].includes(choice.model.trim().toLowerCase())));
  return <section className="settings-block">
    <InfoHeading text={tr('ui.routes.title')} hint={tr('ui.routes.description')} size="md"/>
    {error && <Text size="sm" role="alert">{tr(error)}</Text>}
    {settings && <Stack gap="sm">
      {!settings.systemOneEnabled && <Text size="sm" c="orange" role="status">{tr('ui.routes.system_one_required')}</Text>}
      <Checkbox label={tr('ui.routes.enable')} checked={settings.enabled}
        disabled={busy||(!settings.systemOneEnabled&&!settings.enabled)}
        onChange={event => { setSaved(false); setSettings({...settings, enabled:event.currentTarget.checked}); }}/>
      {routeCategories.map(category => row(category, settings.routes?.[category],
        choice => setChoice(category, choice)))}
      {row('fallback', settings.fallback,
        choice => setChoice("fallback", choice))}
      {saved && <Text size="sm" role="status">{tr('ui.routes.saved')}</Text>}
      <Button onClick={save} disabled={busy||missingModel||(settings.enabled&&!settings.systemOneEnabled)}>{tr('ui.save.dba44ed3')}</Button>
    </Stack>}
  </section>;
}

// Re-read routing availability immediately when System 1 is saved.
export function SystemOneRoutingSettings(props) {
  const [revision,setRevision] = useState(0);
  return <>
    <SystemOneSettings {...props} onSaved={()=>setRevision(r=>r+1)}/>
    <ModelRoutesSettings {...props} key={revision}/>
  </>;
}
