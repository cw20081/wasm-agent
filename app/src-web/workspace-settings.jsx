import React, {useCallback, useEffect, useState} from 'react';
import {Button, Code, FileButton, Group, Select, Stack, Switch, Tabs, Text, Textarea, TextInput} from '@mantine/core';
import {rpcTransportNotice, rpcTransports} from './companions.jsx';

const WORKSPACE = '_wasm_agent/settings/workspace';
const MEMORY = '_wasm_agent/settings/memory';
const REMOTE = '_wasm_agent/settings/remote';
const LIMIT = 128 * 1024;

export function WorkspaceSettings({request, remoteSession, acpServer, insertCommand, category, tr, companions, settingsOpen}) {
  const scoped = (local, remote) => !acpServer ? local : <Tabs defaultValue="local" keepMounted={false}>
    <Tabs.List><Tabs.Tab value="local">{tr('Local')}</Tabs.Tab><Tabs.Tab value="acp">ACP · {acpServer.name}</Tabs.Tab></Tabs.List>
    <Tabs.Panel value="local" pt="md">{local}</Tabs.Panel><Tabs.Panel value="acp" pt="md">{remote}</Tabs.Panel>
  </Tabs>;
  const needSession = <Text>{tr('ui.select_a_remote_session_to_access.2d6a9f96')}</Text>;
  const local = kind => <LocalWorkspace {...{request,tr,insertCommand,kind}}/>;
  const sections = {
    prompts: [
      [tr('ui.settings.instructions'), () => local('workspace')],
      [tr('ui.skill.6df1bb18'), () => scoped(local('skill'), remoteSession ? <RemoteSkills key={remoteSession} {...{request,tr,remoteSession}}/> : needSession)],
    ],
    recipes: [
      [tr('ui.recipe.aec69352'), () => scoped(local('recipe'), <RemoteRecipes key={acpServer?.id} {...{request,tr}}/>)],
    ],
    extensions: [
      ['MCP', () => scoped(<LocalMcp {...{request,tr,companions}}/>, <RemoteWorkspace key={acpServer?.id} {...{request,tr}} kind="mcp"/>)],
      // Goose native extensions exist only on a remote ACP server; there is
      // no local "extension package" concept. Local plugin-pack skills are
      // ordinary skills and live in the prompts skill editor.
      ...(acpServer ? [[tr('ui.settings.remote_extensions'), () => remoteSession ? <RemoteExtensions key={remoteSession} {...{request,tr,remoteSession}}/> : needSession]] : []),
    ],
    agent: [
      [tr('ui.memory.c3963aed'), () => settingsOpen && <><MemoryReviewToggle {...{request,tr}}/><Memory {...{request,tr}}/></>],
      [tr('ui.hook.536ff505'), () => local('hook')],
      ...(acpServer ? [[tr('ui.settings.acp_files'), () => <RemoteWorkspace key={acpServer.id} {...{request,tr,remoteSession}} kind="files"/>]] : []),
    ],
  }[category];
  return <div className="settings-block-list">{sections.map(([title,render]) => <SettingsBlock key={title} title={title} render={render}/>)}</div>;
}
function SettingsBlock({title,render}) {
  const [open,setOpen] = useState(false);
  return <details className="settings-block" onToggle={e => setOpen(e.currentTarget.open)}><summary>{title}</summary>{open && <div className="settings-block-content">{render()}</div>}</details>;
}

function useOperation(tr) {
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState('');
  const run = useCallback(async callback => {
    setBusy(true);
    setNotice('');
    try { await callback(); }
    catch (error) { setNotice(translateError(tr, error)); }
    finally { setBusy(false); }
  },[]);
  return {busy, notice, setNotice, run};
}
// Backend validation errors that are not message IDs yet: map the known
// raw strings (and detail-carrying prefixes) so notices follow the UI
// language instead of leaking Rust/JS error text.
export function translateError(tr, error) {
  const raw = String(error?.message || error);
  const exact = {
    'skill frontmatter 名稱與目錄不符': 'ui.skill.name_mismatch',
    'SKILL.md 缺少 YAML frontmatter': 'ui.skill.missing_frontmatter',
    'SKILL.md frontmatter 未結束': 'ui.skill.unterminated_frontmatter',
  }[raw];
  if (exact) return tr(exact);
  for (const [prefix, key] of [['Recipe YAML/JSON: ', 'ui.recipe.invalid'], ['skill frontmatter：', 'ui.skill.invalid_frontmatter']])
    if (raw.startsWith(prefix)) return tr(key, {detail: raw.slice(prefix.length)});
  return raw;
}
function parseMcpJson(text) {
  try { return JSON.parse(text); }
  catch { throw Error('ui.mcp.invalid_json'); }
}

function LocalWorkspace({request, tr, insertCommand, kind}) {
  const {busy, notice, setNotice, run} = useOperation(tr);
  const [catalog, setCatalog] = useState({skills:[], recipes:[]});
  const [catalogLoading, setCatalogLoading] = useState(false);
  const templates={skill:'.agents/skills/example/SKILL.md',recipe:'.goose/recipes/example.yaml',hook:'.goose/browser-hooks.json',workspace:'AGENTS.md'};
  const [path, setPath] = useState(templates[kind]);
  const [opened, setOpened] = useState(null);
  const [content, setContent] = useState('');
  const list = useCallback(async () => setCatalog(await request(WORKSPACE, {action:'list'})),[request]);
  const refreshCatalog = async () => { setCatalogLoading(true); try { await list(); } catch (error) { setNotice(String(error.message || error)); } finally { setCatalogLoading(false); } };
  const load = async file => {
    const result = await request(WORKSPACE, {action:'read',path:file});
    setPath(file);
    setOpened({path:file, previous:result.content, readOnly:result.readOnly});
    setContent(result.content ?? '');
    if (result.content == null) setNotice(tr('ui.file_does_not_exist_you_can.0d1ab919'));
  };
  useEffect(() => { run(list); },[run,list]);
  const entries = [
    ...(kind === 'skill' ? catalog.skills : []).map(item => ({value:item.path,label:item.name+' · '+item.path})),
    ...(kind === 'recipe' ? catalog.recipes : []).map(value => ({value,label:value})),
    ...(catalog.files || []).filter(value => ({workspace:['AGENTS.md','.goosehints'],hook:['.goose/browser-hooks.json'],recipe:['.goose/slash-commands.yaml']}[kind] || []).includes(value))
      .map(value => ({value,label:value})),
  ];
  const editing = opened?.path === path;
  const canWrite = editing && !opened?.readOnly && !busy;
  const command = catalog.skills.find(item => item.path === path);
  return <Stack gap="sm">
    {entries.length === 0 && <Text size="sm" c="dimmed">{tr('ui.no_files_of_this_type_in.fd9e8cfe')}</Text>}
    <Select comboboxProps={{withinPortal:false}} label={tr('ui.workspace_files.c0fc4001')} data={entries} searchable disabled={busy} rightSection={catalogLoading ? <span aria-hidden="true">…</span> : undefined} onDropdownOpen={refreshCatalog} nothingFoundMessage={tr('ui.no_matching_files.57c80543')}
      onChange={file => { if (file) run(() => load(file)); }}/>
    <TextInput label={tr('ui.workspace_relative_path.542ed3d3')} value={path} onChange={e => setPath(e.currentTarget.value)}
      placeholder={templates[kind]} disabled={busy}/>
    <Group>
      <Button onClick={() => run(() => load(path.trim()))} disabled={busy || !path.trim()}>{tr('ui.open.f290f916')}</Button>
      <FileButton onChange={file => { if (file) run(async () => {
        if (file.size > LIMIT) throw Error('ui.settings_file_exceeds_128_kib.6282f3cd');
        await load(path.trim());
        setContent(new TextDecoder('utf-8', {fatal:true}).decode(await file.arrayBuffer()));
      }); }}>{props => <Button {...props} variant="default" disabled={busy || !path.trim()}>{tr('ui.import_into_editor.08e8b6dc')}</Button>}</FileButton>
      {insertCommand && (command || catalog.recipes.includes(path)) &&
        <Button variant="light" disabled={busy} onClick={() => insertCommand(command ? '/skill '+command.name+' ' : '/recipe '+JSON.stringify(path)+' ')}>{tr('ui.insert_in_composer.e47b0777')}</Button>}
    </Group>
    {editing && <>
      <Textarea label={tr('ui.configuration_content.ed72c5b0')} value={content} onChange={e => setContent(e.currentTarget.value)}
        rows={10} disabled={!canWrite} styles={{input:{fontFamily:'monospace'}}}/>
      <Group>
        <Button disabled={!canWrite} onClick={() => run(async () => {
          await request(WORKSPACE, {action:'write',path,content,previous:opened.previous});
          setOpened({...opened, previous:content});
          setNotice(tr('ui.saved.2a4c3223'));
          await list();
        })}>{tr('ui.save.dba44ed3')}</Button>
        <Button variant="subtle" color="red" disabled={!canWrite || opened.previous == null}
          onClick={() => { if (confirm(tr('ui.delete_this_workspace_file.da292d05'))) run(async () => {
            await request(WORKSPACE, {action:'delete',path,previous:opened.previous});
            await load(path);
            await list();
          }); }}>{tr('ui.delete.3c8f5b36')}</Button>
      </Group>
    </>}
    <Text size="sm" role="status">{tr(notice)}</Text>
  </Stack>;
}

function MemoryReviewToggle({request,tr}) {
  const {busy,notice,run} = useOperation(tr);
  const path = '.goose/browser-hooks.json';
  const [file,setFile] = useState(null);
  const load = useCallback(async () => setFile(await request(WORKSPACE,{action:'read',path})),[request,path]);
  useEffect(()=>{run(load);},[run,load]);
  let enabled = false;
  let valid = true;
  try { enabled = !!JSON.parse(file?.content ?? '{}').review_durable_updates; }
  catch { valid = false; }
  return <Stack gap="xs" mb="sm">
    <Switch label={tr('ui.memory.review')} description={tr('ui.memory.review_description')}
      checked={enabled} disabled={!valid || !file || file.readOnly || busy}
      onChange={event=>{
        const checked = event.currentTarget.checked;
        run(async()=>{
          const current = JSON.parse(file.content ?? '{}');
          await request(WORKSPACE,{action:'write',path,previous:file.content,content:JSON.stringify({...current,review_durable_updates:checked},null,2)});
          await load();
        });
      }}/>
    {notice && <Text size="sm" role="status">{tr(notice)}</Text>}
  </Stack>;
}

function Memory({request, tr}) {
  const {busy, notice, setNotice, run} = useOperation(tr);
  const [overview, setOverview] = useState(null);
  const {entries={},metadata={},referenced=[],scope,candidates=[],undo=[],knowledge=[]} = overview || {};
  const [key, setKey] = useState(''), [value, setValue] = useState('');
  const [selected,setSelected] = useState(null);
  const load = useCallback(async () => {
    const data = await request(MEMORY,{action:'overview'});
    setOverview(data);
    return data.entries;
  },[request]);
  const review = (action,id) => run(async()=>{
    await request(MEMORY,{action,key:id});
    const saved = await load();
    if (selected) setValue(saved[selected] ?? '');
  });
  useEffect(() => { run(load); },[run,load]);
  const change = action => run(async () => {
    await request(MEMORY,{action,key,content:value});
    await load();
    if (action === 'forget') { setSelected(null); setKey(''); setValue(''); }
    else setSelected(key);
    setNotice(tr('ui.saved.2a4c3223'));
  });
  return <Stack gap="sm">
    <Text size="sm" c="dimmed">{tr('ui.settings.memory_description')+' '+tr('ui.memory.retention')}</Text>
    {referenced.length>0 && <Text size="sm">{tr('ui.memory.referenced')} · {referenced.join('、')}</Text>}
    {selected && <Text size="xs">{metadata[selected]?.source ?? 'unknown'} · {metadata[selected]?.session} {metadata[selected]?.turn}</Text>}
    {selected && metadata[selected]?.kind!=='workflow' && <Switch label={tr('ui.memory.auto')} description={scope ? tr('ui.memory.autoDetail')+' '+JSON.parse(scope).slice(2,4).join(' · ') : tr('ui.memory.sandboxOnly')}
      disabled={busy || !scope || entries[selected]!==value}
      checked={!!scope && metadata[selected]?.scope===scope}
      onChange={e=>{
        const action=e.currentTarget.checked?'allow-auto':'deny-auto';
        run(async()=>{await request(MEMORY,{action,key:selected,scope,revision:metadata[selected]?.revision??0});await load();});
      }}/>}
    {overview && !Object.keys(entries).length && <Text size="sm" c="dimmed">{tr('ui.no_local_memories_have_been_saved.3745ba7a')}</Text>}
    <Group align="end">
      <Select comboboxProps={{withinPortal:false}} label={tr('ui.encrypted_memories.8c87096c')} data={Object.keys(entries)} value={selected} searchable disabled={busy || !overview}
        onChange={item => { if (item) { setSelected(item); setKey(item); setValue(entries[item]); } }}/>
      <Button variant="default" disabled={busy} onClick={()=>run(load)}>{tr('ui.settings.refresh_memory')}</Button>
    </Group>
    <TextInput label={tr('ui.memory_key.db42391b')} value={key} disabled={busy} onChange={e => {setSelected(null);setKey(e.currentTarget.value);}}/>
    <Textarea label={tr('ui.memory_content.16a9f2db')} value={value} disabled={busy} onChange={e => setValue(e.currentTarget.value)} rows={4}/>
    <Group>
      <Button disabled={busy || !key.trim()} onClick={() => change('remember')}>{tr('ui.save.dba44ed3')}</Button>
      <Button color="red" variant="subtle" disabled={busy || !Object.hasOwn(entries,key)}
        onClick={() => { if (confirm(tr('ui.delete_this_memory.cd7b19e7'))) change('forget'); }}>{tr('ui.delete.3c8f5b36')}</Button>
    </Group>
    {undo.includes(key) && <Button variant="default" disabled={busy} onClick={()=>review('undo',key)}>{tr('ui.memory.undo')}</Button>}
    <Text fw={600}>{tr('ui.memory.candidates')}</Text>
    {overview && candidates.length === 0 && <Text size="sm" c="dimmed">{tr('ui.memory.no_candidates')}</Text>}
    {candidates.map(candidate=><Stack key={candidate.id} gap={4}>
      <Text fw={500}>{candidate.key} · {tr(candidate.kind === 'workflow' ? 'ui.memory.kind_workflow' : candidate.kind === 'knowledge' ? 'ui.memory.kind_knowledge' : 'ui.memory.kind_preference')}</Text>
      <Text size="xs" c="dimmed">{tr('ui.memory.source',{session:candidate.session,turn:candidate.turn})}</Text>
      <Code block>{candidate.content}</Code>
      {Object.hasOwn(entries,candidate.key) && <Text size="sm">{tr('ui.memory.replace')} · {entries[candidate.key]}</Text>}
      <Group>
        {candidate.stale && <Text size="sm">{tr('ui.memory.stale')}</Text>}
        <Button variant="default" disabled={busy || candidate.stale} onClick={()=>review('accept',candidate.id)}>{tr('ui.memory.accept')}</Button>
        <Button variant="subtle" disabled={busy} onClick={()=>review('dismiss',candidate.id)}>{tr('ui.memory.dismiss')}</Button>
      </Group>
    </Stack>)}
    <Text fw={600}>{tr('ui.memory.knowledge')}</Text>
    <Text size="sm" c="dimmed">{tr('ui.memory.knowledge_description')}</Text>
    {overview && knowledge.length === 0 && <Text size="sm" c="dimmed">{tr('ui.memory.knowledge_empty')}</Text>}
    {knowledge.map(note=><Stack key={note.id} gap={2} style={{border:'1px solid var(--mantine-color-default-border)',borderRadius:8,padding:8}}>
      <Text fw={500}>{note.title}</Text>
      <Text size="xs" c="dimmed">{note.kind} · {note.status}{note.verified ? ' · '+tr('ui.memory.knowledge_verified') : ''}{note.superseded_by ? ` · superseded_by ${note.superseded_by}` : ''}</Text>
      <Text size="sm">{String(note.content||'').slice(0,240)}</Text>
      {(note.sources||[]).length>0 && <Text size="xs" c="dimmed">{note.sources.join(' · ')}</Text>}
      <details>
        <summary>{tr('ui.memory.knowledge_review')}</summary>
        <Code block>{JSON.stringify(note, null, 2)}</Code>
        <Text size="xs" c="dimmed">{tr('ui.memory.knowledge_attestation_detail')}</Text>
        <Button size="xs" variant="default"
          disabled={busy || (!note.verified && (!(note.sources||[]).some(source=>String(source).trim()) || ['deprecated','archived','superseded','retracted'].includes(note.status)))}
          onClick={()=>{if(note.verified || confirm(tr('ui.memory.knowledge_verify_confirm')))run(async()=>{
            await request(MEMORY,{action:note.verified?'knowledge-unverify':'knowledge-verify',key:note.id,revision:note.revision});await load();
          });}}>{tr(note.verified?'ui.memory.knowledge_unverify':'ui.memory.knowledge_verify')}</Button>
      </details>
      <Group><Button variant="subtle" color="red" size="xs" disabled={busy} onClick={()=>{if(confirm(tr('ui.memory.knowledge_delete_confirm')))run(async()=>{await request(MEMORY,{action:'knowledge-forget',key:note.id});await load();});}}>{tr('ui.delete.3c8f5b36')}</Button></Group>
    </Stack>)}
    <Text size="sm" role="status">{tr(notice)}</Text>
  </Stack>;
}

function RemoteWorkspace({request, remoteSession, tr, kind}) {
  const {busy, notice, setNotice, run} = useOperation(tr);
  const [info, setInfo] = useState(null);
  const [route, setRoute] = useState(''), [mcp, setMcp] = useState('[]');
  const [path, setPath] = useState('');
  const apply = data => {
    setInfo(data);
    setRoute(data.options.files_route);
    setMcp(JSON.stringify(data.options.mcp, null, 2));
  };
  useEffect(() => { run(async () => apply(await request(REMOTE))); },[request,run]);
  const mcpSettings = kind === 'mcp';
  return <Stack gap="sm">
    {mcpSettings ? <><Text size="sm">{tr('ui.http_mcp_applies_the_next_time.0ab28756')}</Text>
    {info?.httpMcp === false && <Text size="sm">{tr('ui.the_server_does_not_advertise_http.dc9374df')}</Text>}
    <Textarea label={"HTTP MCP (JSON)"} description={tr('ui.secrets.mcp_example')}
      value={mcp} rows={5} disabled={busy || !info?.configured} onChange={e => setMcp(e.currentTarget.value)}/></>
    : <TextInput label={tr('ui.remote_file_service_route.f76fb6bc')} value={route} placeholder="/workspace-files"
      disabled={busy || !info?.configured} onChange={e => setRoute(e.currentTarget.value)}/>}
    <Button disabled={busy || !info?.configured} onClick={() => run(async () => {
      apply(await request(REMOTE,{action:'save', options:mcpSettings ? {mcp:parseMcpJson(mcp)} : {files_route:route.trim()}}));
      setNotice(tr('ui.saved.2a4c3223'));
    })}>{tr('ui.save.dba44ed3')}</Button>
    {!mcpSettings && <><Text size="sm">{tr('ui.the_server_administrator_enables_file_uploads.d26c6b72')}</Text>
    {!remoteSession && <Text size="sm">{tr('ui.select_a_remote_session_to_access.2d6a9f96')}</Text>}
    <TextInput label={tr('ui.remote_workspace_relative_path.25785f8a')} value={path} onChange={e => setPath(e.currentTarget.value)}
      disabled={busy || !remoteSession || !info?.options.files_route} placeholder=".agents/skills/example/SKILL.md"/>
    <FileButton onChange={file => { if (file) run(async () => {
      if (file.size > LIMIT) throw Error('ui.project_file_exceeds_128_kib.f42c1735');
      const bytes = [...new Uint8Array(await file.arrayBuffer())];
      const result = await request('_wasm_agent/settings/remote-upload', {sessionId:remoteSession, path:path.trim(), bytes});
      setNotice(result.path);
    }); }}>{props => <Button {...props} variant="default"
      disabled={busy || !remoteSession || !info?.options.files_route || !path.trim()}>{tr('ui.upload_to_remote_workspace.37656961')}</Button>}</FileButton></>}
    {notice && <Code block role="status">{tr(notice)}</Code>}
  </Stack>;
}

function RemoteRecipes({request, tr}) {
  const {busy, notice, setNotice, run} = useOperation(tr);
  const [entries, setEntries] = useState([]);
  const [id, setId] = useState(null);
  const [content, setContent] = useState('');
  const [shortcut, setShortcut] = useState('');
  const call = useCallback((action, params={}) => request('_wasm_agent/settings/remote-recipes',{action,...params}),[request]);
  const list = useCallback(async () => setEntries((await call('list')).recipes || []),[call]);
  const select = async item => {
    const yaml = item ? (await call('yaml',{recipe:item.recipe})).yaml : '';
    setId(item?.id ?? null);
    setContent(yaml);
    setShortcut(item?.slash_command ?? '');
  };
  useEffect(() => { run(list); },[run,list]);
  return <Stack gap="sm">
    <Select comboboxProps={{withinPortal:false}} label={tr('ui.remote_recipe_library.5a15f145')} data={entries.map(item=>({value:item.id,label:item.recipe.title || item.id}))}
      value={id} searchable disabled={busy} onChange={id=>run(()=>select(entries.find(item=>item.id===id)))}/>
    <Group>
      <Button variant="default" disabled={busy} onClick={()=>run(()=>select(null))}>{tr('ui.new_recipe.9824f94f')}</Button>
      <FileButton onChange={file=>{if(file)run(async()=>{
        if(file.size>LIMIT)throw Error('ui.recipe_exceeds_128_kib.794a8f9d');
        await select(null);
        setContent(new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer()));
      });}}>{props=><Button {...props} variant="default" disabled={busy}>{tr('ui.import_into_editor.08e8b6dc')}</Button>}</FileButton>
    </Group>
    <Textarea label="YAML / JSON" value={content} onChange={e=>setContent(e.currentTarget.value)} rows={8} disabled={busy}/>
    <Group>
      <Button disabled={busy || !content.trim()} onClick={()=>run(async()=>{
        let saved=await call('save',{id,content});
        if(saved.requiresReview){
          setNotice(tr('ui.goose_found_recipe_settings_that_need.71543ae8'));
          if(!confirm(tr('ui.goose_found_recipe_settings_that_need.dd7bccc8')))return;
          saved=await call('save',{id,content,acceptWarnings:true});
        }
        if(!saved.id)throw Error('ui.goose_did_not_return_a_recipe_id.b7abaaee');
        setId(saved.id);
        await list();
        setNotice(tr('ui.saved.2a4c3223'));
      })}>{tr('ui.save.dba44ed3')}</Button>
      <Button disabled={busy || !id} variant="subtle" color="red" onClick={()=>{
        if(confirm(tr('ui.delete_this_recipe_from_the_server.6ad24c81')))run(async()=>{await call('delete',{id});await select(null);await list();});
      }}>{tr('ui.delete.3c8f5b36')}</Button>
    </Group>
    <Group align="end">
      <TextInput label={tr('ui.recipe_shortcut.aef7596f')} value={shortcut} onChange={e=>setShortcut(e.currentTarget.value)} disabled={busy || !id}/>
      <Button variant="default" disabled={busy || !id} onClick={()=>run(async()=>{
        await call('shortcut',{id,command:shortcut.trim().replace(/^\//,'')});
        await list();
        setNotice(tr('ui.saved.2a4c3223'));
      })}>{tr('ui.save_shortcut.eafc3920')}</Button>
    </Group>
    <Text size="sm" role="status">{tr(notice)}</Text>
  </Stack>;
}

function LocalMcp({request,tr,companions}) {
  const {busy, notice, setNotice, run}=useOperation(tr);
  const [servers,setServers]=useState([]);
  const [config,setConfig]=useState('[]');
  const [server,setServer]=useState(null);
  useEffect(()=>{run(async()=>{
    const saved=await request('_wasm_agent/settings/mcp');
    setServers(saved);
    setConfig(JSON.stringify(saved,null,2));
    setServer(saved[0]?.name ?? null);
  });},[request,run]);
  const profile = servers.find(item=>item.name===server);
  const transports = rpcTransports(companions, tr);
  const transportNotice = rpcTransportNotice(companions, tr);
  const connection = profile?.connection || 'direct';
  const transportAvailable = transports.some(option=>option.value===connection);
  const save = async entries=>{
    const saved=await request('_wasm_agent/settings/mcp',{action:'save',servers:entries});
    setServers(saved);
    setConfig(JSON.stringify(saved,null,2));
    setServer(current=>saved.some(item=>item.name===current) ? current : saved[0]?.name ?? null);
    setNotice(tr('ui.saved.2a4c3223'));
  };
  return <Stack gap="sm">
    <Text size="sm" c="dimmed">{tr('ui.mcp.connection_description')}</Text>
    <Textarea label={"Streamable HTTP (JSON)"} description={tr('ui.secrets.mcp_example')}
      value={config} disabled={busy} rows={6} onChange={e=>setConfig(e.currentTarget.value)}/>
    <Button disabled={busy} onClick={()=>run(async()=>{
      await save(parseMcpJson(config));
    })}>{tr('ui.save.dba44ed3')}</Button>
    <Text size="sm"><Code>connection</Code> {tr('ui.mcp.connection_values')}</Text>
    {transportNotice && <Text size="sm" c="dimmed">{transportNotice}</Text>}
    <Group align="end">
      <Select comboboxProps={{withinPortal:false}} label={tr('ui.select_a_saved_mcp_server_to.3782d0af')} data={servers.map(item=>item.name)} value={server} disabled={busy} onChange={setServer}/>
      {profile && <Select comboboxProps={{withinPortal:false}} label={tr('ui.connection.14970c1f')} data={transports} value={transportAvailable ? connection : null}
        placeholder={tr('ui.proxy.unavailable')} allowDeselect={false}
        disabled={busy || config!==JSON.stringify(servers,null,2)} onChange={connection=>run(()=>save(servers.map(item=>item.name===server?{...item,connection}:item)))}/>}
      <Button variant="default" disabled={busy||!profile||!transportAvailable} onClick={()=>run(async()=>{
        const reply=await request('_wasm_agent/settings/mcp-test',{server});
        setNotice((reply.tools||[]).map(tool=>tool.name).join(', ')||tr('ui.no_tools_available.281d8c87'));
      })}>{tr('ui.test_connection.565432cb')}</Button>
    </Group>
    <Text size="sm" role="status">{tr(notice)}</Text>
  </Stack>;
}

function RemoteSkills({request,tr,remoteSession}) {
  const {busy,notice,setNotice,run}=useOperation(tr);
  const [skills,setSkills]=useState([]);
  const [path,setPath]=useState(null);
  const [name,setName]=useState(''), [description,setDescription]=useState(''), [content,setContent]=useState('');
  const call=useCallback((action,params={})=>request('_wasm_agent/settings/remote-skills',{sessionId:remoteSession,action,...params}),[remoteSession,request]);
  const load=useCallback(async()=>setSkills((await call('list')).sources||[]),[call]);
  const select=skill=>{
    setPath(skill?.path||null);
    setName(skill?.name||'');
    setDescription(skill?.description||'');
    setContent(skill?.content||'');
  };
  useEffect(()=>{if(remoteSession)run(load);},[run,load,remoteSession]);
  const editable=!path||skills.some(skill=>skill.path===path&&skill.writable&&!skill.global);
  return <Stack gap="sm">
    <Text size="sm">{tr('ui.remote_skills_are_written_to_the.b543e9b4')}</Text>
    {!busy && !skills.length && <Text size="sm" c="dimmed">{tr('ui.goose_returned_no_skills_check_the.c61ba13a')}</Text>}
    <Button variant="default" disabled={busy} onClick={()=>run(load)}>{tr('ui.refresh.5f451c71')}</Button>
    <Select comboboxProps={{withinPortal:false}} label={tr('ui.remote_skills.da1fe01a')} searchable value={path} disabled={busy||!skills.length}
      data={skills.map(skill=>({value:skill.path,label:skill.global?skill.name+' · Global':skill.name}))}
      onChange={id=>select(skills.find(skill=>skill.path===id))}/>
    <Button variant="default" disabled={busy} onClick={()=>select(null)}>{tr('ui.new_skill.467910ac')}</Button>
    <TextInput label={tr('ui.skill_name.d8ac7c87')} value={name} disabled={busy||!editable} onChange={e=>setName(e.currentTarget.value)}/>
    <TextInput label={tr('ui.skill_description.4f84e86d')} value={description} disabled={busy||!editable} onChange={e=>setDescription(e.currentTarget.value)}/>
    <Textarea label={tr('ui.skill_content.7c7215c1')} value={content} disabled={busy||!editable} rows={8} onChange={e=>setContent(e.currentTarget.value)}/>
    <Group>
      <Button disabled={busy||!editable||!name.trim()||!description.trim()} onClick={()=>run(async()=>{
        const result=await call(path?'update':'create',{path,name,description,content});
        await load();
        if(result.source)select(result.source);
        setNotice(tr('ui.saved.2a4c3223'));
      })}>{tr('ui.save.dba44ed3')}</Button>
      <Button variant="subtle" color="red" disabled={busy||!editable||!path} onClick={()=>{
        if(confirm(tr('ui.delete_the_remote_project_skill_and.89279928')))run(async()=>{
          await call('delete',{path});select(null);await load();
        });
      }}>{tr('ui.delete.3c8f5b36')}</Button>
    </Group>
    <Text size="sm" role="status">{tr(notice)}</Text>
  </Stack>;
}

function RemoteExtensions({request,tr,remoteSession}) {
  const {busy,notice,run}=useOperation(tr);
  const [catalog,setCatalog]=useState(null);
  const [choice,setChoice]=useState(null);
  const call=useCallback((action,key)=>request('_wasm_agent/settings/remote-extensions',{action,key,sessionId:remoteSession}),[remoteSession,request]);
  const load=useCallback(async()=>setCatalog(await call('list')),[call]);
  useEffect(()=>{run(load);},[remoteSession,run,load]);
  return <Stack gap="sm">
    <Text size="sm" c="dimmed">{tr('ui.settings.remote_extensions_description')}</Text>
    <Button variant="default" disabled={busy} onClick={()=>run(load)}>{tr('ui.load_native_extensions.fe4e2796')}</Button>
    {catalog && <>
      <Group align="end">
        <Select comboboxProps={{withinPortal:false}} label={tr('ui.extensions_configured_on_the_server.59dd75ce')} data={catalog.installed.map(e=>({value:e.key,label:e.name}))}
          disabled={busy} value={choice} onChange={setChoice}/>
        <Button disabled={busy||!choice} onClick={()=>run(async()=>{await call('add',choice);setChoice(null);await load();})}>{tr('ui.add_to_this_session.f6ec61e5')}</Button>
      </Group>
      {catalog.active.map(e=><Group key={e.key} justify="space-between">
        <Text size="sm">{e.name}</Text>
        <Button variant="subtle" disabled={busy} onClick={()=>run(async()=>{await call('remove',e.key);await load();})}>{tr('ui.remove_from_this_session.f9767175')}</Button>
      </Group>)}
    </>}
    <Text size="sm" role="status">{tr(notice)}</Text>
  </Stack>;
}
