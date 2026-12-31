import React,{useRef,useState} from 'react';
import {Button,Checkbox,NativeSelect,PasswordInput,Stack,Text,TextInput} from '@mantine/core';
import {voicePluginOptions,voiceTransportAvailable} from './voice-controller.mjs';

const defaults={kind:'browser',language:'',transport:'direct',endpoint:'',model:'',voice:'',plugin:'',operation:'',revision:''};
function load(client,lane){
  try{return {...defaults,...JSON.parse(client.voiceSettings(lane))};}
  catch{return {...defaults,error:'ui.voice.unavailable'};}
}
function Lane({client,lane,plugins,companions,tr}){
  const [saved,setSaved]=useState(()=>load(client,lane)),[draft,setDraft]=useState(saved);
  const [secret,setSecret]=useState(''),[clear,setClear]=useState(false),[note,setNote]=useState('');
  const saving=useRef(false),[waiting,setWaiting]=useState(false);
  const id='voice-'+lane+'-',prefix='ui.voice.';
  const set=(k,v)=>{setNote('');setDraft(d=>({...d,[k]:v}));};
  const choices=voicePluginOptions(plugins,lane);
  const chosen=choices.findIndex(p=>p.plugin===draft.plugin&&p.revision===draft.revision&&p.operation===draft.operation);
  const hasKey=saved.hasSecret && saved.endpoint===draft.endpoint && saved.transport===draft.transport && saved.kind==='remote';
  const transport=draft.transport||'direct';
  const transportOK=voiceTransportAvailable(transport,companions);
  const valid=!saved.error && (draft.kind==='browser' || (draft.kind==='remote' ?
    transportOK&&draft.endpoint.trim()&&draft.model.trim()&&(lane==='stt'||draft.voice.trim()) : chosen>=0));
  const save=async()=>{
    if(saving.current)return;saving.current=true;setWaiting(true);
    try {
      const {kind,endpoint,model,voice,plugin,operation,revision}=draft;
      const language=draft.language.trim()?Intl.getCanonicalLocales(draft.language.trim())[0]:'';
      const cfg=kind==='browser'?{kind,language}:kind==='remote'?
        {kind,language,transport,endpoint:endpoint.trim(),model:model.trim(),voice:lane==='tts'?voice.trim():''}:
        {kind,language,plugin,operation,revision};
      const write=()=>client.saveVoiceSettings(lane,JSON.stringify(cfg),kind==='remote'?(clear?'':secret||undefined):undefined,saved.key);
      if(navigator.locks)await navigator.locks.request('wasm-agent/voice-settings',write);else write();
      const next=load(client,lane);setSaved(next);setDraft(next);setSecret('');setClear(false);
      dispatchEvent(new Event('wasm-agent-voice-settings-changed'));setNote('ui.saved.2a4c3223');
    }catch(e){const next=load(client,lane);if(next.key!==saved.key){setSaved(next);setDraft(next);setSecret('');setClear(false);setNote('ui.voice.route_changed');}
      else setNote(String(e?.message||e).startsWith('ui.voice.')?String(e?.message||e):'ui.voice.invalid');}
    finally{saving.current=false;setWaiting(false);}
  };
  return <fieldset disabled={waiting}><legend>{tr(prefix+lane)}</legend><Stack gap="xs">
    <NativeSelect id={id+'kind'} label={tr('ui.voice.provider')} value={draft.kind}
      data={['browser','remote','plugin'].map(value=>({value,label:tr(prefix+value)}))}
      onChange={e=>{set('kind',e.currentTarget.value);setSecret('');setClear(false);}}/>
    {!(lane==='tts'&&draft.kind==='remote')&&<TextInput id={id+'language'} label={tr('ui.voice.language')} description={tr('ui.voice.language_hint')} placeholder="en-US / zh-TW" maxLength={48} value={draft.language} onChange={e=>set('language',e.currentTarget.value)}/>}
    {draft.kind==='browser'&&<Text size="sm" c="dimmed">{tr('ui.voice.browser_hint')}</Text>}
    {draft.kind==='remote'&&<>
      <NativeSelect id={id+'transport'} label={tr('ui.connection.14970c1f')} value={transport}
        data={[{value:'direct',label:tr('ui.direct.4701e328')},...['extension','userscript'].map(value=>({
          value,label:tr('ui.voice.'+value)+(voiceTransportAvailable(value,companions)?'':' · '+tr('ui.proxy.unavailable')),
          disabled:!voiceTransportAvailable(value,companions),
        }))]} onChange={e=>{set('transport',e.currentTarget.value);setSecret('');setClear(false);}}/>
      <TextInput id={id+'endpoint'} type="url" label={tr('ui.voice.endpoint')} required value={draft.endpoint}
        placeholder={'https://api.openai.com/v1/audio/'+(lane==='stt'?'transcriptions':'speech')}
        onChange={e=>{set('endpoint',e.currentTarget.value);setSecret('');setClear(false);}}/>
      <TextInput id={id+'model'} label={tr('ui.model.c98e118e')} required value={draft.model} onChange={e=>set('model',e.currentTarget.value)}/>
      {lane==='tts'&&<TextInput id={id+'voice'} label={tr('ui.voice.voice_id')} required value={draft.voice} onChange={e=>set('voice',e.currentTarget.value)}/>}
      <PasswordInput id={id+'secret'} label={tr('ui.voice.api_key')} description={hasKey?tr('ui.voice.keep_key'):undefined}
        value={secret} autoComplete="new-password" disabled={clear} onChange={e=>setSecret(e.currentTarget.value)}/>
      {hasKey&&<Checkbox label={tr('ui.voice.remove_key')} checked={clear} onChange={e=>{setClear(e.currentTarget.checked);setSecret('');}}/>}
      <Text size="sm" c="dimmed">{tr('ui.voice.remote_hint')}</Text>
    </>}
    {draft.kind==='plugin'&&<>
      <NativeSelect id={id+'plugin'} label={tr('ui.voice.plugin_operation')} value={chosen<0?'':String(chosen)}
        data={[{value:'',label:tr('ui.voice.choose_plugin'),disabled:true},...choices.map((o,i)=>({value:String(i),label:o.label}))]}
        onChange={e=>{const p=choices[Number(e.currentTarget.value)];if(p)setDraft({...draft,plugin:p.plugin,operation:p.operation,revision:p.revision});}}/>
      <Text size="sm" c="dimmed">{tr('ui.voice.plugin_hint')}</Text>
    </>}
    <Button id={id+'save'} type="button" disabled={!valid} onClick={save}>{tr('ui.save.dba44ed3')}</Button>
    {(note||saved.error)&&<Text role="status" size="sm">{tr(note||saved.error)}</Text>}
  </Stack></fieldset>;
}
export function VoiceSettings({client,plugins,companions,tr}){
  return <section className="settings-block" id="voice-settings"><h3>{tr('ui.voice.settings')}</h3>
    <p>{tr('ui.voice.settings_hint')}</p>
    <Stack gap="sm">{['stt','tts'].map(lane=><Lane key={lane} {...{client,plugins,companions,tr,lane}}/>)}</Stack>
  </section>;
}
