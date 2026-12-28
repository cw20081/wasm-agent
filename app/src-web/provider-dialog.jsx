
import React from 'react';
import {DiscoverModels,InferenceServers,privatePreset} from './private-inference.jsx';
import {InfoLabel,InfoTip} from './info-tip.jsx';
import {Modal, TextInput, PasswordInput, NativeSelect, Checkbox, Button, Group, Stack, SimpleGrid, Text, Anchor} from '@mantine/core';
import {useCompanions} from './companions.jsx';

// Where each provider issues API keys (checked 2026-12-16). A ChatGPT
// subscription is not an API key and is handled by the sign-in path instead.
const keyPages = {
  openai: ['OpenAI', 'https://platform.openai.com/api-keys'],
  responses: ['OpenAI', 'https://platform.openai.com/api-keys'],
  anthropic: ['Anthropic', 'https://platform.claude.com/keys/api-keys'],
  google: ['Google AI Studio', 'https://aistudio.google.com/apikey'],
  openrouter: ['OpenRouter', 'https://openrouter.ai/settings/keys'],
};

export function ProviderDialog({bases,apply,edit,setup, opened, close, save, provider:p, set, setKind, chooseCatalog, catalog, tr, status}) {
  const available = useCompanions();
  const transports = [{value:'direct',label:tr('ui.direct.4701e328')},...['extension','userscript'].filter(kind=>available[kind]).map(value=>({value,label:value==='extension'?'Extension':'Userscript'}))];
  const usable = transports.some(option=>option.value===(p.transport || 'direct'));
  const kind = p.kind || 'openai';
  const keyPage = keyPages[kind];
  return <Modal opened={opened} onClose={close} title={tr('ui.provider_settings.05d604f4')} closeButtonProps={{'aria-label':tr('ui.off.c7fdddf7')}} centered size="lg" scrollAreaComponent={undefined} classNames={{content:'provider-modal',title:'provider-modal-title'}}>
    <form id="provider-form" onSubmit={e=>{e.preventDefault();save();}}>
      <Stack gap="md">
        {status && status !== 'ui.locked.4bd7d013' && <Text id="provider-error" size="sm" role="status">{tr(status)}</Text>}
        <Text size="sm" c="dimmed">{tr('ui.provider.intro')}</Text>
        <Group gap="xs">
          {!edit&&<Button type="button" id="private-inference" disabled={bases?.length===0} variant={p.privateMode?'filled':'default'} onClick={()=>apply(privatePreset(bases))}>{tr('ui.docs.private')}</Button>}
          <Button type="button" variant={kind==='chatgptplan'?'filled':'default'} onClick={()=>setKind('chatgptplan')}>{tr('ui.provider.have_chatgpt')}</Button>
          <Button type="button" variant={!p.privateMode&&kind!=='chatgptplan'?'filled':'default'} onClick={()=>{if(p.privateMode||kind==='chatgptplan')setKind('openai');}}>{tr('ui.provider.have_api_key')}</Button>
        </Group>
        {!p.privateMode&&<Group gap="xs">
          <Text size="sm" c="dimmed">{tr(kind==='chatgptplan' ? 'ui.provider.chatgpt_help' : 'ui.provider.api_key_help')}</Text>
          {keyPage && <Anchor href={keyPage[1]} target="_blank" rel="noopener noreferrer">{tr('ui.provider.get_key',{provider:keyPage[0]})}</Anchor>}
        </Group>}
        <TextInput id="provider-name" label={tr('ui.profile_name.8fc6a95a')} required value={p.name??''} onChange={e=>set('name',e.currentTarget.value)} />
        {p.privateMode?<InferenceServers {...{p,bases,apply,tr}}/>:<SimpleGrid cols={{base:1,sm:2}} spacing="md">
          <NativeSelect id="provider-catalog" label={<InfoLabel text={tr('ui.goose_provider_catalog.f8288e1d')} hint={tr('ui.provider.catalog_help')}/>} data={[{value:'',label:tr('ui.custom.1fe98839')},...catalog.map((x,i)=>({value:String(i),label:x.name}))]} value={p.catalog??''} onChange={e=>chooseCatalog(e.currentTarget.value)} />
          <NativeSelect id="provider-kind" label={<InfoLabel text={"Provider"} hint={tr('ui.provider.kind_help')}/>} data={[{value:'openai',label:tr('ui.openai_compatible.f2a86ff0')},{value:'cloudflaredecision',label:'Cloudflare Workers AI · System 1'},{value:'anthropic',label:'Anthropic'},{value:'chatgptplan',label:tr('ui.chatgpt_subscription.2f6c7d96')},{value:'google',label:'Google Gemini'},{value:'openrouter',label:'OpenRouter'},{value:'responses',label:'OpenAI Responses'}]} value={kind} onChange={e=>setKind(e.currentTarget.value)} />
        </SimpleGrid>}
        <TextInput id="provider-url" readOnly={p.privateMode&&bases!==null} label={<InfoLabel text={"Base URL"} hint={tr('ui.provider.base_url_help')}/>} type="url" required value={p.url??''} onChange={e=>p.privateMode?apply({url:e.currentTarget.value,model:'',secret:''}):set('url',e.currentTarget.value)} />
        {p.kind==='cloudflaredecision' && <Group gap={4}><InfoTip text={tr('ui.system_one.cloudflare_hint')}/></Group>}
        <TextInput id="provider-model" label={<InfoLabel text={tr('ui.model.c98e118e')} hint={tr('ui.provider.model_help')}/>} required value={p.model??''} onChange={e=>set('model',e.currentTarget.value)} />
        {(!p.privateMode||p.auth)&&<PasswordInput id="provider-secret" label={tr('ui.api_key_extension_id_leave_blank.3feab37c')} autoComplete="off" value={p.secret??''} onChange={e=>set('secret',e.currentTarget.value)} />}
        {opened&&p.privateMode&&<DiscoverModels {...{p,apply,tr}}/>}
        <SimpleGrid cols={{base:1,sm:2}} spacing="md">
          {!p.privateMode&&<NativeSelect id="provider-transport" label={<InfoLabel text={tr('ui.connection.14970c1f')} hint={tr('ui.provider.transport_help')}/>} data={[...(!usable?[{value:'',label:tr('ui.proxy.unavailable'),disabled:true}]:[]),...transports]} value={usable?(p.transport||'direct'):''} onChange={e=>set('transport',e.currentTarget.value)} />}
          {!p.privateMode&&kind==='chatgptplan' && <NativeSelect id="provider-login" label={<InfoLabel text={tr('ui.chatgpt_login.38f3aa39')} hint={tr('ui.provider.login_help')}/>} data={[{value:'callback',label:'OAuth callback'},{value:'device',label:tr('ui.device_code.43578bdf')}]} value={p.login||'callback'} onChange={e=>set('login',e.currentTarget.value)} />}
          {kind!=='chatgptplan' && <TextInput id="provider-max" label={<InfoLabel text={tr('ui.maximum_output_tokens.08fe86cc')} hint={tr('ui.provider.max_tokens_help')}/>} type="number" min="1" value={p.max??''} onChange={e=>set('max',e.currentTarget.value)} />}
          {['anthropic','google'].includes(kind) && <TextInput id="provider-budget" label={<InfoLabel text={tr('ui.thinking_budget.21dd8dc9')} hint={tr('ui.provider.budget_help')}/>} type="number" min="0" value={p.budget??''} onChange={e=>set('budget',e.currentTarget.value)} />}
          <TextInput id="provider-context-limit" label={<InfoLabel text={tr('ui.context.limit')} hint={tr('ui.context.override_help')}/>} type="number" min="1" value={p.context??''} onChange={e=>set('context',e.currentTarget.value)} />
        </SimpleGrid>
        <Stack gap="xs">
          {kind!=='chatgptplan' && <Checkbox id="provider-auth" label={tr('ui.api_key_required.39baee3a')} checked={!!p.auth} onChange={e=>p.privateMode?apply({auth:e.currentTarget.checked,secret:''}):set('auth',e.currentTarget.checked)} />}
          {['anthropic','openrouter'].includes(kind) && <Checkbox id="provider-cache" label={tr('ui.disable_prompt_cache.e2628405')} checked={!!p.cache} onChange={e=>set('cache',e.currentTarget.checked)} />}
          {['openai','openrouter'].includes(kind) && <Checkbox id="provider-thinking" label={tr('ui.preserve_reasoning_context.951f362d')} checked={!!p.thinking} onChange={e=>set('thinking',e.currentTarget.checked)} />}
        </Stack>
        {setup&&<Checkbox id="vault-key-only" label={tr('ui.vault.only')} description={tr('ui.vault.warning')} checked={!!p.keyOnly} onChange={e=>set('keyOnly',e.currentTarget.checked)}/>}
        <Group justify="flex-end"><Button id="provider-cancel" variant="default" onClick={close}>{tr('ui.cancel.2cd0f3be')}</Button><Button type="submit" disabled={!usable}>{tr('ui.save.dba44ed3')}</Button></Group>
      </Stack>
    </form>
  </Modal>;
}
