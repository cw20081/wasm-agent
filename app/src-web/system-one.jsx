import React, {useEffect, useState} from 'react';
import {InfoHeading} from './info-tip.jsx';
import {Accordion, Autocomplete, Button, Checkbox, NativeSelect, Stack, Text, NumberInput, Group, Divider} from '@mantine/core';

const endpoint = '_wasm_agent/settings/system-one';

const systemSignature = s => JSON.stringify([s?.enabled===true,s?.profile||"",s?.model||""]);

export function SystemOneSettings({request, tr}) {
  const [settings, setSettings] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [savedSignature, setSavedSignature] = useState(null);
  const errorMessage = failure => {
    const message = String(failure?.message || failure);
    return message.match(/ui\.system_one\.(?:test_format|test_answer|invalid_url|invalid)/)?.[0] || message;
  };
  const [tested, setTested] = useState(false);
  useEffect(() => {
    let active = true;
    request(endpoint, {action:'get'}).then(value => {
      if (active) {setSettings(value);setSavedSignature(systemSignature(value));}
    }, failure => {
      if (active) setError(errorMessage(failure));
    });
    return () => { active = false; };
  },[request]);
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const value=await request(endpoint, {action:'save', enabled:settings.enabled, profile:settings.profile, model:settings.model});
      setSettings(value);setSavedSignature(systemSignature(value));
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
      {settings.enabled && selected && (savedSignature===systemSignature(settings)
        ? <><Divider/><ModelRoutesSettings key={savedSignature} request={request} tr={tr}/></>
        : <Text size="sm" c="dimmed">{tr('ui.routes.save_system_one_first')}</Text>)}
    </Stack>}
  </section>;
}

const routesEndpoint = '_wasm_agent/settings/model-routes';
const rankOptions = tr => [{value:'0',label:tr('ui.routes.rating.unknown')},...Array.from({length:5},(_,i)=>({value:String(i+1),label:String(i+1)}))];

// One inventory of explicit models under System 1. No independent route
// toggle or preassigned high/low/media slots. Each candidate has relative
// user declarations (not claimed provider benchmarks) and one exact ID.
export function ModelRoutesSettings({request,tr}) {
  const [settings,setSettings]=useState(null);
  const [error,setError]=useState('');
  const [saved,setSaved]=useState(false);
  const [busy,setBusy]=useState(false);
  const [expanded,setExpanded]=useState(null);
  const materialize=value=>({...value,candidates:(value.candidates||[]).map(choice=>({...choice,key:crypto.randomUUID()}))});
  useEffect(()=>{
    let active=true;
    request(routesEndpoint,{action:'get'}).then(value=>{if(active)setSettings(materialize(value));},
      failure=>{if(active)setError(String(failure?.message||failure));});
    return()=>{active=false;};
  },[request]);
  const save=async()=>{
    setSaved(false);setError('');setBusy(true);
    try{
      const value=await request(routesEndpoint,{action:'save',candidates:settings.candidates.map(({key,...choice})=>choice)});
      const keys=settings.candidates.map(c=>c.key);
      setSettings({...value,candidates:value.candidates.map((choice,i)=>({...choice,key:keys[i]||crypto.randomUUID()}))});
      setSaved(true);
    }catch(failure){
      const message=String(failure?.message||failure);
      setError(message.match(/ui\.routes\.(?:invalid|system_one_required)/)?.[0]||message);
    }finally{setBusy(false);}
  };
  const update=(key,fn)=>{setSaved(false);setSettings(previous=>({...previous,candidates:previous.candidates.map(choice=>choice.key===key?fn(choice):choice)}));};
  const add=()=>{
    const key=crypto.randomUUID();setSaved(false);
    setSettings(previous=>({...previous,candidates:[...previous.candidates,{key,profile:'',model:'',capabilities:{},ratings:{}}]}));
    setExpanded(key);
  };
  const remove=key=>{setSaved(false);setSettings(previous=>({...previous,candidates:previous.candidates.filter(choice=>choice.key!==key)}));if(expanded===key)setExpanded(null);};
  const selectedProfiles=settings?.profiles||[];
  const name=choice=>selectedProfiles.find(p=>p.id===choice.profile)?.name||tr('ui.routes.select_provider');
  const ranked=choice=>choice.capabilities?.toolCalling&&['general','coding','reasoning'].some(k=>Number(choice.ratings?.[k])>0);
  const valid=choice=>choice.profile&&choice.model?.trim()&&!['auto','openrouter/auto'].includes(choice.model.trim().toLowerCase());
  const duplicate=settings?.candidates.some((c,i)=>settings.candidates.slice(0,i).some(x=>x.profile===c.profile&&x.model===c.model));
  if(settings&&!settings.systemOneEnabled)return null;
  return <Stack gap="sm" className="system-one-model-inventory">
    <InfoHeading text={tr('ui.routes.title')} hint={tr('ui.routes.description')} size="md"/>
    <Text size="sm" c="dimmed">{tr('ui.routes.ranking_hint')}</Text>
    {error&&<Text size="sm" role="alert">{tr(error)}</Text>}
    {settings&&<>
      <Accordion value={expanded} onChange={setExpanded} variant="separated">
        {settings.candidates.map((choice,index)=>{
          const cap=choice.capabilities||{},ratings=choice.ratings||{};
          return <Accordion.Item key={choice.key} value={choice.key}>
            <Accordion.Control>
              {index+1}. {name(choice)} · {choice.model||tr('ui.routes.model_required')}
              {!ranked(choice)&&<Text size="xs" c="orange">{tr('ui.routes.not_eligible')}</Text>}
            </Accordion.Control>
            <Accordion.Panel><Stack gap="xs">
              <NativeSelect label={tr('ui.routes.select_provider')} required
                value={choice.profile||''} disabled={busy}
                onChange={event=>{const profile=event.currentTarget.value;const selected=selectedProfiles.find(p=>p.id===profile);update(choice.key,c=>({...c,profile,model:selected?.model||'',capabilities:{},ratings:{}}));}}
                data={[{value:'',label:tr('ui.routes.select_provider')},...selectedProfiles.map(p=>({value:p.id,label:p.name}))]}/>
              <Autocomplete label={tr('ui.routes.model_required')} required
                value={choice.model||''} disabled={busy||!choice.profile}
                data={selectedProfiles.filter(p=>p.id===choice.profile&&p.model).map(p=>p.model)}
                onChange={model=>update(choice.key,c=>({...c,model,capabilities:{},ratings:{}}))}/>
              <Text size="sm" c="dimmed">{tr('ui.routes.capability_hint')}</Text>
              <Group gap="xs">
                {['toolCalling','vision','audio','structuredOutput','reasoning'].map(k=><Checkbox key={k}
                  label={tr('ui.routes.capability.'+k)} checked={cap[k]===true} disabled={busy||!valid(choice)}
                  onChange={event=>{const checked=event.currentTarget.checked;update(choice.key,c=>({...c,capabilities:{...c.capabilities,[k]:checked}}));}}/>)}
              </Group>
              <NumberInput label={tr('ui.routes.capability.contextTokens')} min={1} max={100000000} value={cap.contextTokens??''}
                disabled={busy||!valid(choice)} onChange={value=>update(choice.key,c=>({...c,capabilities:{...c.capabilities,contextTokens:typeof value==='number'?value:null}}))}/>
              <Text size="sm" fw={600}>{tr('ui.routes.relative_ratings')}</Text>
              <Text size="xs" c="dimmed">{tr('ui.routes.rating_hint')}</Text>
              <Group grow align="flex-start">
                {['general','coding','reasoning'].map(k=><NativeSelect key={k} label={tr('ui.routes.rating.'+k)}
                  data={rankOptions(tr)} value={String(ratings[k]||0)} disabled={busy||!valid(choice)}
                  onChange={event=>{const n=Number(event.currentTarget.value);update(choice.key,c=>({...c,ratings:{...c.ratings,[k]:n}}));}}/>)}
              </Group>
              <Group grow>
                {['cost','latency'].map(k=><NativeSelect key={k} label={tr('ui.routes.rating.'+k)}
                  data={rankOptions(tr)} value={String(ratings[k]||0)} disabled={busy||!valid(choice)}
                  onChange={event=>{const n=Number(event.currentTarget.value);update(choice.key,c=>({...c,ratings:{...c.ratings,[k]:n}}));}}/>)}
              </Group>
              {!ranked(choice)&&<Text size="xs" c="orange">{tr('ui.routes.capability_required')}</Text>}
              <Group justify="space-between">
                <Group gap="xs">
                  {[-1,1].map(offset=><Button key={offset} variant="subtle" size="compact-xs" disabled={busy||index+offset<0||index+offset>=settings.candidates.length}
                    onClick={()=>{setSaved(false);setSettings(previous=>{const next=[...previous.candidates];const [row]=next.splice(index,1);next.splice(index+offset,0,row);return {...previous,candidates:next};});}}>
                    {tr(offset<0?'ui.routes.move_up':'ui.routes.move_down')}</Button>)}
                </Group>
                <Button variant="subtle" color="red" size="compact-xs" disabled={busy} onClick={()=>remove(choice.key)}>{tr('ui.routes.remove_candidate')}</Button>
              </Group>
            </Stack></Accordion.Panel>
          </Accordion.Item>;
        })}
      </Accordion>
      {duplicate&&<Text size="sm" c="red">{tr('ui.routes.duplicate')}</Text>}
      <Button variant="default" onClick={add} disabled={busy||settings.candidates.length>=32}>{tr('ui.routes.add_candidate')}</Button>
      {saved&&<Text size="sm" role="status">{tr('ui.routes.saved')}</Text>}
      <Button onClick={save} disabled={busy||duplicate||settings.candidates.some(c=>!valid(c))}>{tr('ui.save.dba44ed3')}</Button>
    </>}
  </Stack>;
}

export function SystemOneRoutingSettings(props){return <SystemOneSettings {...props}/>;}
