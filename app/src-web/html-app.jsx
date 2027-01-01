import {isModelOutputLimit} from './designer-activity.mjs';
import {AppWorkspace,SessionChoice,useAppWorkspace} from './app-workspace.jsx';
import {debugLog, levels} from './debug-log.mjs';
import {workspaceRoot} from './plugin-inspect.js';
import {removeRun} from './app-session.mjs';
import {taskPrompt} from './task-skills.js';
import {Icon} from './icon.jsx';
import {ProjectContext} from './project-runtime.jsx';

import {appStream} from './preview.mjs';
import {approvalChild,commandInfo} from './review.mjs';
import {miniAppRequest,dispatchMiniApp,completedDesignReply} from './app-entry.mjs';
import {CapabilityDialog} from './capability-dialog.jsx';

import {DocumentDialog} from './document-dialog.jsx';
import { changeSession, linked, verifySession } from './cloud-session.js';
import { CloudGate } from './cloud-gate.jsx';
import {flushSync} from 'react-dom';
import {matchingDelegates, recipientPrefix, delegateAddress} from './acp-mention.mjs';
import {NetworkSettings} from './network-settings.jsx';
import {Maintenance} from './maintenance.jsx';
import {Connections} from './connections.jsx';
import {Backup} from './backup.jsx';
import {CredentialStore} from './credential-store.jsx';
import {ProviderBudget} from './provider-budget.jsx';
import {StorageUsage} from './storage-usage.jsx';
import {ToolPanel} from './tool-panel.jsx';
import {ToolPackages,usePackages} from './tool-packages.jsx';
import {createPluginCalls} from './plugin-calls.mjs';
import {createPluginInstances} from './plugin-instances.mjs';
import {workspaceTransition,restoreWorkspaceBeforeExpose} from './workspace-transition.mjs';
import {revokeWorkspaceFiles} from './plugin-workspace-reader.mjs';
import {bindPluginVault,bindToolHost,editorPackage,isEnabledPlugin,packages,watchPackages} from './tool-registry.js';
import {disconnectTool,awaitToolPort} from './tool-rpc.js';
import {forgetBinaryState,invokeBinary} from './plugin-binary.js';
import {SystemOneRoutingSettings} from './system-one.jsx';
import {bindProxyMounter} from './proxy-scheme.js';
import {useCompanions,CompanionSettings} from './companions.jsx';
import React, {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {HtmlView} from './html-view.js';
import {MantineProvider, Popover, Button, ActionIcon, Combobox, TextInput, Loader, Modal, Tabs, Select, Switch, useCombobox} from '@mantine/core';
import {AcpSettings,acpSettings} from './acp-settings.jsx';
import {BackgroundJobs} from './background-jobs.jsx';
import {WorkspaceSettings} from './workspace-settings.jsx';
import {ProviderDialog} from './provider-dialog.jsx';
import {ReportDialog as TableReportDialog} from './table-report.jsx';
import {Sessions, Transcript, Activity, Permission, TaskPlan} from './conversation.jsx';
import {bindVoiceCatalog,createVoiceController,stripMarkdown} from './voice-controller.mjs';
import {VoiceSettings} from './voice-settings.jsx';
import {InfoHeading} from './info-tip.jsx';

const defaults={openai:'https://api.openai.com/v1',anthropic:'https://api.anthropic.com',chatgptplan:'https://api.openai.com/v1',google:'https://generativelanguage.googleapis.com/v1beta',openrouter:'https://openrouter.ai/api/v1',responses:'https://api.openai.com/v1',cloudflaredecision:'https://api.cloudflare.com/client/v4/accounts/ACCOUNT_ID/ai/v1'};
const initial={reportSource:null,client:null,busy:false,snapshot:null,prefs:{light:false,idle_minutes:15},status:'ui.locked.4bd7d013',prompt:'',stream:'',sidebar:false,dialog:'',provider:{},providerAction:'setup',providerOriginal:{},acp:{servers:[],selected:''},model:'',appliedModel:'',effort:'',catalog:[],modelQuery:'',profiles:null,passkeys:[],backupPending:false,workspaceName:'ui.sandbox.05fdf304',workspaceEpoch:0,recovery:'',recoveryDescription:'',pending:[],optimistic:{},forceLocal:false};

function ReviewHistory({request,tr,busy}) {
  const [rows,setRows]=useState(null);
  const [error,setError]=useState('');
  const load=async()=>{
    try{setRows(await request('_wasm_agent/settings/reviews',{}));setError('');}
    catch(e){setError(e.message);}
  };
  return <div>
    <p>{tr('ui.reviewer.info')}</p>
    <Button variant="default" disabled={busy} onClick={load}>{tr('ui.reviewer.history')}</Button>
    {error && <p role="alert">{error}</p>}
    {rows?.length===0 && <p>{tr('ui.reviewer.empty')}</p>}
    {rows?.map((row,i)=><p key={i}>{new Date(row.at).toLocaleString(document.documentElement.lang)} · {row.tool} · {tr('ui.reviewer.'+row.source)}</p>)}
  </div>;
}

function OptimizePanel({request,tr,busy}) {
  const [data,setData]=useState(null);
  const [routingBySlug,setRoutingBySlug]=useState({});
  useEffect(()=>{load();},[]);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const call=async params=>{
    try{const result=await request('_wasm_agent/settings/optimize',params);setError('');return result;}
    catch(e){setError(e.message);return null;}
  };
  const load=async()=>{const result=await call({action:'list'});if(result)setData(result);};
  const review=async()=>{const result=await call({action:'review'});if(result){setNotice(result.report||'');await load();}};
  const enable=async draft=>{
    const routingPhrase=(routingBySlug[draft.slug]||'').trim();
    const result=await call({action:'enable',slug:draft.slug,routingPhrase,expectedSha256:draft.sha256});
    if(result){setRoutingBySlug(current=>{const next={...current};delete next[draft.slug];return next;});setNotice(tr('ui.optimize.enabled',{path:result.enabled||''}));await load();}
  };
  const reject=async slug=>{
    const result=await call({action:'reject',slug});
    if(result){setNotice(tr('ui.optimize.rejected',{slug}));await load();}
  };
  const disable=async slug=>{
    const result=await call({action:'disable',slug});
    if(result){setNotice(tr('ui.optimize.disabled',{slug}));await load();}
  };
  return <div>
    <InfoHeading text={tr('ui.optimize.title')} hint={tr('ui.optimize.hint')} size="md"/>
    <Button variant="default" disabled={busy} onClick={review}>{tr('ui.optimize.review')}</Button>{' '}
    <Button variant="default" disabled={busy} onClick={load}>{tr('ui.optimize.refresh')}</Button>
    {error && <p role="alert">{error}</p>}
    {notice && (notice.includes('\n') ? <details className="collapsed-block"><summary>{tr('ui.collapse.command_result',{count:notice.split('\n').length})}</summary><pre>{notice}</pre></details> : <pre>{notice}</pre>)}
    {data && data.drafts.length===0 && <p>{tr('ui.optimize.empty')}</p>}
    {data?.drafts.map(draft=><div key={draft.slug} className="settings-block">
      <p><strong>{draft.slug}</strong> · {tr('ui.optimize.successes',{ok:draft.successes,total:draft.episodes})}</p>
      <details><summary>{tr('ui.optimize.evidence')}</summary>
        <p>{tr('ui.optimize.bound_tools')}：{draft.bound_tools.join(', ')}</p>
        <p>{tr('ui.optimize.signature')}：{draft.signature}</p>
        <p>{tr('ui.optimize.intents')}：{draft.intents.join('；')}</p>
        <p>{tr('ui.optimize.constraint')}：{draft.constraint}</p>
        <p>SHA-256：{draft.sha256}</p>
        {draft.content && <details><summary>{tr('ui.optimize.content')}</summary><pre>{draft.content}</pre></details>}
      </details>
      <label>
        {tr('ui.optimize.routing_phrase')}
        <input type="text" maxLength={160} disabled={busy}
          value={routingBySlug[draft.slug]||''}
          onChange={event=>setRoutingBySlug(current=>({...current,[draft.slug]:event.target.value}))} />
      </label>
      <p>{tr('ui.optimize.routing_warning')}</p>
      <Button variant="default" disabled={busy} onClick={()=>enable(draft)}>{tr('ui.optimize.enable')}</Button>{' '}
      <Button variant="subtle" color="red" disabled={busy} onClick={()=>{if(confirm(tr('ui.optimize.reject_confirm',{slug:draft.slug})))reject(draft.slug);}}>{tr('ui.optimize.reject')}</Button>
    </div>)}
    {data?.enabled.map(slug=><p key={slug}>{tr('ui.optimize.enabled',{path:'.goose/recipes/'+slug+'.yaml'})}{' '}
      <Button variant="default" disabled={busy} onClick={()=>disable(slug)}>{tr('ui.optimize.disable')}</Button></p>)}
  </div>;
}

bindVoiceCatalog(packages);

export function HtmlApp({AcpClient, i18n}) {
  const [data,setData]=useState(()=>({...initial,prefs:{...initial.prefs,locale:i18n.currentLocale()}})), ref=useRef(data), activity=useRef(Date.now()), history=useRef([]), historyIndex=useRef(-1), draft=useRef(''), scroll=useRef({follow:true,loading:false}), explicitLocale=useRef(false), dialogs=useRef({});
  const recoveryInput=useRef(null);
  const availableCompanions=useCompanions();
  const [editorOpen,setEditorOpen]=useState(false),editorDirty=useRef(false);
  const [sidebarCollapsed,setSidebarCollapsed]=useState(false);
  const [listening,setListening]=useState(false),[speaking,setSpeaking]=useState(false);
  const voiceJob=useRef(null), [voiceEpoch,bumpVoice]=useState(0);
  const voice=React.useMemo(()=>createVoiceController(data.client),[data.client]);
  const cancelVoice=useCallback(()=>{const job=voiceJob.current;voiceJob.current=null;job?.cancel();setListening(false);setSpeaking(false);},[]);
  const [panelRatio,setPanelRatio]=useState(0.48);
  const [resizing,setResizing]=useState(false);
  const layoutRef=useRef(null);
  const updatePanelWidth=clientX=>{
    const layout=layoutRef.current;
    const main=layout?.querySelector('main');
    if(!layout||!main)return;
    const bounds=layout.getBoundingClientRect();
    const available=bounds.right-main.getBoundingClientRect().left;
    if(available>0)setPanelRatio(Math.max(0.2,Math.min(0.8,(bounds.right-clientX)/available)));
  };
  const tools=usePackages(),enabledTools=tools.filter(row=>isEnabledPlugin(row)&&row.view);
  const [headlessRevisions,setHeadlessRevisions]=useState([]);
  const [ownedInstances,setOwnedInstances]=useState([]), owners=useRef(null);
  // Connection-proxy plugins mount headless on first routed request.
  useEffect(()=>bindProxyMounter(pkg=>{
    setHeadlessRevisions(current=>current.includes(pkg.revision)?current:[...current,pkg.revision]);
  }),[]);
  const [launchGenerations,setLaunchGenerations]=useState({});
  const restartPlugin=id=>setLaunchGenerations(current=>({...current,[id]:(current[id]??0)+1}));
  const [selectedId,setSelectedTool]=useState(editorPackage.id);
  const selectedTool=enabledTools.find(row=>row.id===selectedId)||editorPackage;
  const activeTool=useRef(selectedTool),cancelTool=useRef(()=>{}), pluginCalls=useRef(null);
  const closeToolPanel=useCallback(()=>{cancelTool.current();setEditorOpen(false);},[]);
  // A plugin is running while its panel is open or its headless frame is
  // mounted for agent calls. Closing the panel unmounts the visible frame
  // (iframe, listeners, blob URL, RPC port all released by ToolPanel
  // cleanup); headless frames stay mounted by design until force-closed.
  const runningPluginIds=[...new Set([
    ...(editorOpen?[selectedTool.id]:[]),
    ...ownedInstances.map(item=>item.id),
    ...enabledTools.filter(pkg=>headlessRevisions.includes(pkg.revision)).map(pkg=>pkg.id),
  ])];
  const forceClosePlugin=id=>{
    const pkg=tools.find(row=>row.id===id);
    if(!pkg)return;
    if(id===editorPackage.id && !discardEditor())return;
    pluginCalls.current?.cancel(pkg.revision);
    owners.current?.remove(item=>item.revision===pkg.revision);
    disconnectTool(pkg.revision);
    forgetBinaryState(pkg.revision);
    setHeadlessRevisions(current=>current.filter(revision=>revision!==pkg.revision));
    if(selectedTool.id===id)setEditorOpen(false);
    restartPlugin(id);
  };
  activeTool.current=selectedTool;
  const selectTool=id=>{
    cancelTool.current();
    setSelectedTool(id);
    const pkg=enabledTools.find(row=>row.id===id);
    if(pkg?.headless)setHeadlessRevisions(current=>current.includes(pkg.revision)?current:[...current,pkg.revision]);
  };
  const tr=useCallback((x,args)=>i18n.t(x,args),[i18n]);
  useLayoutEffect(()=>()=>{if(data.client)revokeWorkspaceFiles(data.client);},[data.client]);
  const discardEditor=useCallback(()=>!editorDirty.current||confirm(tr('ui.editor.discard')),[tr]);
  useEffect(()=>{
    setHeadlessRevisions([]);
    if(!data.client)return;
    // Bind early so background-ticket plugin provision (from chat, before
    // any panel/settings visit) can resolve launch config and vault state.
    bindPluginVault(data.client);
    const calls=createPluginCalls();
    pluginCalls.current=calls;
    const instances=createPluginInstances({change:setOwnedInstances,dispose:item=>{
      calls.cancel(item.revision,item.scope);
      disconnectTool(item.key);
      forgetBinaryState(item.key);
    }});
    owners.current=instances;
    const unwatchInstances=watchPackages(rows=>instances.remove(item=>!rows.some(pkg=>
      pkg.revision===item.revision&&isEnabledPlugin(pkg))));
    const unbind=bindToolHost(async ({pkg,tool},args,signal,scope=null)=>{
      const enabled=rows=>rows.some(row=>row.id===pkg.id&&isEnabledPlugin(row)&&row.revision===pkg.revision);
      const unwatch=watchPackages(rows=>{if(!enabled(rows))calls.cancel(pkg.revision);});
      const reveal=!scope && !!pkg.view && (!pkg.headless || (pkg.canvas && tool.name.startsWith('canvas_')));
      try {
        return await calls.run(pkg,reveal,signal,async (current,abort)=>{
          if(!enabled(packages()))throw Error('ui.tools.unavailable');
          const instance=scope?instances.get(pkg,scope):null;
          if(pkg.artifact)return invokeBinary(pkg,args,current,instance?.key??pkg.revision);
          if(reveal && activeTool.current.id!==pkg.id && !discardEditor())throw Error('ui.tools.cancelled');
          if(!scope && pkg.headless)setHeadlessRevisions(list=>list.includes(pkg.revision)?list:[...list,pkg.revision]);
          if(reveal){
            cancelTool.current=abort;
            setSelectedTool(pkg.id);
            setEditorOpen(true);
          }
          try{
            const call=await awaitToolPort(pkg,current,instance?.key??pkg.revision);
            return await call(tool.name,args,current);
          }finally{
            if(cancelTool.current===abort)cancelTool.current=()=>{};
          }
        },scope);
      }finally{unwatch();}
    },scope=>{calls.cancel(undefined,scope);instances.remove(item=>item.scope===scope);});
    return()=>{unbind();unwatchInstances();calls.cancel();instances.remove(()=>true);owners.current=null;pluginCalls.current=null;};
  },[data.client,data.workspaceEpoch,discardEditor]);
  const pluginWorkspace=String(data.workspaceEpoch),changingWorkspace=useRef(false);
  const changeWorkspace=async select=>{
    if(changingWorkspace.current || !discardEditor())return;
    const client=ref.current.client;
    if(!client)return;
    changingWorkspace.current=true;
    try{await workspaceTransition(client,()=>select(client),()=>ref.current.client===client,name=>{
      // The basename and persisted settings do not identify an execution
      // context. Stop every old runtime before opening the next workspace.
      revokeWorkspaceFiles(client);
      pluginCalls.current?.cancel();
      owners.current?.remove(()=>true);
      for(const pkg of packages()){
        disconnectTool(pkg.revision);
        forgetBinaryState(pkg.revision);
      }
      setHeadlessRevisions([]);
      closeToolPanel();
      update(current=>({workspaceName:name,workspaceEpoch:current.workspaceEpoch+1}));
    },name=>update({workspaceName:name}));}
    finally{changingWorkspace.current=false;}
  };
  const catalogLoading=useRef(false);
  const [attachments,setAttachments]=useState({});
  const [online,setOnline]=useState(navigator.onLine);
  const [commands,setCommands]=useState([]);
  const [allowJS,setAllowJS]=useState(()=>globalThis.wasmAgentJavaScriptEnabled?.()===true);
  useEffect(()=>{
    const sync=()=>setAllowJS(globalThis.wasmAgentJavaScriptEnabled()===true);
    window.addEventListener('wasm-agent-javascript-change',sync);
    return ()=>window.removeEventListener('wasm-agent-javascript-change',sync);
  },[]);
  const [browserOptions,setBrowserOptions]=useState(()=>{try{return JSON.parse(localStorage.getItem('wasm-agent-browser-controller')) || {};}catch{return {};}});
  const saveBrowserOption=(key,value)=>setBrowserOptions(current=>{const next={...current,[key]:value};localStorage.setItem('wasm-agent-browser-controller',JSON.stringify(next));return next;});
  const [commandReply,setCommandReply]=useState('');
  const [search,setSearch]=useState({open:false,query:'',results:[],searched:false,busy:false,error:''});
  const [debugFailed,setDebugFailed]=useState(false);
  useLayoutEffect(()=>{
    setDebugFailed(false);
    const client=data.client;
    if (!client || !data.prefs.debug_enabled) return;
    const folder=client.localWorkspaceFolder();
    const detach=debugLog.attach(async()=>{
      if (ref.current.client!==client || client.localWorkspaceFolder()!==folder) return null;
      // A different unlocked tab may have disabled diagnostics while this tab
      // was suspended. Read the encrypted preference again before disk I/O.
      const prefs=JSON.parse(client.preferences());
      if (!prefs.debug_enabled || prefs.debug_level!==ref.current.prefs.debug_level) return null;
      return workspaceRoot(true,folder);
    },setDebugFailed,data.prefs.debug_level);
    globalThis.wasmAgentDebugBridge=debugLog.bridge;
    globalThis.wasmAgentTraceCapture=debugLog.capture;
    globalThis.wasmAgentTraceRpc=debugLog.rpc;
    return ()=>{
      delete globalThis.wasmAgentDebugBridge;
      delete globalThis.wasmAgentTraceCapture;
      delete globalThis.wasmAgentTraceRpc;
      detach();
    };
  },[data.client,data.workspaceEpoch,data.prefs.debug_enabled]);
  useLayoutEffect(()=>{debugLog.setLevel(data.prefs.debug_level);},[data.prefs.debug_level]);
  useEffect(()=>{
    const client=data.client;
    if(!client)return;
    const syncDebug=e=>{
      if(e.key && e.key!=='wasm-agent/vault/v1')return;
      if(ref.current.client!==client)return;
      try{
        const latest=JSON.parse(client.preferences());
        const prefs=ref.current.prefs;
        if(!latest.debug_enabled)debugLog.detach();
        else if(latest.debug_level!==prefs.debug_level)debugLog.setLevel(latest.debug_level);
        if(latest.debug_enabled!==prefs.debug_enabled || latest.debug_level!==prefs.debug_level)
          update({prefs:{...prefs,debug_enabled:latest.debug_enabled,debug_level:latest.debug_level}});
      }catch{
        debugLog.detach();
        update({prefs:{...ref.current.prefs,debug_enabled:false}});
      }
    };
    addEventListener('storage',syncDebug);
    return()=>removeEventListener('storage',syncDebug);
  },[data.client]);
  const modelCombo=useCombobox();
  const update=useCallback(change=>{const next={...ref.current,...(typeof change==='function'?change(ref.current):change)};ref.current=next;setData(next);},[]);
  const report=useCallback((e,interrupted=false)=>{
    const raw=String(e?.message||e);
    const mapped=isModelOutputLimit(e)?'ui.provider.output_limit':{'API key is empty or contains characters not allowed in an HTTP header':'ui.provider.error_empty_key','model name is empty':'ui.provider.error_empty_model','profile name is empty':'ui.provider.error_empty_name','invalid recovery key':'ui.error.invalid_recovery_key'}[raw]||raw;
    const error=interrupted?tr('ui.provider.stream_interrupted',{reason:tr(mapped)}):mapped;
    update({status:mapped,error});
  },[tr,update]);
  const run=useCallback(fn=>Promise.resolve().then(fn).catch(report),[report]);
  const state=useCallback(()=>JSON.parse(ref.current.client.state()),[]);
  const refresh=useCallback(()=>{if(!ref.current.client)return;const snapshot=state();update({snapshot,status:snapshot.warning||tr('ui.unlocked_state.368ce5a9',{state:tr(snapshot.running?'ui.running.60850418':'ui.ready.68ddad7f')})});},[state,update,tr]);
  const request=useCallback((method,params={})=>{
    const invoke=()=>ref.current.client.request(method,JSON.stringify(params));
    const component=method.includes('/background')?'background':method.includes('/mcp')?'mcp':
      method.includes('/acp')?'acp':method.includes('remote-recipes')?'recipe':
      method.includes('remote-skills')?'skill':method.includes('remote-upload')?'file':
      method.includes('remote-extensions')?'plugin':method.includes('model-routes')?'route':
      method.startsWith('session/')||method.includes('/session/')?'session':
      method.startsWith('_wasm_agent/settings/')?'diagnostics':null;
    return component?debugLog.run(component,params.sessionId,params.id,invoke):invoke();
  },[]);
  const scoped=async fn=>{if(ref.current.busy||ref.current.cloudClosing)return;update({busy:true});try{await fn();}finally{if(ref.current.client)update({busy:!!state().running});else update({busy:false});}};
  const [newBackend,setNewBackend]=useState(null);
  const apps=useAppWorkspace({tr,client:data.client,id:data.snapshot?.active,remote:data.snapshot?.backend==='goose',request,refresh,scoped,state,update,report});
  // App chat is scoped to its own run. Never bring a draft from the source
  // conversation into an app session (or send it with a workflow action).
  const appDrafts=useRef(new Map()), draftOwner=useRef('');
  useEffect(()=>{const onChange=()=>{
    const job=voiceJob.current;
    if(job){try{if(voice.route(job.lane).key!==job.key || !voice.available(job.lane))cancelVoice();}catch{cancelVoice();}}
    bumpVoice(n=>n+1);
  };
    const visibility=()=>{if(document.hidden&&voiceJob.current?.lane==='stt')cancelVoice();};
    document.addEventListener('visibilitychange',visibility);
    const storage=e=>{if(!e.key||e.key==='wasm-agent/vault/v1'||e.key==='wasm-agent-ui-tools-v1')onChange();};
    addEventListener('wasm-agent-voice-settings-changed',onChange);addEventListener('wasm-agent-tool-registry',onChange);
    addEventListener('storage',storage);addEventListener('pagehide',cancelVoice);
    return ()=>{document.removeEventListener('visibilitychange',visibility);removeEventListener('wasm-agent-voice-settings-changed',onChange);removeEventListener('wasm-agent-tool-registry',onChange);
      removeEventListener('storage',storage);removeEventListener('pagehide',cancelVoice);};
  },[voice,cancelVoice]);
  const voiceCan=React.useMemo(()=>({stt:voice.available('stt'),tts:voice.available('tts')}),[voice,voiceEpoch,tools,availableCompanions]);
  useLayoutEffect(()=>{cancelVoice();return cancelVoice;},[cancelVoice,data.client,data.snapshot?.active,apps.id,!!apps.show,!!apps.current?.design]);
  const onVoice=(lane,raw)=>{
    const activeJob=voiceJob.current;
    if(activeJob){if(activeJob.lane===lane){if(lane==='stt'&&!activeJob.processing){activeJob.stop?.();activeJob.processing=true;setListening('processing');}else cancelVoice();}return;}
    const client=data.client,id=state().active,owner=draftOwner.current,lang=data.prefs.locale==='en'?'en-US':'zh-TW';
    const text=lane==='tts'?stripMarkdown(raw):'';
    if(!client || lane==='tts'&&!text)return;
    const ctl=new AbortController(),job={lane,cancel:()=>ctl.abort()};
    const finishVoice=debugLog.start(lane,id);
    const done=e=>{
      finishVoice(!e?'completed':e.name==='AbortError'?'cancelled':'failed');
      if(voiceJob.current!==job)return;
      voiceJob.current=null;setListening(false);setSpeaking(false);
      if(!e||e.name==='AbortError'||ref.current.client!==client)return;
      const key=String(e?.message||e);
      update({error:key.startsWith('ui.voice.')&&/^ui\.voice\.[a-z_]+$/.test(key)?key:e.name==='NotAllowedError'?'ui.voice.mic_denied':'ui.voice.operation_failed'});
    };
    voiceJob.current=job;
    try{
      job.key=voice.route(lane).key;
      const opts={fallbackLang:lang,signal:ctl.signal,expectedRouteKey:job.key};
      if(lane==='stt'){
        const rec=voice.listen({...opts,onProcessing:()=>{if(voiceJob.current===job){job.processing=true;setListening('processing');}}});job.stop=rec.stop;setListening(true);
        rec.result.then(text=>{if(voiceJob.current===job&&ref.current.client===client&&state().active===id&&draftOwner.current===owner)
          update(x=>({prompt:x.prompt?x.prompt+' '+text:text}));done();},done);
      }else{setSpeaking(true);voice.speak({...opts,text}).then(()=>done(),done);}
    }catch(e){done(e);}
  };
  const designerSubmit=useRef(null);
  useLayoutEffect(()=>{
    if(!data.client){appDrafts.current.clear();draftOwner.current='';return}
    if(apps.loading)return;
    const owner=apps.run?.id||(apps.current?.design?apps.id:'');
    if(draftOwner.current===owner)return;
    const {prompt,compact}=ref.current;
    appDrafts.current.set(draftOwner.current,{prompt,compact});
    draftOwner.current=owner;
    historyIndex.current=-1;draft.current='';
    update(appDrafts.current.get(owner)||{prompt:apps.current?.design?.draft||'',compact:false});
  },[apps.loading,apps.run,apps.id,apps.current,data.client,update]);
  const [jobToOpen,setJobToOpen]=useState(()=>new URLSearchParams(location.hash.slice(1)).get('background'));
  const openBackground=useCallback(async (id,original=false)=>{
    await request('_wasm_agent/background/open',{
      id, original, title:tr('ui.background.session_title'), fallback:tr('ui.background.run_failed'), toolFailure:tr('BG_TOOL_CALLS_UNEXECUTED'),
    });
    scroll.current.follow=true;
    update({dialog:''});
    refresh();
  },[request,update,tr,refresh]);
  useEffect(()=>{
    if(!data.client)return;
    const client=data.client;
    let cancelled=false, syncing=false;
    const sync=async()=>{
      if(cancelled||syncing||ref.current.cloudClosing||ref.current.client!==client||ref.current.busy||ref.current.snapshot?.running)return;
      syncing=true;
      try {
        const result=JSON.parse(await client.request('_wasm_agent/background/sync',JSON.stringify({title:tr('ui.background.session_title'),fallback:tr('ui.background.run_failed'),toolFailure:tr('BG_TOOL_CALLS_UNEXECUTED')})));
        if(!cancelled&&ref.current.client===client&&result.imported)refresh();
      } catch(error) { console.warn('Background session synchronization failed:',error); }
      finally { syncing=false; }
    };
    void sync();
    const timer=setInterval(sync,15000);
    return()=>{cancelled=true;clearInterval(timer);};
  },[data.client,refresh,tr]);
  useEffect(()=>{
    const hash=()=>setJobToOpen(new URLSearchParams(location.hash.slice(1)).get('background'));
    const message=event=>{
      if(event.source===navigator.serviceWorker.controller&&event.data?.type==='wasm-agent-job-open')
        setJobToOpen(event.data.id);
    };
    window.addEventListener('hashchange',hash);
    navigator.serviceWorker?.addEventListener('message',message);
    return ()=>{
      window.removeEventListener('hashchange',hash);
      navigator.serviceWorker?.removeEventListener('message',message);
    };
  },[]);
  useEffect(()=>{
    if(!jobToOpen||!data.client||data.busy||data.snapshot?.running)return;
    setJobToOpen(null);
    if(new URLSearchParams(location.hash.slice(1)).get('background')===jobToOpen)
      window.history.replaceState(null,'',location.pathname+location.search);
    void run(()=>openBackground(jobToOpen));
  },[jobToOpen,data.client,data.busy,data.snapshot?.running,openBackground,run]);
  const follow=()=>{if(!scroll.current.follow)return;requestAnimationFrame(()=>{const el=document.querySelector('.conversation-scroll');if(el)el.scrollTo(0,el.scrollHeight);});};
  const onEvent=raw=>{const frame=JSON.parse(raw);debugLog.frame(frame);if(frame.method==='_wasm_agent/model_route'){const route=frame.params;const reason=route.demand?(' · '+tr('ui.routes.selection_reason',{minimum:route.demand.minimum,objective:tr('ui.routes.objective.'+route.demand.objective)})):'';update({status:tr(route.source==='fallback'?'ui.routes.fallback_turn':'ui.routes.turn',{profile:route.profileName,model:route.model,category:tr('ui.routes.category.'+route.category)})+reason});}else if(frame.method==='session/request_permission')update(x=>({pending:[...x.pending,frame]}));else if(frame.method==='session/update'&&frame.params.update.sessionUpdate==='agent_message_chunk'){update(x=>({stream:x.stream+frame.params.update.content.text}));follow();}else if(frame.method==='session/update'||frame.method==='_wasm_agent/state')refresh();};
  const security=()=>update({passkeys:JSON.parse(ref.current.client.passkeys()),backupPending:ref.current.client.backupPending()});
  const profiles=()=>update({profiles:JSON.parse(ref.current.client.profiles())});
  const stopForMaintenance=async()=>{const c=ref.current.client;closeToolPanel();if(c){update({...initial,prefs:ref.current.prefs});await c.close();c.free();}};
  const lock=useCallback(async destination=>{if(!discardEditor())return;closeToolPanel();cancelVoice();const c=ref.current.client;if(!c)return;update({...initial,prefs:ref.current.prefs,busy:true});history.current=[];setAttachments({});await c.close();c.free();if(destination)location.assign(destination);else location.reload();},[discardEditor,closeToolPanel,cancelVoice,update]);
  // Background jobs hold signed tickets, not credential snapshots: tier-A
  // credentials stay sealed in the extension custodian and such jobs keep
  // running while locked by design; secret jobs on this site wait for the
  // next unlock. Warn on manual lock. A provider/profile/key change is
  // noted to the queue (legacy action name); old tickets then surface as
  // BG_PROVIDER_CHANGED / needs_attention instead of being deleted.
  const backgroundRequest=async action=>{try{return JSON.parse(await globalThis.wasmAgentBackgroundRequest(JSON.stringify({action})));}catch{return null;}};
  const noteProviderChange=()=>backgroundRequest('invalidate-snapshots');
  const manualLock=async()=>{
    const schedules=await backgroundRequest('schedule-list');
    const holding=Array.isArray(schedules)?schedules.length:0;
    if(holding&&!confirm(tr('ui.background.lock_warning',{count:holding})))return;
    await lock();
  };
  async function checkCloud(client) {
    try {
      await verifySession(client);
      return true;
    } catch (error) {
      update({client:null, snapshot:null, dialog:'', cloudGate:{client,error:error.message},busy:false});
      return false;
    }
  }
  useEffect(()=>{
    const client=data.client;
    if(!client || !linked())return;
    let checking=false;
    const idle=()=>ref.current.client===client && !ref.current.busy && !ref.current.cloudClosing && !ref.current.pending.length && !state().running;
    const check=async()=>{
      if(checking || document.hidden || !idle())return;
      checking=true;
      try{await verifySession(client);}
      catch(error){
        if(idle())update({client:null,snapshot:null,dialog:'',cloudGate:{client,error:error.message}});
      }finally{checking=false;}
    };
    document.addEventListener('visibilitychange',check);
    window.addEventListener('pageshow',check);
    return ()=>{
      document.removeEventListener('visibilitychange',check);
      window.removeEventListener('pageshow',check);
    };
  },[data.client,state,update]);
  function queueCloud(initial) {
    if(ref.current.cloudClosing)return;
    if(editorDirty.current) throw Error(tr('ui.inline.save_or_discard_editor_changes_first.0a7de27f'));
    if(initial && !confirm(tr('ui.inline.convert_this_index_to_exclusive_sessions.1bf3a826')))return;
    update({cloudClosing:{initial,release:!initial},dialog:''});
  }
  useEffect(()=>{
    const {client,cloudClosing}=ref.current;
    if(!client || !cloudClosing || ref.current.busy || ref.current.pending.length || state().running)return;
    closeToolPanel();
    update({client:null,snapshot:null,cloudClosing:null,cloudGate:{client,pending:true}});
    changeSession(client,cloudClosing).then(()=>location.reload()).catch(error=>
      update({cloudGate:{client,error:error.message}}));
  },[data.cloudClosing,data.busy,data.snapshot,data.pending,closeToolPanel,state,update]);
  const unlock=(passkey)=>run(()=>scoped(async()=>{let key=recoveryInput.current?.value||'';if(recoveryInput.current)recoveryInput.current.value='';update({status:tr('ui.unlocking_and_starting_agent.85a19f7b')});const c=passkey?await(ref.current.forceLocal?AcpClient.unlockPasskeyLocal():AcpClient.unlockPasskey()):await(ref.current.forceLocal?AcpClient.unlockRecoveryLocal(key):AcpClient.unlockRecovery(key));key='';if(!await checkCloud(c))return;c.subscribe(onEvent);let prefs=JSON.parse(c.preferences());if(explicitLocale.current){prefs.locale=ref.current.prefs.locale;c.savePreferences(JSON.stringify(prefs));}explicitLocale.current=false;i18n.setLocale(prefs.locale);const acp=JSON.parse(await c.request(acpSettings,'{}')),config=JSON.parse(c.publicConfig()),workspaceState=await restoreWorkspaceBeforeExpose(c);update({client:c,prefs,acp,prompt:'',model:config.model,appliedModel:config.model,effort:config.reasoning_effort||'',...workspaceState});refresh();security();activity.current=Date.now();requestAnimationFrame(()=>document.getElementById('prompt')?.focus());}));
  // Single user-facing mini-app dispatcher shared by composer, capability
  // catalog, My Apps creation/revision, and the Designer's internal stage.
  function invokeMiniApp(command){
    return dispatchMiniApp(command,{
      entry:({source,draft='',autoStart=false})=>{
        const current=state();
        update({dialog:''});
        return apps.design(source,{draft,autoStart,mode:current.backend==='local'?current.mode||'smart':undefined});
      },
      build:async({prompt,sessionId,files=[],designRequest})=>{
        const current=state();
        if(current.backend!=='local'||current.active!==sessionId||apps.id!==sessionId||
          current.mode==='chat'||apps.page!=='design'||!apps.current?.design||!prompt)
          throw Error('ui.project.changeFailed');
        const answer=await sendTurn({client:ref.current.client,id:sessionId,text:prompt,files,designer:true,designRequest});
        if(!answer)throw Error('ui.project.changeFailed');
        return answer;
      },
    });
  }
  const send = () => run(() => {
    // Enter and dialog actions can bypass the Send button. Never submit
    // a partial draft or queue an automatic send while dictation is pending.
    if (voiceJob.current?.lane === 'stt') return;
    // A visible Designer owns the same composer, but only its build handler
    // may submit a user turn. Never turn a Designer draft/attachment into an
    // ordinary or unscoped prompt, even during asynchronous session switches.
    if (apps.page==='design' && apps.show) {
      const handler=designerSubmit.current;
      const id=state().active;
      if(!handler||handler.id!==id||id!==apps.id||ref.current.busy||ref.current.cloudClosing)return;
      return handler.submit(ref.current.prompt,attachments[id]||[]);
    }
    return sendTurn();
  });
  const sendTurn = async (task) => {
    const x = ref.current;
    const text = task?.text ?? (x.prompt.startsWith('@"') ? x.prompt : x.prompt.trim());
    if (task && (x.client !== task.client || state().active !== task.id)) throw Error();
    if (!x.client || x.busy || x.cloudClosing) return;
    const c = x.client,
      id = state().active;
    if (text === '/help' || text === '/?') {
      setCommandReply('');
      update({ prompt: '/', status: '' });
      return;
    }
    const files = task ? task.files || [] : attachments[id] || [];
    if (!text && !files.length) return;
    // Only explicit user Send from an ordinary local conversation can enter
    // the Designer. Internal runtime.send(task), remote ACP, app chat and
    // model-generated messages never enter this branch.
    const entry=!task&&state().backend==='local'&&!apps.current?.run&&!apps.current?.design&&miniAppRequest(text);
    if(entry){
      if(apps.loading){update({error:'ui.cap.loading'});return;}
      if(files.length){update({error:'ui.project.entryAttachments'});return;}
      const original=x.prompt;
      update({prompt:'',compact:false,dialog:'',error:''});
      const opened=await invokeMiniApp({stage:'entry',...entry,autoStart:true});
      if(!opened&&ref.current.client===c&&state().active===id)
        update({prompt:original,compact:x.compact});
      return;
    }

    if (linked()) {
      update({ busy: true });
      if (!(await checkCloud(c)) || ref.current.client !== c) return;
      if (ref.current.cloudClosing || state().active !== id) {
        update({ busy: false });
        return;
      }
    }
    setCommandReply('');
    scroll.current.follow = true;
    if (!task) {
      history.current =
        history.current.at(-1) === text ? history.current : [...history.current.slice(-99), text];
      historyIndex.current = -1;
      draft.current = '';
    }
    update({
      busy: true,
      prompt: task ? x.prompt : '',
      compact: false,
      stream: '',
      optimistic: { ...x.optimistic, [id]: { text, base: (x.snapshot?.transcript || []).length } },
    });
    try {
      const blocks = [];
      for (const file of files) {
        if (file.block) {
          blocks.push(file.block);
          continue;
        }
        const bytes = new Uint8Array(await file.file.arrayBuffer());
        if (x.snapshot?.backend === 'goose') {
          if (file.file.type.startsWith('image/') || bytes.length <= 128 * 1024)
            blocks.push(JSON.parse(c.remoteAttachment(id, file.name, file.file.type, bytes)));
          else {
            const path = await c.uploadRemote(id, 'uploads/' + file.name, bytes);
            blocks.push({ type: 'text', text: path });
          }
        } else {
          const path = await c.uploadFile(file.name, bytes);
          blocks.push({ type: 'text', text: '/workspace/' + path });
        }
      }
      const component = task ? (task.designer ? 'designer' : 'runtime') : x.snapshot?.backend==='goose' ? 'acp' :
        text.startsWith('/recipe ') ? 'recipe' : text.startsWith('/skill ') ? 'skill' : 'session';
      const result = await debugLog.run(component,id,null,async()=>JSON.parse(
        await c.request(
          'session/prompt',
          JSON.stringify({
            sessionId: id,
            prompt: [...(text ? [{ type: 'text', text }] : []), ...blocks],
            _meta: { wasm_agent: { attachments: files.length > 0, design: task?.designer ? task.designRequest : undefined } },
          }),
        ),
      ),true);
      if (ref.current.client !== c) return;
      if (files.length)
        setAttachments((all) => {
          const next = { ...all };
          const remaining=(next[id]||[]).filter(file=>!files.includes(file));
          if(remaining.length)next[id]=remaining;
          else delete next[id];
          return next;
        });
      if (state().active !== id) return;
      refresh();
      // Replies recorded as conversation turns (recipe runs, /optimize)
      // already live in the transcript; only ephemeral command replies
      // (mode/model/...) use the composer popover.
      const reply = result._meta?.wasm_agent?.reply;
      const recorded = reply && (state().transcript || []).some(([user, body]) => !user && body === reply);
      if (!task && text.startsWith('/') && reply && !recorded) setCommandReply(reply);
      update({ stream: '' });
      if (task) {
        const transcript = state().transcript || [];
        if (task.designer) return completedDesignReply(result, transcript);
        const last = transcript.at(-1);
        if (
          result.stopReason !== 'end_turn' ||
          !transcript.at(-2)?.[0] ||
          !last ||
          last[0] ||
          !last[1]?.trim()
        )
          throw Error();
        return last[1];
      }
    } catch (e) {
      if (task) throw e;
      if (ref.current.client === c) {
        const active = state().active === id;
        const interrupted = active && !!ref.current.stream;
        if (active) update({ prompt: text, stream: '' });
        report(e, interrupted);
      }
    } finally {
      if (ref.current.client === c)
        update((x) => {
          const optimistic = { ...x.optimistic };
          delete optimistic[id];
          return {
            optimistic,
            pending: x.pending.filter((p) => p.params.sessionId !== id),
            busy: !!state().running,
          };
        });
    }
  };
  const providerOpen=(action,id)=>{const c=ref.current.client,original=c&&action==='edit'?JSON.parse(c.publicConfig(id)):{},kind=original.decision_api==='cloudflare'?'cloudflaredecision':original.kind||'openai',p=c?JSON.parse(c.profiles()):null;update({providerAction:action,providerId:id,providerOriginal:original,provider:{name:action==='edit'?p.entries.find(x=>x.id===(id||p.active))?.name||'Default':'Default',kind,url:original.base_url||defaults[kind],model:original.model||'auto',secret:'',transport:original.userscript_proxy?'userscript':original.extension_proxy?'extension':'direct',login:original.device_login?'device':'callback',max:original.max_tokens||1024,context:original.context_limit??'',budget:original.thinking_budget??'',auth:original.requires_auth!==false,cache:!!original.disable_prompt_cache,thinking:!!original.preserve_thinking,catalog:''},dialog:'provider-dialog'});};
  const saveProvider=()=>run(async()=>{const x=ref.current,p=x.provider;
    if(!p.name?.trim())throw Error('ui.provider.error_empty_name');
    if(!p.model?.trim())throw Error('ui.provider.error_empty_model');
    if(p.kind!=='chatgptplan'&&p.context&&Number(p.context)<=Number(p.max))throw Error('ui.context.output_too_large');
    const secretInput=(p.secret||'').trim();
    if(p.kind!=='chatgptplan'&&p.auth&&!secretInput&&x.providerAction!=='edit')throw Error('ui.provider.error_empty_key');
    if(secretInput&&/[^\x21-\x7e]/.test(secretInput))throw Error('ui.provider.error_bad_key');
    if(p.context!==''&&p.context!=null&&(!Number.isSafeInteger(Number(p.context))||Number(p.context)<1))throw Error('ui.context.invalid_limit');
    const config={...x.providerOriginal,kind:p.kind==='cloudflaredecision'?'openai':p.kind,decision_api:p.kind==='cloudflaredecision'?'cloudflare':null,base_url:p.url.trim(),model:p.model.trim(),max_tokens:Number(p.max),context_limit:p.context===''||p.context==null?null:Number(p.context),thinking_budget:p.budget===''?null:Number(p.budget),requires_auth:p.auth,disable_prompt_cache:p.cache,preserve_thinking:p.thinking,extension_proxy:p.transport!=='direct',userscript_proxy:p.transport==='userscript',device_login:p.login==='device'};let secret=p.secret;update({provider:{...p,secret:''}});if(p.kind==='chatgptplan'&&!secret&&(x.providerAction!=='edit'||p.transport==='userscript'))secret='auto';if(x.providerAction==='setup'){const result=JSON.parse(await AcpClient.setupVault(JSON.stringify(config),secret,p.name.trim(),!!p.keyOnly));secret='';update({dialog:'recovery-dialog',recovery:result.recovery,recoveryDescription:'ui.recovery.setup_description',status:p.keyOnly?'ui.vault.created':result.passkeyEnabled?'ui.vault_created_save_the_recovery_key.b80860f3':'ui.passkey_prf_is_unavailable_save_the.00206795'});}else{x.client.saveProvider(p.name.trim(),JSON.stringify(config),secret,x.providerAction==='create',x.providerId);secret='';update({dialog:''});await noteProviderChange();if(x.providerId&&x.providerId!==x.profiles.active){profiles();update(state=>({dialog:'settings',providerRevision:(state.providerRevision||0)+1}));}else{await lock();}}});
  useEffect(()=>{document.documentElement.dataset.clientReady='true';return()=>{delete document.documentElement.dataset.clientReady;};},[]);
  // Host consent dialogs (secret/sandbox/clipboard) consult this: Auto
  // mode （自動允許） suppresses ordinary approval prompts (stranger origins and risk-word matches still card). Remote
  // Goose backend modes are the server's, so they never set it.
  useEffect(()=>{globalThis.wasmAgentAutoAllow=data.snapshot?.backend!=='goose'&&data.snapshot?.mode==='auto';},[data.snapshot?.backend,data.snapshot?.mode]);
  useEffect(()=>{const refresh=()=>setOnline(navigator.onLine);window.addEventListener('online',refresh);window.addEventListener('offline',refresh);return()=>{window.removeEventListener('online',refresh);window.removeEventListener('offline',refresh);};},[]);
  useEffect(()=>{document.documentElement.dataset.theme=data.prefs.light?'light':'dark';i18n.setLocale(data.prefs.locale);},[data.prefs.light,data.prefs.locale,i18n]);
  useEffect(()=>{document.documentElement.classList.toggle('sidebar-open',data.sidebar);return()=>document.documentElement.classList.remove('sidebar-open');},[data.sidebar]);
  useEffect(()=>{const escape=e=>{if(e.key==='Escape'&&ref.current.sidebar)update({sidebar:false});};document.addEventListener('keydown',escape);return()=>document.removeEventListener('keydown',escape);},[update]);
  // Default focus is Deny: a card appearing mid-typing must not turn a
  // reflexive Enter into an approval.
  useEffect(()=>{
    if(!data.pending.length)return;
    const card=document.getElementById('permissions');
    const reject=card?.querySelector('button[data-kind="reject_once"],button[data-kind="reject_always"]');
    (reject||card)?.focus({preventScroll:true});
    card?.scrollIntoView({block:'nearest'});
  },[data.pending[0]?.id]);
  useEffect(()=>{for(const [id,el] of Object.entries(dialogs.current)){if(!el)continue;if(id===data.dialog&&!el.open)el.showModal();else if(id!==data.dialog&&el.open)el.close();}},[data.dialog]);
  useEffect(()=>{const touch=()=>{activity.current=Date.now();};for(const type of ['keydown','pointerdown','input'])document.addEventListener(type,touch,{capture:true,passive:true});const timer=setInterval(()=>{const x=ref.current;if(x.client&&x.prefs.idle_minutes>0&&Date.now()-activity.current>=x.prefs.idle_minutes*60000)run(async()=>{editorDirty.current=false;await lock();});},1000);return()=>{clearInterval(timer);for(const type of ['keydown','pointerdown','input'])document.removeEventListener(type,touch,true);};},[run,lock]);
  useLayoutEffect(()=>{follow();},[data.snapshot?.transcript,data.snapshot?.running,data.stream,data.optimistic]);
  useLayoutEffect(()=>{
    const dock=document.querySelector('.composer-dock'), main=dock?.closest('main');
    if(!dock||!main)return;
    const updateHeight=()=>{main.style.setProperty('--composer-dock-height',`${dock.offsetHeight}px`);follow();};
    const observer=new ResizeObserver(updateHeight);
    observer.observe(dock);updateHeight();
    return()=>{observer.disconnect();main.style.removeProperty('--composer-dock-height');};
  },[data.client,apps.show,apps.page,apps.loading]);
  useEffect(()=>{update({catalog:[],modelQuery:'',catalogError:''});},[data.snapshot?.backend,data.snapshot?.active,update]);
  useEffect(()=>{if(data.snapshot?.backend==='goose')update({model:data.snapshot.models?.currentModelId||'',appliedModel:data.snapshot.models?.currentModelId||''});},[data.snapshot?.backend,data.snapshot?.active,data.snapshot?.models?.currentModelId,update]);
  const loadModels=async()=>{const x=ref.current;if(!x.client||catalogLoading.current)return;if(x.snapshot?.backend==='goose'){update({catalog:(x.snapshot.models?.availableModels||[]).map(m=>({id:m.modelId,name:m.name||m.modelId})),catalogLoading:false});return;}catalogLoading.current=true;const c=x.client,active=x.snapshot?.active;update({catalogLoading:true});try{const models=JSON.parse(await c.modelCatalog());if(ref.current.client===c&&ref.current.snapshot?.active===active)update({catalog:models.map(m=>({id:m.name,name:m.name})),catalogError:''});}catch(e){if(ref.current.client===c&&ref.current.snapshot?.active===active){update({catalogError:String(e?.message||e)});report(e);}}finally{catalogLoading.current=false;if(ref.current.client===c)update({catalogLoading:false});}};
  const applyModel=(model,effort)=>run(()=>scoped(async()=>{try{const s=state(),id=model.trim();if(!id||/\s/.test(id))throw Error(tr('ui.enter_a_single_model_id.f1f7b985'));const result=JSON.parse(await request(s.backend==='goose'?'session/set_model':'session/prompt',s.backend==='goose'?{sessionId:s.active,modelId:id}:{sessionId:s.active,prompt:[{type:'text',text:'/model '+id+(effort?' '+effort:'')}] }));update({model:id,appliedModel:id,status:result._meta?.wasm_agent?.reply||'ui.applied.c0edb04e'});}catch(error){update({model:ref.current.appliedModel});throw error;}}));
  const setField=(field,value)=>update({[field]:value});
  const setProvider=(field,value)=>update(x=>({provider:{...x.provider,[field]:value}}));
  const settingsRequest=useCallback(async(method,params)=>JSON.parse(await request(method,params)),[request]);
  const updateAcp=async params=>{
    const client=ref.current.client;
    const acp=await settingsRequest(acpSettings,params);
    if(ref.current.client===client){update({acp});refresh();}
    return acp;
  };
  const doSession=(method,params)=>run(()=>scoped(async()=>{await request(method,params);refresh();}));
  const appendPath=path=>update(x=>({prompt:x.prompt+(x.prompt?'\n':'')+path}));
  const upload=files=>run(async()=>{
    const client=ref.current.client,id=state().active;
    const owns=()=>ref.current.client===client&&state().active===id;
    for(const file of files){
      const bytes=new Uint8Array(await file.arrayBuffer());
      if(!owns())return;
      const path=await client.uploadFile(file.name,bytes);
      if(!owns())return;
      appendPath('/workspace/'+path);
    }
    if(owns())document.getElementById('prompt')?.focus();
  });
  const uploadDirectory=files=>run(async()=>{
    const client=ref.current.client,id=state().active,roots=new Map();
    const owns=()=>ref.current.client===client&&state().active===id;
    for(const file of files){
      const parts=file.webkitRelativePath.split('/');if(parts.length<2)continue;
      const name=parts.shift();if(!owns())return;
      if(!roots.has(name))roots.set(name,await client.uploadRoot(name));
      const bytes=new Uint8Array(await file.arrayBuffer());
      if(!owns())return;
      await client.uploadDirectory(roots.get(name)+'/'+parts.join('/'),bytes);
    }
    if(owns())for(const root of roots.values())appendPath('/workspace/uploads/'+root);
  });
  const remoteFiles=(files, mode)=>run(()=>scoped(async()=>{
    const {client,snapshot}=ref.current;
    if (!client || snapshot?.backend !== 'goose') return;
    const id=snapshot.active;
    const pending=[];
    if(mode==='attach'&&(attachments[id]||[]).length+files.length>4)throw Error(tr('ui.attach_up_to_four_files_per.7ac0e8c4'));
    for (const file of files) {
      if(file.size > (mode==='attach'?3:16)*1024*1024) throw Error(tr('ui.file_is_too_large.649718f4'));
      const bytes=new Uint8Array(await file.arrayBuffer());
      if(ref.current.client!==client||ref.current.snapshot?.active!==id)return;
      if(mode==='attach'){
        const block=JSON.parse(client.remoteAttachment(id,file.name,file.type,bytes));
        pending.push({name:file.name,block});
      }else{
        const path=await client.uploadRemote(id,'uploads/'+(file.webkitRelativePath||file.name),bytes);
        if(ref.current.client===client&&ref.current.snapshot?.active===id)appendPath(path);
      }
    }
    if(pending.length)setAttachments(all=>({...all,[id]:[...(all[id]||[]),...pending]}));
  }));
  const stageFiles=files=>run(async()=>{const x=ref.current,id=x.snapshot?.active;if(!id||!x.client||x.busy)return;const pending=[];for(const file of files){const max=x.snapshot?.backend!=='goose' && /\.wasm$/i.test(file.name)?128*1024*1024:16*1024*1024;if(file.size>max)throw Error(tr('ui.file_is_too_large.649718f4'));const preview=file.type.startsWith('image/')?await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(reader.error);reader.readAsDataURL(file);}):null;pending.push({name:file.name,file,preview});}if(ref.current.client===x.client)setAttachments(all=>({...all,[id]:[...(all[id]||[]),...pending]}));});
  const slashQuery=/^\/[^\s/]*$/.test(data.prompt)?data.prompt.toLowerCase():'';
  const commandSession=data.snapshot?.active;
  const remoteCommands=JSON.stringify(data.snapshot?.commands||[]);
  const showCommands=Boolean(slashQuery);
  useEffect(()=>{
    let alive=true;
    if(!showCommands||!data.client||data.busy){setCommands([]);return;}
    request('_wasm_agent/settings/commands').then(raw=>{if(alive)setCommands(JSON.parse(raw));})
      .catch(error=>{if(alive){setCommands([]);report(error);}});
    return ()=>{alive=false;};
  },[showCommands,data.client,data.busy,commandSession,remoteCommands,report,request]);
  const insertCommand=(prompt,compact=false)=>{
    update({prompt,dialog:'',compact:compact===true});
    requestAnimationFrame(()=>document.querySelector('.workflow-draft button, #prompt:not([hidden])')?.focus());
  };
  const commandOptions=slashQuery?commands.filter(command=>command.name.toLowerCase().startsWith(slashQuery)).slice(0,16):[];
  const active=data.client&&data.snapshot, s=data.snapshot||{}, locked=!data.client, busy=data.busy;
  const mentions = s.backend === 'local' && !busy ? matchingDelegates(data.prompt, data.acp.servers) : [];
  const chooseDelegate = server => {
    const address = recipientPrefix(data.prompt) + delegateAddress(server.name);
    flushSync(() => update({prompt: address, dialog: ''}));
    const input = document.getElementById('prompt');
    input?.focus();
    input?.setSelectionRange(address.length, address.length);
  };

  function handlePromptPaste(event) {
    const images = [...event.clipboardData.items]
      .filter(item => item.kind === 'file' && item.type.startsWith('image/'))
      .map(item => item.getAsFile()).filter(Boolean);
    if (images.length) {
      event.preventDefault();
      stageFiles(images);
      return;
    }
    const text = event.clipboardData.getData('text/plain');
    if (text.length > 10000) {
      event.preventDefault();
      stageFiles([new File([text], 'pasted-' + Date.now() + '.txt', {type:'text/plain'})]);
    }
  }

  function handlePromptKey(event) {
    if (event.isComposing || event.nativeEvent.isComposing || event.keyCode===229) return;
    const {key, shiftKey, currentTarget} = event;
    if (!shiftKey && mentions.length && (key === 'Tab' || key === 'Enter')) {
      event.preventDefault();
      chooseDelegate(mentions[0]);
      return;
    }
    if (key === 'Enter' && !shiftKey) {
      event.preventDefault();
      send();
      return;
    }
    const drafts = apps.page==='design' && apps.current?.design
      ? apps.current.design.history.filter(entry=>entry.user).map(entry=>entry.text)
      : history.current;
    const previous = key === 'ArrowUp' && currentTarget.selectionStart === 0 && drafts.length > 0;
    const next = key === 'ArrowDown' && currentTarget.selectionEnd === data.prompt.length && historyIndex.current >= 0;
    if (!previous && !next) return;
    event.preventDefault();
    if (historyIndex.current < 0) {
      draft.current = data.prompt;
      historyIndex.current = drafts.length;
    }
    const index = Math.max(0, historyIndex.current + (previous ? -1 : 1));
    historyIndex.current = index < drafts.length ? index : -1;
    update({prompt: drafts[index] ?? draft.current});
  }

  const acpServer=data.acp.servers.find(server=>server.id===data.acp.selected);
  const pendingMessage=data.optimistic[s.active], transcript=s.transcript||[];
  const showPending=pendingMessage?.text&&!transcript.slice(pendingMessage.base).some(([user,text])=>user&&text===pendingMessage.text);

  const sessionLabels={newChat:tr('ui.new_chat.a09bb84d'),options:tr('ui.conversation_options.5b12342a'),rename:tr('ui.rename.a605609f'),delete:tr('ui.delete.3c8f5b36')};
  const sessionProps={labels:sessionLabels,remoteCanDelete:s.remote_can_delete,onSelect:item=>{apps.home();if(!item.active)doSession('session/load',{sessionId:item.id,cwd:'/workspace',mcpServers:[]});},onRename:item=>run(async()=>{const title=window.prompt(tr('ui.chat_title.2bdacec2'),item.title);if(title?.trim()){await request('_wasm_agent/session/rename',{sessionId:item.id,title:title.trim()});refresh();}}),onDelete:item=>run(async()=>{if(confirm(tr('ui.delete_this_conversation.f8edf104'))){await request('_wasm_agent/session/delete',{sessionId:item.id});refresh();await removeRun(item.id);}})};
  const snapshotMode=s.backend==='goose'?(s.modes||[]):[{id:'review',name:tr('ui.review_for_me')},{id:'smart',name:tr('ui.ask_before_changes.a8d65832')},{id:'approve',name:tr('ui.ask_every_time.cf7aef73')},{id:'auto',name:tr('ui.run_automatically.b1360bce')},{id:'chat',name:tr('ui.chat_only.585bf7c5')}];
  const copy=text=>run(()=>navigator.clipboard.writeText(text));
  const language=id=><label className="language-setting">{tr('ui.language.df028fd6')} <select id={id} value={data.prefs.locale} onChange={e=>{if(!discardEditor())return;closeToolPanel();const prefs={...ref.current.prefs,locale:e.target.value};i18n.setLocale(prefs.locale);explicitLocale.current=!ref.current.client;if(ref.current.client)ref.current.client.savePreferences(JSON.stringify(prefs));update({prefs});}}><option value="zh-Hant">正體中文</option><option value="en">English</option></select></label>;
  const searchLocal=()=>run(async()=>{setSearch(x=>({...x,busy:true,error:''}));try{const results=JSON.parse(await request('_wasm_agent/settings/memory',{action:'recall',key:search.query.trim()}));setSearch(x=>({...x,results,searched:true,busy:false}));}catch(e){setSearch(x=>({...x,busy:false,error:String(e?.message||e)}));}});
  const openResult=item=>run(async()=>{await request('session/load',{sessionId:item.session_id,cwd:'/workspace',mcpServers:[]});scroll.current.follow=false;refresh();setSearch(x=>({...x,open:false}));update({sidebar:false});requestAnimationFrame(()=>requestAnimationFrame(()=>document.querySelector(`[data-message-index="${Number(item.message_index)}"]`)?.scrollIntoView({block:'center'})));});
  const activityLabels={thought:tr(s.backend==='local'?'ui.system_one.system2_thought':'ui.reasoning_summary.c71d5942'),completed:tr('ui.completed.c0b3fbff'),failed:tr('ui.failed.37d266e0'),running:tr('ui.running.f51b8fa9'),input:tr('ui.arguments.247f0687'),output:tr('ui.result.e3bf3a62')};
  const activityByMessage={}, pendingActivity=[];
  for(const detail of s.details||[]){
    if(detail.message!=null&&detail.message<transcript.length&&!transcript[detail.message][0])
      (activityByMessage[detail.message]??=[]).push(detail);
    else pendingActivity.push(detail);
  }
  const notice=['ui.locked.4bd7d013',tr('ui.unlocked_state.368ce5a9',{state:tr('ui.ready.68ddad7f')}),tr('ui.unlocked_state.368ce5a9',{state:tr('ui.running.60850418')})].includes(data.status)?'':tr(data.status);
  const canBrowse=s.backend==='local'&&!!s.active&&!busy&&!data.cloudClosing;
  useEffect(()=>{
    if(!canBrowse||data.dialog)return;
    const shortcut=e=>{
      if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'&&!e.shiftKey&&!e.altKey&&!e.isComposing){
        e.preventDefault();
        update({dialog:'capabilities'});
      }
    };
    window.addEventListener('keydown',shortcut);
    return ()=>window.removeEventListener('keydown',shortcut);
  },[canBrowse,data.dialog,update]);
  const remote = s.backend==='goose';
  const bases = JSON.parse(AcpClient.documentBases());
  const target = !active ? null : remote ? (bases ? null : ['ACP',acpServer?.name||'ACP'])
    : data.dialog==='documents'||apps.show ? JSON.parse(data.client.documentTarget()) : null;
  // An approval scope belongs to one local conversation and one mode.
  // Switching modes invalidates remembered app actions, even if switching
  // back. Reloading/replacing the client also requires a fresh explicit grant.
  const appApprovalScopes=useRef(new Map());
  const appApprovalClient=useRef(null);
  if(appApprovalClient.current!==data.client){appApprovalScopes.current.clear();appApprovalClient.current=data.client;}
  const approvalMode=s.mode||'smart';
  let approvalScope=appApprovalScopes.current.get(s.active);
  if(!approvalScope||approvalScope.mode!==approvalMode){
    approvalScope={mode:approvalMode,token:crypto.randomUUID()};
    appApprovalScopes.current.set(s.active,approvalScope);
  }
  const projectRuntime={
    launch:apps.launch,miniApp:invokeMiniApp,remote,mode:approvalMode,approvalScope:approvalScope.token,
    workspace:params=>settingsRequest('_wasm_agent/settings/workspace',params),
    servers:data.acp.servers,suspended:!!data.pending.length,
    available:!!s.active && !busy && !data.cloudClosing,
    skill:(name,input)=>{
      if(!target)throw Error();
      return taskPrompt(name,input,remote);
    },
    send:async text=>{
      const answer=await sendTurn({client:data.client,id:s.active,text});
      if(!answer)throw Error();
      return answer;
    },
  };
  const appDraft=({path,source}={})=>{
    if(data.prompt.trim()&&!confirm(tr('ui.cap.replace')))return false;
    const hint=path?tr('ui.app.editFile',{path}):source?tr('ui.app.editInline'):tr('ui.app.start');
    insertCommand(hint+'\n');
    return true;
  };
  const capabilitiesButton=<button type="button" className="open-capabilities" disabled={!canBrowse}
    onClick={()=>update({dialog:'capabilities'})}><Icon name="sparkle"/>{tr('ui.cap.title')} <kbd>{/Mac|iPhone|iPad/.test(navigator.platform)?'⌘':'Ctrl'} K</kbd></button>;
  const documentsButton = <button type="button" className="open-documents" disabled={busy||!!data.cloudClosing}
    onClick={()=>update({dialog:'documents'})}>{tr('ui.docs.title')}</button>;
  const shelfButton=<button className="shelf-open" disabled={!projectRuntime.available}
    onClick={()=>apps.go('library')}>{tr('ui.shelf.title')}</button>;
  const openReport=source=>update({reportSource:source});
  const reportButton=<button type="button" className="report-open" onClick={()=>openReport('')}>{tr('ui.table.import')}</button>;
  useLayoutEffect(()=>{
    const input=document.getElementById('prompt');
    if(!input)return;
    const resize=()=>{
      const style=getComputedStyle(input);
      const line=parseFloat(style.lineHeight);
      if(!line)return;
      const padding=parseFloat(style.paddingTop)+parseFloat(style.paddingBottom);
      const border=parseFloat(style.borderTopWidth)+parseFloat(style.borderBottomWidth);
      const limit=line*10+padding+border;
      input.style.height='auto';
      const height=Math.min(input.scrollHeight+border,limit);
      input.style.height=height+'px';
      input.style.overflowY=input.scrollHeight+border>limit?'auto':'hidden';
    };
    resize();
    const observer=new ResizeObserver(resize);
    observer.observe(input.parentElement);
    return ()=>observer.disconnect();
  },[data.prompt,data.compact,data.client,s.active,apps.show,apps.page,apps.loading]);
  const controls={
    'auth':{hidden:!locked},'workspace':{hidden:locked},'empty-state':{hidden:!active||!!s.transcript?.length||s.running},
    'remote-sessions':{hidden:!acpServer,'data-connected':!!s.remote_connected},'refresh-sessions':{hidden:!acpServer,disabled:busy||s.sessions_loading,children:tr(s.remote_connected?'ui.refresh_sessions.ab49ae88':'ui.acp.connect'),onClick:()=>doSession(s.remote_connected?'session/list':'_wasm_agent/server/connect',{})},
    'more-sessions':{hidden:!s.sessions_has_more,disabled:s.sessions_loading,onClick:()=>doSession('_wasm_agent/sessions/more',{})},
    'older-history':{hidden:!s.history_has_more,disabled:busy,onClick:()=>run(()=>scoped(async()=>{const main=document.querySelector('.conversation-scroll'),height=main.scrollHeight,top=main.scrollTop;scroll.current.follow=false;await request('_wasm_agent/history/more',{});refresh();requestAnimationFrame(()=>{main.scrollTop=top+main.scrollHeight-height;});}))},
    'sidebar-toggle':{'aria-expanded':data.sidebar,onClick:()=>update({sidebar:!data.sidebar})},'sidebar-backdrop':{hidden:!data.sidebar,onClick:()=>update({sidebar:false})},
    'local-session-items':{children:<Sessions {...sessionProps} sessions={(s.sessions||[]).filter(x=>x.backend!=='goose')}/>},
    'remote-session-items':{children:<Sessions {...sessionProps} sessions={(s.sessions||[]).filter(x=>x.backend==='goose')}/>,onScroll:e=>{const el=e.currentTarget;if(!ref.current.client||scroll.current.loading||!state().sessions_has_more||state().sessions_loading||el.scrollHeight-el.scrollTop-el.clientHeight>80)return;scroll.current.loading=true;run(async()=>{try{await request('_wasm_agent/sessions/more',{});refresh();}finally{scroll.current.loading=false;}});}},
    'history':{children:<Transcript openReport={openReport} key={s.active} client={s.backend==='local'?data.client:null} revise={active?appDraft:null} messages={showPending?[...transcript,[true,pendingMessage.text]]:transcript} activity={activityByMessage} routes={s.backend==='local'?s.transcript_systems:undefined} pendingActivity={pendingActivity} activityLabels={activityLabels} tr={tr} labels={{user:tr('ui.you.a0c77166'),assistant:tr('ui.agent.650a8d0f'),copy:tr('ui.copy_message.22a6fd0f'),copyCode:tr('ui.copy_code.7fd7e098')}} eventsFor={text=>JSON.parse(AcpClient.markdownEvents(text))} onCopy={copy}/>},
    'activity-items':{children:<Activity tr={tr} details={s.details||[]} labels={activityLabels}/>},
    'permissions':{tabIndex:-1,hidden:!data.pending.length,children:<Permission tr={tr} frame={data.pending[0]} labels={{local:tr('ui.local.f64d1762'),plainExplain:tr('auth.plain_explain'),detailToggle:tr('auth.detail_toggle'),allow_once:tr('ui.allow_once.14c936b6'),allow_always:tr('ui.always_allow_in_this_chat.34712163'),allow_always_plugin:tr('ui.always_allow_plugin_in_this_chat'),allow_once_only:tr('ui.allow_once_only'),allow_and_remember_domain:tr('ui.allow_and_remember_domain'),reject_always:tr('ui.review.reject'),reject_once:tr('ui.deny.0f7e826a')}} onSelect={option=>run(()=>{const frame=ref.current.pending[0];ref.current.client.respond(JSON.stringify(frame.id),JSON.stringify({outcome:{outcome:'selected',optionId:option.optionId}}));const denied=String(option.kind||option.optionId).startsWith('reject');debugLog.event('permission',denied?'cancelled':'completed',denied?'warn':'info',frame.params.sessionId,approvalChild(frame.params),denied?'deny':'allow',denied?'denied':undefined);update(x=>({pending:x.pending.slice(1)}));})}/>},
    'stream':{children:appStream(data.stream)?tr('ui.app.building'):data.stream},'status':{children:tr(data.status)},'backend-status':{children:(s.backend==='goose'?(acpServer?.name||'ACP'):tr('Local'))+' · '+tr(s.backend==='goose'?'ui.history_is_stored_on_the_goose.ae946985':'ui.encrypted_local_storage.8efb3f85')},'storage-status':{hidden:true},
    'key':{ref:recoveryInput},'force-local':{checked:data.forceLocal,onChange:e=>setField('forceLocal',e.target.checked)},'recovery':{disabled:busy,onClick:()=>unlock(false)},'passkey':{disabled:busy,onClick:()=>unlock(true)},'create-vault':{disabled:busy,onClick:()=>providerOpen('setup')},
    'prompt':{
      value:data.prompt,
      onPaste:handlePromptPaste,
      onChange:event=>{setCommandReply('');update({prompt:event.target.value,compact:false});},
      onKeyDown:handlePromptKey,
    },
    'send':{disabled:locked||busy||!!data.cloudClosing||!!listening,onClick:send},'cancel':{disabled:locked||!busy,onClick:()=>data.client?.cancel()},'lock':{disabled:locked,onClick:()=>run(manualLock)},
    'new-session':{disabled:locked||busy,onClick:()=>{update({sidebar:false});setNewBackend('local');}},'new-server-session':{disabled:locked||busy||!s.remote_connected,onClick:()=>{update({sidebar:false});setNewBackend('goose');}},
    'mode':{disabled:locked||busy,value:s.mode||'smart',children:snapshotMode.map(m=><option value={m.id} key={m.id}>{tr(m.name)}</option>),onChange:e=>doSession('session/set_mode',{sessionId:s.active,modeId:e.target.value})},
    'effort':{disabled:s.backend==='goose'||busy,value:data.effort,onChange:e=>{const value=e.target.value;update({effort:value});if(ref.current.model.trim())applyModel(ref.current.model,value);}},
    'language':{value:data.prefs.locale,onChange:e=>{if(!discardEditor())return;closeToolPanel();const prefs={...data.prefs,locale:e.target.value};i18n.setLocale(prefs.locale);explicitLocale.current=!data.client;if(data.client)data.client.savePreferences(JSON.stringify(prefs));update({prefs});}},
    'settings-toggle':{disabled:locked,'aria-expanded':data.dialog==='settings',onClick:()=>{profiles();update({dialog:'settings'});}},'settings-close':{onClick:()=>update({dialog:''})},'activity-toggle':{disabled:locked,onClick:()=>update({dialog:'activity'})},'activity-close':{onClick:()=>update({dialog:''})},
    'settings-notice':{children:notice},'provider-error':{children:notice},

    'theme':{value:data.prefs.light?'light':'dark',onChange:e=>savePreferences({light:e.target.value==='light'})},'idle':{value:String(data.prefs.idle_minutes),onChange:e=>savePreferences({idle_minutes:Number(e.target.value)})},
    'workspace-name':{children:tr(data.workspaceName)},'pick-workspace':{onClick:()=>run(()=>changeWorkspace(client=>client.pickWorkspace()))},'reauthorize-workspace':{onClick:()=>run(()=>changeWorkspace(client=>client.restoreWorkspace(true)))},'sandbox-workspace':{onClick:()=>run(()=>changeWorkspace(async client=>{await client.useSandbox();return tr('ui.sandbox.05fdf304');}))},
    'read-only':{checked:!!s.local_read_only,disabled:busy,onChange:e=>doSession('_wasm_agent/settings/local-read-only',{readOnly:e.target.checked})},
    'add-provider':{onClick:()=>providerOpen('create')},
    'forget-plan':{onClick:()=>run(async()=>{if(confirm(tr('ui.clear_chatgpt_sign_in_authorize_on.382ce59d')))await data.client.forgetPlanLogin();update({status:'ui.local_chatgpt_sign_in_cleared_save.f0829de2'});})},
    'add-passkey':{disabled:busy,onClick:()=>run(()=>scoped(async()=>{await data.client.addPasskey();security();update({status:'ui.passkey_added_and_verified.eb09df8c'});} ))},
    'rotate':{disabled:busy,onClick:()=>run(()=>{if(confirm(tr('ui.the_old_recovery_key_will_stop.2699fd20')))update({recovery:data.client.regenerateRecovery(),recoveryDescription:'ui.the_old_key_no_longer_works.a3aedae2',dialog:'recovery-dialog'});})},
    'new-recovery':{children:data.recovery},'recovery-description':{children:tr(data.recoveryDescription)},'copy-recovery':{onClick:()=>copy(data.recovery)},'close-recovery':{onClick:()=>{const key=!ref.current.client?ref.current.recovery:'';update({recovery:'',dialog:''});if(key&&recoveryInput.current){recoveryInput.current.value=key;unlock(false);}}},
    'upload':{onChange:e=>{upload([...e.target.files]);e.target.value='';}},'upload-directory':{onChange:e=>{uploadDirectory([...e.target.files]);e.target.value='';}},
  };
  function savePreferences(change){run(()=>{const client=ref.current.client;const prefs={...JSON.parse(client.preferences()),...change};client.savePreferences(JSON.stringify(prefs));if(!prefs.debug_enabled)debugLog.detach();else if(prefs.debug_level!==ref.current.prefs.debug_level)debugLog.setLevel(prefs.debug_level);update({prefs});});}
  controls.profiles={children:data.profiles?.entries.map(entry=><div key={entry.id} aria-current={entry.id===data.profiles.active?'true':undefined}><span>{entry.name}{entry.id===data.profiles.active?<Icon name="check" size={14}/>:null}{entry.id===data.profiles.default?' ★':''}</span>{entry.id!==data.profiles.active&&<button onClick={()=>run(async()=>{data.client.selectProfile(entry.id,false);await noteProviderChange();await lock();})}>{tr('ui.use.cdfd0b34')}</button>}{entry.id!==data.profiles.default&&<button onClick={()=>run(async()=>{data.client.selectProfile(entry.id,true);await noteProviderChange();await lock();})}>{tr('ui.set_default.a02e4c13')}</button>}<button onClick={()=>providerOpen('edit',entry.id)}>{tr('ui.edit.34418049')}</button>{data.profiles.entries.length>1&&entry.id!==data.profiles.active&&<button onClick={()=>run(async()=>{if(confirm(tr('ui.confirm_deletion_of_profile_and_sign.7996f37c'))){await data.client.deleteProfile(entry.id);await noteProviderChange();profiles();}})}>{tr('ui.delete.3c8f5b36')}</button>}</div>)};
  controls.passkeys={children:data.passkeys.map(([credential,label])=><div key={credential}><span>Passkey · {label}…</span><button onClick={()=>run(()=>{if(!busy&&confirm(tr('ui.remove_this_passkey_s_access_to.25e041a6'))){data.client.removePasskey(credential);security();}})}>{tr('ui.remove.6135d415')}</button></div>)};
  const catalog=JSON.parse(AcpClient.providerCatalog());
  for(const id of ['settings','activity','recovery-dialog'])controls[id]={ref:el=>{dialogs.current[id]=el;},...(id==='recovery-dialog'?{onCancel:e=>e.preventDefault()}:{}),onClose:()=>{if(ref.current.dialog===id)update({dialog:'',...(id==='recovery-dialog'?{recovery:''}:{})});}};
  const dragEnter=e=>{if(!e.dataTransfer?.types.includes('Files')||!ref.current.client)return;e.preventDefault();e.currentTarget.classList.add('file-drag');};
  const dragLeave=e=>{if(!e.currentTarget.contains(e.relatedTarget))e.currentTarget.classList.remove('file-drag');};
  const dropFiles=e=>{e.currentTarget.classList.remove('file-drag');if(!e.dataTransfer?.types.includes('Files'))return;e.preventDefault();const items=[...e.dataTransfer.items].filter(item=>item.kind==='file').map(item=>({entry:item.webkitGetAsEntry?.(),file:item.getAsFile()}));const files=items.filter(item=>!item.entry?.isDirectory).map(item=>item.file).filter(Boolean);if(files.length)stageFiles(files);const dirs=items.filter(item=>item.entry?.isDirectory);if(dirs.length)run(async()=>{const x=ref.current;if(x.snapshot?.backend==='goose')throw Error(tr('ui.choose_upload_folder_to_remote_workspace.81b8384c'));for(const {entry} of dirs){const root=await x.client.uploadRoot(entry.name);const walk=async(dir,prefix)=>{const reader=dir.createReader();for(;;){const children=await new Promise((resolve,reject)=>reader.readEntries(resolve,reject));if(!children.length)break;for(const child of children){const path=prefix+'/'+child.name;if(child.isDirectory)await walk(child,path);else{const file=await new Promise((resolve,reject)=>child.file(resolve,reject));await x.client.uploadDirectory(path,new Uint8Array(await file.arrayBuffer()));}}}};await walk(entry,root);if(ref.current.client===x.client&&ref.current.snapshot?.active===x.snapshot.active)appendPath('/workspace/uploads/'+root);}});};

  function decorate(node, composerOptions){
    if(s.backend==='local'&&node==='ui.describe_a_task_inspect_files_or.a21502b8')return tr('ui.describe_a_task_inspect_files_or_delegate_work_changes_.a21502b8');
    if(typeof node==='string'){const trimmed=node.trim();return trimmed?node.replace(trimmed,tr(trimmed)):node;}
    if(!React.isValidElement(node))return node;
    if(node.type==='header')return null;
    if(['status','activity','activity-toggle'].includes(node.props.id))return null;
    if(node.props.id==='provider-dialog')return <ProviderDialog bases={JSON.parse(AcpClient.documentBases())} edit={data.providerAction==='edit'}
      apply={patch=>update(x=>({providerOriginal:{},provider:{...x.provider,...patch}}))} setup={data.providerAction==='setup'} opened={data.dialog==='provider-dialog'} close={()=>update({dialog:ref.current.providerAction==='setup'?'':'settings',provider:{...ref.current.provider,secret:''}})} save={saveProvider} provider={data.provider} set={setProvider} setKind={kind=>update(x=>({provider:{...x.provider,...(x.provider.privateMode?{privateMode:false,secret:'',auth:true}:{}),kind,url:defaults[kind],context:'',model:kind==='chatgptplan'?'auto':kind==='cloudflaredecision'?'@cf/cloudflare/clef-2':''}}))} chooseCatalog={index=>{if(index===''){setProvider('catalog','');return;}const c=catalog[Number(index)].config;update(x=>({providerOriginal:c,provider:{...x.provider,catalog:index,kind:c.kind,url:c.base_url,model:c.model,context:c.context_limit??'',auth:c.requires_auth!==false}}));}} catalog={catalog} tr={tr} status={data.status}/>;
    const props={...controls[node.props.id]};
    if(composerOptions?.designer){
      const id=node.props.id;
      if(['prompt','mode','effort','upload','upload-directory'].includes(id))
        props.disabled=!!props.disabled||composerOptions.disabled;
      if(id==='prompt')props['aria-label']=composerOptions.placeholder;
      if(id==='send'){
        props.disabled=!!props.disabled||composerOptions.sendDisabled;
        props.className='design-send';
      }
    }
    if(node.props.id==='prompt' && data.compact && s.backend==='local'){
      const info=commandInfo(data.prompt,tr);
      if(info?.values) return <React.Fragment key="workflow">
        <div className="workflow-draft">
          <span>{tr('ui.review.run')} · <bdi>{info.name}</bdi></span>
          <button onClick={()=>insertCommand(data.prompt)}>{tr('ui.edit.34418049')}</button>
          <button onClick={()=>insertCommand('')}>{tr('ui.remove.6135d415')}</button>
        </div>
        {React.cloneElement(node,{...props,hidden:true})}
      </React.Fragment>;
    }
    if(node.type==='option'&&['none','minimal','low','medium','high','xhigh'].includes(node.props.children)){props.value=node.props.children;props.children=tr({none:'ui.none.da5930e5',minimal:'ui.minimal.8b5f2a61',low:'ui.low.aa9e366f',medium:'ui.medium.a567bdaa',high:'ui.high.b1c27820',xhigh:'ui.extra_high.8672864e'}[node.props.children]);}
    for(const attr of ['aria-label','placeholder','title'])if(typeof node.props[attr]==='string')props[attr]=tr(node.props[attr]);
    if(composerOptions?.designer&&node.props.id==='prompt')props.placeholder=composerOptions.placeholder;
    let children=Object.hasOwn(props,'children')?props.children:React.Children.map(node.props.children,child=>decorate(child,composerOptions));
    if(node.props.id==='empty-state'&&s.backend==='local')children=<>
      <svg className="welcome-mark" viewBox="0 0 48 48" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinejoin="round">
        <path d="M24 3 44 14 24 25 4 14Z"/><path d="m4 24 20 11 20-11M4 34l20 11 20-11"/>
      </svg>
      {children}
      {reportButton}
      <div className="cap-actions">
        {React.cloneElement(capabilitiesButton, {}, <>{capabilitiesButton.props.children}<small>{tr('ui.review.capHint')}</small></>)}
        {React.cloneElement(documentsButton, {}, <><Icon name="file"/>{documentsButton.props.children}<small>{tr('ui.review.docHint')}</small></>)}
      </div>
      {shelfButton}
    </>;
    if(node.props.id==='auth'){
      // Anti-phishing: show the exact origin, put Passkey (origin-bound)
      // first, and demote recovery-key entry to a warned secondary section.
      const parts=React.Children.toArray(children);
      const byId=id=>parts.find(child=>child.props?.id===id);
      const rest=parts.filter(child=>!['key','recovery','passkey','create-vault','force-local'].includes(child.props?.id)&&child.props?.htmlFor!=='key');
      const keyLabel=parts.find(child=>child.props?.htmlFor==='key');
      const hasVault=(()=>{try{return !!localStorage.getItem('wasm-agent/vault/v1');}catch{return true;}})();
      props.className=hasVault?'':'vault-setup';
      children=<><div className="vault-access">{hasVault?rest:<h1 id="auth-title">{tr('ui.table.setup')}</h1>}
        {!hasVault&&<p className="auth-welcome">{tr('ui.table.welcome')}</p>}
        <p className="auth-origin">{tr('ui.auth.origin',{origin:location.origin})}</p>
        {!hasVault&&byId('create-vault')}{byId('passkey')}
        <details open={hasVault}>
          <summary>{tr('ui.auth.recovery_advanced')}</summary>
          <p className="auth-warning" role="note">{tr('ui.auth.recovery_warning')}</p>
          {keyLabel}{byId('key')}{byId('recovery')}
        </details>
        {hasVault&&byId('create-vault')}{byId('force-local')}
        {language('language-auth')}{data.error&&<p role="alert">{tr(data.error)}</p>}
        <Backup tr={tr} AcpClient={AcpClient} locked/><Maintenance tr={tr} stop={stopForMaintenance} compact/>
      </div></>;
    }
    if(node.props.id==='workspace'){props.className=(node.props.className||'layout')+(editorOpen?' editor-open':'')+(sidebarCollapsed?' sidebar-collapsed':'')+(resizing?' panel-resizing':'');props.ref=layoutRef;props.style={...props.style,'--editor-ratio':panelRatio};children=<><button id="sidebar-toggle" aria-controls="session-sidebar" aria-expanded={data.sidebar} aria-label={tr('ui.open_conversations.9b5a774f')} onClick={()=>update({sidebar:!data.sidebar})}><Icon name="menu"/></button><ActionIcon id="editor-toggle" className="editor-toggle" aria-label={tr('ui.editor.expand')} title={tr('ui.editor.expand')} aria-expanded={editorOpen} variant="subtle" onClick={()=>setEditorOpen(true)}><Icon name="panel"/></ActionIcon>{children}{editorOpen&&data.client&&<div className="panel-resize" role="separator" tabIndex={0} aria-orientation="vertical" aria-label={tr('ui.editor.resize')} aria-valuemin={20} aria-valuemax={80} aria-valuenow={Math.round(panelRatio*100)} onPointerDown={e=>{if(e.button!==0)return;e.currentTarget.setPointerCapture(e.pointerId);setResizing(true);updatePanelWidth(e.clientX);}} onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))updatePanelWidth(e.clientX);}} onPointerUp={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))e.currentTarget.releasePointerCapture(e.pointerId);setResizing(false);}} onLostPointerCapture={()=>setResizing(false)} onKeyDown={e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();setPanelRatio(value=>Math.max(.2,Math.min(.8,value+(e.key==='ArrowLeft'?.02:-.02))));}}}/ >}{editorOpen&&data.client&&!selectedTool.headless&&<ToolPanel key={selectedTool.revision} client={data.client} tr={tr} locale={data.prefs.locale} workspace={pluginWorkspace} selected={selectedTool} generation={launchGenerations[selectedTool.id]} packages={enabledTools} onSelect={selectTool} onDirty={value=>{editorDirty.current=value;}} onClose={closeToolPanel}/>}{data.client&&enabledTools.filter(pkg=>pkg.headless&&(headlessRevisions.includes(pkg.revision)||(editorOpen&&selectedTool.id===pkg.id))).map(pkg=><ToolPanel key={pkg.revision} client={data.client} tr={tr} locale={data.prefs.locale} workspace={pluginWorkspace} selected={pkg} generation={launchGenerations[pkg.id]} visible={editorOpen&&selectedTool.id===pkg.id} packages={enabledTools} onSelect={selectTool} onClose={closeToolPanel}/>)}{data.client&&ownedInstances.map(instance=>{
        const pkg=enabledTools.find(row=>row.revision===instance.revision);
        return pkg?<ToolPanel key={instance.key} instance={instance} client={data.client} tr={tr} locale={data.prefs.locale}
          workspace={pluginWorkspace} selected={pkg} generation={launchGenerations[pkg.id]} visible={false}/>:null;
      })}</>;}
    if(node.props.className==='settings-content'){
      const fields=React.Children.toArray(children);
      const field=id=>fields.find(child=>child.props?.id===id);
      const workspace=category=><WorkspaceSettings settingsOpen={data.dialog==='settings'} {...{category,tr,insertCommand,acpServer}} companions={availableCompanions} request={settingsRequest}
        remoteSession={s.backend==='goose'?s.active:null}/>;
      const tabs=[
        ['models','ui.settings.models'],['chat','ui.settings.chat'],['agent','ui.settings.agent'],
        ['prompts','ui.settings.prompts'],['extensions','ui.settings.extensions'],['recipes','ui.settings.recipes'],
        ['keyboard','ui.settings.keyboard'],['auth','ui.settings.auth'],['app','ui.settings.app'],
      ];
      children=<Tabs defaultValue="models" keepMounted={false}>
        <Tabs.List>{tabs.map(([value,label])=><Tabs.Tab key={value} value={value}>{tr(label)}</Tabs.Tab>)}</Tabs.List>
        <Tabs.Panel value="models"><h3>{tr('ui.system_one.system2_title')}</h3>{field('settings-models')}{data.client&&<ProviderBudget client={data.client} locale={data.prefs.locale}/>}{data.client&&<SystemOneRoutingSettings key={data.providerRevision||0} request={settingsRequest} tr={tr}/>}
          {data.client&&<VoiceSettings client={data.client} plugins={tools} companions={availableCompanions} tr={tr}/>}</Tabs.Panel>
        <Tabs.Panel value="chat"><section className="settings-block">
          <Select label={tr('ui.permissions.2133803e')} value={s.mode||'smart'} comboboxProps={{withinPortal:false}}
            data={snapshotMode.map(mode=>({value:mode.id,label:tr(mode.name)}))}
            disabled={busy||!snapshotMode.length} onChange={modeId=>{if(modeId)doSession('session/set_mode',{sessionId:s.active,modeId});}}/>
          {s.backend==='local' && <ReviewHistory key={s.active} request={settingsRequest} tr={tr} busy={busy}/>}
        </section></Tabs.Panel>
        <Tabs.Panel value="agent">
          <section className="settings-block"><AcpSettings catalog={data.acp} updateCatalog={updateAcp} companions={availableCompanions} disabled={busy||s.sessions_loading} tr={tr}/></section>
          {field('settings-workspace')}
          {workspace('agent')}
          <section className="settings-block" id="settings-background"><InfoHeading text={tr('ui.background.title')} hint={tr('ui.background.transport_details')}/><BackgroundJobs openSession={openBackground} request={settingsRequest} tr={tr}/></section>
        </Tabs.Panel>
        <Tabs.Panel value="prompts">{workspace('prompts')}</Tabs.Panel>
        <Tabs.Panel value="extensions">
          {workspace('extensions')}
          <section className="settings-block">
            <Switch id="allow-run-javascript" label={tr('ui.javascript.enable')} checked={allowJS} onChange={e=>{
              const enabled=e.currentTarget.checked;
              run(()=>globalThis.wasmAgentSetJavaScriptEnabled(enabled));
            }}/>
            <p>{tr('ui.javascript.warning')}</p>
          </section>
          <section className="settings-block">
            <InfoHeading text={tr('ui.browser_controller.163d0907')} hint={tr('ui.browser_controller.rules')} size="md"/>
            <label htmlFor="browser-controller-transport">{tr('ui.browser_control_companion.07e55989')}</label>
            <select id="browser-controller-transport" value={availableCompanions[(browserOptions.transport||'extension')+'Browser']?(browserOptions.transport||'extension'):''} onChange={e=>saveBrowserOption('transport',e.currentTarget.value)}>
              <option value="" disabled>{tr('ui.proxy.unavailable')}</option>
              {availableCompanions.extensionBrowser&&<option value="extension">Extension</option>}
              {availableCompanions.userscriptBrowser&&<option value="userscript">Userscript</option>}
            </select>
            <p className="settings-field-note">{tr('ui.the_browser_control_companion_is_configured.982a3ffa')}</p>
            {availableCompanions[(browserOptions.transport||'extension')+'Browser']&&<>
              <h4 className="settings-subheading">{tr('ui.browser_control_window.54872644')}</h4>
              <Switch label={tr('ui.use_private_window.6dbb88e3')} description={browserOptions.transport==='userscript'?tr('browser.userscript.window_capabilities'):tr('ui.private_windows_require_permission_for_the.89ac65c3')} checked={!!browserOptions.private} onChange={e=>saveBrowserOption('private',e.currentTarget.checked)}/>
              <Switch label={tr('ui.open_in_foreground.a8890e99')} checked={!!browserOptions.foreground} onChange={e=>saveBrowserOption('foreground',e.currentTarget.checked)}/>
            </>}
          </section>
          <CompanionSettings tr={tr}/>
          <section className="settings-block"><h3>{tr('ui.tools.title')}</h3><ToolPackages tr={tr} rows={tools} client={data.client} onLaunchChange={restartPlugin} runningIds={runningPluginIds} onForceClose={forceClosePlugin}/></section>
        </Tabs.Panel>
        <Tabs.Panel value="recipes">{workspace('recipes')}{s.backend==='local' && <section className="settings-block"><OptimizePanel request={settingsRequest} tr={tr} busy={busy}/></section>}</Tabs.Panel>
        <Tabs.Panel value="keyboard"><section className="settings-block"><dl>
          <dt><kbd>Enter</kbd></dt><dd>{tr('ui.send.c5636489')}</dd>
          <dt><kbd>Shift</kbd> + <kbd>Enter</kbd></dt><dd>{tr('ui.settings.newline')}</dd>
          <dt><kbd>↑</kbd> / <kbd>↓</kbd></dt><dd>{tr('ui.settings.draft_history')}</dd>
          <dt><kbd>Tab</kbd></dt><dd>{tr('ui.settings.mention_complete')}</dd>
          <dt><kbd>Esc</kbd></dt><dd>{tr('ui.settings.close_sidebar')}</dd>
        </dl></section></Tabs.Panel>
        <Tabs.Panel value="auth">
          {field('settings-auth')}
          {data.client&&data.backupPending&&<section className="settings-block"><InfoHeading text={tr('ui.backup.decouple_title')} hint={tr('ui.backup.decouple_help')} size="md"/><Button disabled={busy} onClick={()=>run(()=>scoped(async()=>{if(!confirm(tr('ui.backup.decouple_confirm')))return;const recovery=await data.client.decoupleBackup();security();update({recovery,recoveryDescription:'ui.backup.decouple_done',dialog:'recovery-dialog'});} ))}>{tr('ui.backup.decouple_button')}</Button></section>}
          {field('settings-idle')}
          {data.client&&<section className="settings-block"><h3>{tr('ui.secrets.title')}</h3><CredentialStore client={data.client} tr={tr}/></section>}
        </Tabs.Panel>
        <Tabs.Panel value="app">
          <NetworkSettings tr={tr} packages={tools}/>
          <section className="settings-block" id="debug-settings">
            <Switch id="debug-enabled" label={tr('ui.debug.enabled')} checked={!!data.prefs.debug_enabled}
              onChange={e=>savePreferences({debug_enabled:e.currentTarget.checked})}/>
            <Select id="debug-level" label={tr('ui.debug.level')} value={data.prefs.debug_level || 'info'}
              comboboxProps={{withinPortal:false}} allowDeselect={false}
              data={levels.map(value=>({value,label:tr('ui.debug.'+value)}))}
              onChange={value=>{if(value)savePreferences({debug_level:value});}}/>
            <small>{tr('ui.debug.hint')}</small>
            {debugFailed && <p role="alert">{tr('ui.debug.failed')}</p>}
          </section>
          {language('language-settings')}{field('settings-appearance')}
          <section className="settings-block"><InfoHeading text={tr('ui.storage.title')} hint={tr('ui.storage.scope')}/>
            <StorageUsage client={data.client} tr={tr} locale={data.prefs.locale}/>
            <div><Backup tr={tr} client={data.client} AcpClient={AcpClient} running={busy||s.running}/></div>
          </section>
          {data.client&&<Connections tr={tr} onCloud={queueCloud} client={data.client} locale={data.prefs.locale} running={busy||s.running}/>}
          <Maintenance tr={tr} stop={stopForMaintenance} disabled={busy||s.running}/>
        </Tabs.Panel>
        {field('settings-notice')}
      </Tabs>;
    }
    if(node.props.id==='remote-sessions'&&acpServer){
      const [heading,refreshButton,...rows]=React.Children.toArray(children);
      children=<>{heading}{data.acp.servers.length>1
        ? <select id="acp-session-server" aria-label={tr('ui.acp.server')} value={data.acp.selected} disabled={busy||s.sessions_loading}
            onChange={event=>{const id=event.currentTarget.value;run(()=>updateAcp({action:'select',id}));}}>
          {data.acp.servers.map(server=><option key={server.id} value={server.id}>{server.name}</option>)}
        </select>
        : <p className="acp-server-name">{acpServer.name}</p>}
        {refreshButton}
        {!s.remote_connected&&s.warning&&<p className="acp-connection-warning" role="status">{tr(s.warning)}</p>}
        {rows}</>;
    }
    if(node.props.id==='local-sessions')children=<>{s.backend==='local'&&<Button className="shelf-open" variant="subtle" disabled={busy} onClick={()=>apps.go('library')}>{tr('ui.shelf.title')}</Button>}<Button variant="subtle" onClick={()=>setSearch(x=>({...x,open:true}))}>{tr('ui.search_local_sessions.4053fbbb')}</Button>{children}</>;
    if(node.props.id==='session-sidebar')children=<><div className="sidebar-heading"><strong className="sidebar-brand">WASM AGENT</strong><ActionIcon className="sidebar-collapse" aria-label={tr(sidebarCollapsed?'ui.sidebar.expand':'ui.sidebar.collapse')} title={tr(sidebarCollapsed?'ui.sidebar.expand':'ui.sidebar.collapse')} aria-expanded={!sidebarCollapsed} variant="subtle" onClick={()=>setSidebarCollapsed(value=>!value)}><Icon name="panel"/></ActionIcon></div><div className="sidebar-content">{children}</div><div className="sidebar-actions"><ActionIcon id="settings-toggle" aria-expanded={data.dialog==='settings'} aria-label={tr('ui.settings.0d8619aa')} title={tr('ui.settings.0d8619aa')} variant="subtle" onClick={()=>{profiles();update({dialog:'settings',sidebar:false});}}><Icon name="settings"/></ActionIcon><ActionIcon id="lock" aria-label={tr('ui.lock.f0dcdd26')} title={tr('ui.lock.f0dcdd26')} variant="subtle" onClick={()=>run(manualLock)}><Icon name="lock"/></ActionIcon></div></>;
    if(node.type==='main'){
      const nodes=React.Children.toArray(node.props.children);
      const composer=nodes.find(child=>React.isValidElement(child)&&child.props.className==='composer');
      const conversation=nodes.filter(child=>child!==composer);
      children=<><div className="conversation-scroll" onScroll={e=>{const el=e.currentTarget;scroll.current.follow=el.scrollHeight-el.scrollTop-el.clientHeight<60;}}>{conversation.map(child=>decorate(child))}{(s.running||!!data.optimistic[s.active])&&<div className="agent-running" role="status" aria-live="polite"><span>{tr(data.pending.length?'ui.running.waiting_approval':(s.details||[]).some(d=>d.status==='running'&&d.kind==='tool')?'ui.running.tool':'ui.running.waiting_model')}</span><span className="agent-running-dots" aria-hidden="true"><i/><i/><i/></span></div>}</div><div className="composer-dock">{decorate(composer)}</div></>;

      if(active && apps.loading)children=<p role="status">{tr('ui.cap.loading')}</p>;
      else if(active && apps.show) {
        const permission=conversation.find(child=>child?.props?.id==='permissions');
        const settings=conversation.find(child=>child?.props?.id==='settings');
        children=<>
          {settings&&decorate(settings)}
          <AppWorkspace key={s.active} workspace={apps} invokeMiniApp={invokeMiniApp} client={data.client} tr={tr} remote={remote} target={target} snapshot={s} activityLabels={activityLabels}
            composer={options=>decorate(composer,options)}
            composerReady={draftOwner.current===apps.id}
            designerSubmit={designerSubmit}
            message={data.prompt}
            setMessage={prompt=>{if(ref.current.client===data.client&&state().active===s.active)update({prompt,compact:false});}}
            attachmentCount={(attachments[s.active]||[]).length}
            sendDraft={send}/>
          {permission&&decorate(permission)}
        </>;
      } else if(active && apps.run){
        children=<><button className="app-return" onClick={apps.home}>{tr('ui.project.resume')} · {apps.run.definition.title}</button>{children}</>;
      } else if(apps.current?.error)children=<><p role="alert">{tr(apps.current.error)}</p>{children}</>;
    }
    if(node.props.className==='controls'){
      const list=React.Children.toArray(node.props.children);
      const pick=(ids)=>list.filter(n=>React.isValidElement(n)&&ids.includes(n.props.id||n.props.htmlFor)).map(n=>decorate(n,composerOptions));
      const blocked=!!composerOptions?.disabled;
      const actionButton=button=>blocked?React.cloneElement(button,{disabled:true}):button;
      children=<><Popover position="top-start" withArrow shadow="md"><Popover.Target><ActionIcon variant="light" radius="xl" size="lg" disabled={blocked} aria-label={tr('ui.files.a11ac5ef')}><Icon name="plus"/></ActionIcon></Popover.Target><Popover.Dropdown className="composer-framework-popover">{actionButton(documentsButton)}{actionButton(shelfButton)}{s.backend==='goose'?<>
        {[
          ['attach',tr('ui.attach_to_remote_message.ed96fc00')],
          ['upload',tr('ui.upload_files_to_remote_workspace.fef11d27')],
          ['directory',tr('ui.upload_folder_to_remote_workspace.9091a9e7')],
        ].map(([kind,label])=><label className="upload-button" key={kind}>{label}
          <input type="file" hidden multiple webkitdirectory={kind==='directory'?'':undefined}
            onChange={e=>{remoteFiles([...e.currentTarget.files],kind);e.currentTarget.value='';}}/>
        </label>)}
      </>:<>{actionButton(capabilitiesButton)}{actionButton(reportButton)}{pick(['upload','upload-directory'])}</>}</Popover.Dropdown></Popover><Popover position="top-start" withArrow shadow="md" onChange={opened=>{if(opened){update({modelQuery:''});loadModels();}else modelCombo.closeDropdown();}}><Popover.Target><Button variant="subtle" disabled={blocked} className="model-menu-trigger" size="xs" rightSection={<Icon name="chevron"/>}>{data.model||tr('ui.model.c98e118e')}</Button></Popover.Target><Popover.Dropdown className="composer-framework-popover"><Combobox store={modelCombo} withinPortal={false} onDropdownOpen={()=>{if(!ref.current.catalog.length)loadModels();}} onOptionSubmit={value=>{modelCombo.closeDropdown();update({model:value});applyModel(value,ref.current.effort);}}><Combobox.Target><TextInput id="model" label={tr('ui.model.c98e118e')} value={data.model} disabled={locked||busy||blocked} autoComplete="off" rightSection={data.catalogLoading?<Loader size="xs"/>:<Combobox.Chevron/>} onFocus={()=>modelCombo.openDropdown()} onClick={()=>modelCombo.openDropdown()} onChange={e=>{update({model:e.currentTarget.value,modelQuery:e.currentTarget.value});modelCombo.openDropdown();}} onKeyDown={e=>{if(e.key==='Enter'&&(!modelCombo.dropdownOpened||modelCombo.getSelectedOptionIndex()<0)){e.preventDefault();modelCombo.closeDropdown();applyModel(ref.current.model,ref.current.effort);}}}/></Combobox.Target><Combobox.Dropdown><Combobox.Options>{data.catalog.filter(m=>!data.modelQuery||m.name.toLowerCase().includes(data.modelQuery.toLowerCase())||m.id.toLowerCase().includes(data.modelQuery.toLowerCase())).map(m=><Combobox.Option value={m.id} key={m.id}>{m.name}</Combobox.Option>)}{!data.catalog.length&&<Combobox.Empty>{data.catalogLoading?tr('ui.loading.1145661d'):data.catalogError||tr('ui.no_models_available.354792fa')}</Combobox.Empty>}</Combobox.Options></Combobox.Dropdown></Combobox>{pick(['effort'])}</Popover.Dropdown></Popover><div className="composer-spacer"/><VoiceButtons tr={tr} canListen={voiceCan.stt&&!speaking} canSpeak={voiceCan.tts&&!listening} disabled={locked||blocked} listening={listening} speaking={speaking} onToggleListen={()=>onVoice('stt')} onToggleSpeak={()=>onVoice('tts',composerOptions?.designer?[...(apps.current?.design?.history||[])].reverse().find(row=>!row.user)?.text:([...(s.transcript||[])].reverse().find(([user])=>!user)?.[1]||data.stream))}/>{pick(['mode','cancel','send'])}</>;
    }
    if(node.props.className==='composer'){
      const queued=attachments[s.active]||[];
      const context=s.backend==='local'?s.context_usage:null;
      const number=new Intl.NumberFormat(data.prefs.locale==='en'?'en':'zh-TW');
      const drop=event=>{if(composerOptions?.disabled){event.currentTarget.classList.remove('file-drag');event.preventDefault();return;}dropFiles(event);};
      const drag=event=>{if(!composerOptions?.disabled)dragEnter(event);else if(event.dataTransfer?.types.includes('Files'))event.preventDefault();};
      Object.assign(props,{onDragEnter:drag,onDragOver:drag,onDragLeave:dragLeave,onDrop:drop});
      children=<>{composerOptions?.leading}{queued.length>0&&<div className="queued-attachments">
        {queued.map((file,index)=><div className="attachment-card" key={index}>{file.preview?<img src={file.preview} alt={file.name}/>:<details><summary><Icon name="file"/> {file.name}</summary>{file.file?.type==='text/plain'&&<TextPreview file={file.file}/>}</details>}<button type="button" disabled={busy||composerOptions?.disabled} aria-label={file.name+' · '+tr('ui.remove.6135d415')} onClick={()=>setAttachments(all=>({...all,[s.active]:all[s.active].filter((_,i)=>i!==index)}))}><Icon name="close"/></button></div>)}
      </div>}
      {mentions.length>0&&<div className="slash-options" aria-label="ACP">
        {mentions.map(server=><Button type="button" key={server.id} size="compact-sm" variant="subtle" disabled={composerOptions?.disabled}
          onClick={()=>chooseDelegate(server)}>@{server.name}</Button>)}
      </div>}
      {(commandOptions.length>0||commandReply)&&<div className="slash-options" aria-label={tr('ui.slash_commands.52dbd41a')}>
        {commandReply&&(commandReply.includes('\n')?<details className="collapsed-block"><summary>{tr('ui.collapse.command_result',{count:commandReply.split('\n').length})}</summary><pre>{commandReply}</pre></details>:<pre>{commandReply}</pre>)}
        {commandOptions.map(command=><Button key={command.name} aria-label={command.name} size="compact-sm" variant="subtle" disabled={composerOptions?.disabled}
          title={command.description||undefined}
          onClick={()=>{insertCommand(command.name+command.suffix);setCommands([]);}}>{command.name}{command.description&&<span className="slash-description">{tr(command.description)}</span>}</Button>)}
      </div>}
      {context&&context.threshold>0&&<details className="context-usage">
        <summary>
          {tr('ui.context.estimate')} {number.format(context.estimate)} / {number.format(context.threshold)}
          <meter aria-label={tr('ui.context.estimate')} min={0} max={context.threshold}
            value={Math.min(context.estimate,context.threshold)}/>
        </summary>
        <div>{tr('ui.context.limit')} {number.format(context.limit)} tokens · {context.percent}%</div>
        {context.estimated_input_tokens!=null&&<div>{tr('ui.context.calibrated')} {number.format(context.estimated_input_tokens)} tokens</div>}
        {context.last_model&&<div>{tr('ui.context.provider_usage')} ({context.last_model}) ·
          {' '}{context.last_input==null?'—':number.format(context.last_input)} / {context.last_output==null?'—':number.format(context.last_output)} tokens</div>}
        <div>{tr('ui.context.help')}</div>
        {data.client&&<ProviderBudget client={data.client} locale={data.prefs.locale} compact/>}
      </details>}
      {children}</>;
      return <React.Fragment key="composer-area">{s.backend==='local'&&<TaskPlan plan={s.task_plan} tr={tr} busy={busy||composerOptions?.disabled} onOpen={sessionId=>doSession('session/load',{sessionId,cwd:'/workspace',mcpServers:[]})}/>}{React.cloneElement(node,props,children)}</React.Fragment>;
    }
    delete props.children;
    if(node.type==='button'&&['settings-close','activity-close'].includes(node.props.id))return <ActionIcon {...node.props} {...props} aria-label={tr('ui.off.c7fdddf7')} variant="subtle"><Icon name="close"/></ActionIcon>;
    if(node.type==='button'&&['send','cancel'].includes(node.props.id))return <ActionIcon {...node.props} {...props} aria-label={tr(node.props.id==='send'?'ui.send.c5636489':'ui.stop.ca4d973c')} title={tr(node.props.id==='send'?'ui.send.c5636489':'ui.stop.ca4d973c')} variant={node.props.id==='send'?'filled':'subtle'} type="button" radius="xl" size="lg"><Icon name={node.props.id}/></ActionIcon>;
    if(node.type==='button'&&['new-session','new-server-session','settings-toggle','activity-toggle','lock'].includes(node.props.id))return <Button {...node.props} {...props} variant={node.props.id==='send'?'filled':'subtle'} size="compact-sm">{children}</Button>;
    if(Object.hasOwn(props,'value'))props.defaultValue=undefined;
    if(Object.hasOwn(props,'checked'))props.defaultChecked=undefined;
    return React.cloneElement(node,props,children);
  }
  if(data.cloudGate)return <CloudGate gate={data.cloudGate} prefs={data.prefs}/>;
  return <ProjectContext.Provider value={projectRuntime}><MantineProvider forceColorScheme={data.prefs.light?'light':'dark'}>{data.cloudClosing&&<div id="cloud-draining" role="status" style={{position:'fixed',top:0,zIndex:9999}}>{tr('ui.inline.waiting_for_current_task.58796293')}</div>}{decorate(HtmlView())}
    {newBackend&&active&&<SessionChoice tr={tr} close={()=>setNewBackend(null)}
      chat={()=>{setNewBackend(null);doSession('session/new',newBackend==='local'?{backend:'local',cwd:'/workspace',mcpServers:[]}:{backend:'goose'});}}
      choose={()=>{apps.go('library',{backend:newBackend});setNewBackend(null);}}/>}
    {data.dialog==='capabilities'&&data.client&&s.backend==='local'&&<CapabilityDialog key={s.active} searchTerms={i18n.searchTerms}
      tr={tr} request={settingsRequest} plugins={tools} draft={data.prompt}
      submit={listening||attachments[s.active]?.length ? null : command=>{
        if(!canBrowse||ref.current.snapshot?.active!==s.active)return;
        update({prompt:command,dialog:''});
        send();
      }}
      openDesigner={canBrowse&&!apps.loading&&!apps.current?.run&&!apps.current?.design ?
        ()=>run(()=>invokeMiniApp({stage:'entry',draft:ref.current.prompt.trim()})) : null}
      chat={s.mode==='chat'} close={()=>update({dialog:''})} insert={text=>insertCommand(text,text.startsWith('/recipe '))}
      launch={id=>{
        if(id!==selectedTool.id&&!discardEditor())return;
        selectTool(id);
        setEditorOpen(true);
        update({dialog:''});
      }}/>}
    {data.dialog==='documents'&&active&&<DocumentDialog key={s.backend+':'+s.active}
      target={target} bases={bases} tr={tr} suspended={projectRuntime.suspended} close={()=>update({dialog:''})}
      ask={input=>projectRuntime.send(projectRuntime.skill('document-qa',input))}
      append={answer=>insertCommand([data.prompt,tr('ui.docs.answer')+'\n'+answer].filter(Boolean).join('\n\n'))}/>}
    {!locked&&data.reportSource!=null&&<TableReportDialog tr={tr} source={data.reportSource} onClose={()=>update({reportSource:null})}
      onDraft={busy||data.cloudClosing?null:s.backend==='local'?summary=>{
        update({reportSource:null});
        insertCommand([data.prompt,summary].filter(Boolean).join('\n\n'));
      }:null}/>}
    {!online&&<div className="offline-notice" role="status">{tr('ui.the_browser_is_offline_features_requiring.625349ef')}</div>}
    {data.error&&!locked&&<div className="ui-error" role="alert">{tr(data.error)}<button aria-label={tr('ui.off.c7fdddf7')} onClick={()=>update({error:''})}><Icon name="close"/></button></div>}
    <Modal opened={search.open} onClose={()=>setSearch(x=>({...x,open:false}))} title={tr('ui.search_local_sessions.4053fbbb')} closeButtonProps={{'aria-label':tr('ui.off.c7fdddf7')}}>
      <form onSubmit={e=>{e.preventDefault();searchLocal();}}><TextInput label={tr('ui.search_local_sessions.4053fbbb')} value={search.query} onChange={e=>{const query=e.currentTarget.value;setSearch(x=>({...x,query}));}}/><Button type="submit" disabled={search.busy||!search.query.trim()}>{tr('ui.search.03c481a6')}</Button></form>
      {search.error&&<p role="alert">{tr(search.error)}</p>}{search.searched&&!search.results.length&&<p>{tr('ui.no_matching_sessions.f5d91437')}</p>}
      {search.results.map((item,index)=><button className="search-result" key={index} onClick={()=>openResult(item)}><strong>{item.title||item.session_id}</strong><span>{item.text}</span></button>)}
    </Modal>

  </MantineProvider></ProjectContext.Provider>;
}

function VoiceButtons({tr,disabled,listening,speaking,canListen,canSpeak,onToggleListen,onToggleSpeak}) {
  if(!canListen&&!canSpeak)return null;
  return <>
    <ActionIcon className="voice-button" variant={listening?'filled':'subtle'} radius="xl" size="lg" disabled={disabled||!canListen}
      aria-label={tr(listening==='processing'?'ui.voice.processing':listening?'ui.voice.listening':'ui.voice.input')}
      title={tr(canListen?(listening==='processing'?'ui.voice.processing':listening?'ui.voice.listening':'ui.voice.input'):'ui.voice.unavailable')}
      onClick={onToggleListen}><Icon name="mic"/></ActionIcon>
    <ActionIcon className="voice-button" variant={speaking?'filled':'subtle'} radius="xl" size="lg" disabled={disabled||!canSpeak}
      aria-label={tr(speaking?'ui.voice.stop':'ui.voice.speak')}
      title={tr(speaking?'ui.voice.stop':'ui.voice.speak')}
      onClick={onToggleSpeak}><Icon name="speaker"/></ActionIcon>
  </>;
}


function TextPreview({file}) {const [text,setText]=useState('');useEffect(()=>{let active=true;file.text().then(value=>{if(active)setText(value);});return()=>{active=false;};},[file]);return <pre className="attachment-preview">{text}</pre>;}
