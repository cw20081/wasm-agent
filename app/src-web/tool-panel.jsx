import {pluginFrameAllow} from './plugin-frame-guard.mjs';
import {frameStorage} from './plugin-storage.mjs';
import {Icon} from './icon.jsx';
import React,{useEffect,useLayoutEffect,useRef,useState} from 'react';
import {ActionIcon,Button,FileButton,Group,NativeSelect,Text,TextInput} from '@mantine/core';
import {awaitToolPort,connectToolFrame} from './tool-rpc.js';
import {mountWorkspacePlugin,pluginFrameBlobUrl,readWorkspacePlugin,workspaceFrameUrl} from './workspace-plugin.js';
import {receivePluginFile,sendPluginFile} from './plugin-file-exchange.js';
import {authorizeClipboardRead} from './plugin-network.js';
import {bindPluginVault,workspaceModelReader,packages as installedPackages} from './tool-registry.js';

// Key the entire mount (state and effects), not only its iframe. A replacement
// iframe must never start with the preceding mount's object URL.
export function ToolPanel(props){
  const {client,generation,workspace,locale,selected,instance}=props;
  const mountKey=React.useMemo(()=>crypto.randomUUID(),
    [client,generation,workspace,locale,selected.id,selected.revision,selected.sandbox,instance]);
  return <ToolPanelMount key={mountKey} {...props}/>;
}
function ToolPanelMount({client,tr,locale,workspace,onClose,onDirty,onSelect,selected,packages,visible=!selected.headless,generation=0,instance=null}){
  const frame=useRef(),dirty=useRef(false),navigation=useRef();
  const [status,setStatus]=useState('ui.tools.connecting');
  // Layout effect, declared before the mount effect below: binding flushes
  // uninstall tombstones, and that must happen before the panel reads
  // plugin state/launch data, or a reinstalled plugin resurrects the
  // previous incarnation's settings.
  useLayoutEffect(()=>{bindPluginVault(client);},[client]);
  useEffect(()=>{
    if(instance)return; // A hidden child has no interactive clipboard UI.
    const onClipboard=async event=>{
      if(event.source!==frame.current?.contentWindow || event.origin!==(selected.builtin||selected.workspaceManifest?location.origin:'null') || event.data?.type!=='wasm-agent-clipboard' || event.ports.length!==1)return;
      const port=event.ports[0];
      try {
        if(!navigator.userActivation?.isActive)throw Error('User activation required');
        // Reads need recorded per-plugin consent; a click inside the plugin
        // (user activation) alone must not expose the clipboard.
        if(event.data.action==='read'){authorizeClipboardRead(selected.id,selected.name);port.postMessage({text:await navigator.clipboard.readText()});}
        else if(event.data.action==='write' && typeof event.data.text==='string' && event.data.text.length<=1048576){await navigator.clipboard.writeText(event.data.text);port.postMessage({ok:true});}
        else throw Error('Invalid clipboard request');
      }catch(error){port.postMessage({error:String(error.message||error)});}
      finally{port.close();}
    };
    window.addEventListener('message',onClipboard);return()=>window.removeEventListener('message',onClipboard);
  },[selected.id,selected.name,selected.builtin,selected.workspaceManifest,instance]);
  const [frameSrc,setFrameSrc]=useState(null);
  // Registry reads create fresh objects. Only a new revision or launch context should restart the frame.
  const inputs=useRef();
  useLayoutEffect(()=>{inputs.current={selected,onDirty,tr};});
  useLayoutEffect(()=>{
    const {selected,onDirty,tr}=inputs.current;
    setStatus('ui.tools.connecting');
    const timer=setTimeout(()=>setStatus('ui.tools.timeout'),selected.workspaceManifest?120000:10000);
    const abort=new AbortController();
    const strict=selected.workspaceManifest && selected.sandbox!==false;
    const connection=connectToolFrame({frame,pkg:selected,expectedOrigin:strict?location.origin:undefined,key:instance?.key??selected.revision,locale,
      onDirty:value=>{dirty.current=value;onDirty?.(value);},
      onReady:ready=>{clearTimeout(timer);setStatus(ready?'':'ui.tools.disconnected');},
      onError:message=>{clearTimeout(timer);setStatus(message);},
      editorRequest:source=>client.editorRequest(source),
    });
    let loaded=false,terminated=false;
    navigation.current=()=>{
      if(terminated)return;
      if(selected.workspaceManifest && selected.sandbox!==false && !frame.current?.src.startsWith('blob:')) return;
      connection.navigation();
      if (loaded) {
        // Teardown after unexpected loads is a fallback. In strict workspace
        // mode the parent guard already enforces frame-src before dispatch.
        terminated=true;
        abort.abort();
        clearTimeout(timer);
        console.warn('[WASM Plugin] frame navigated away; terminated:',selected.id);
        setStatus(tr('ui.tools.frame_navigated'));
        if(frame.current)frame.current.src='about:blank';
        return;
      }
      loaded=true;
      if(!selected.workspaceManifest)return;
      const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(120000)]);
      const target=frame.current;
      readWorkspacePlugin(selected,signal)
        .then(payload=>{
          // Manifest workspaceLaunchDefaults are not covered by pluginLaunch:
          // it only resolves `!secret.` references inside the saved launch
          // blob. Resolve the merged config here so defaults reach the frame
          // with real credential values; a missing credential throws and the
          // mount fails with a visible `ui.secrets.missing: <name>` status
          // instead of passing the literal "!secret.…" string to the plugin.
          const launchConfig=selected.workspaceLaunchDefaults && JSON.parse(client.resolvePluginLaunch(selected.id,JSON.stringify({
            ...selected.workspaceLaunchDefaults,...JSON.parse(client.pluginLaunch(selected.id,false)),
          })));
          // The child iframe's in-memory localStorage is kept inside its owner;
          // never read from or write back to the foreground Vault snapshot.
          const storage=selected.workspaceStorage!=='vault' ? undefined : instance ? {
            signal:abort.signal,state:instance.storage??selected.workspaceStorageDefaults??{},
            save(value){if(!abort.signal.aborted&&value.length<=262144)instance.storage=JSON.parse(value);},
          } : frameStorage(client,selected,abort.signal,
            ()=>installedPackages().some(row=>row.id===selected.id&&row.revision===selected.revision),
            ()=>{setStatus(tr('ui.tools.storageConflict'));abort.abort();});
          return mountWorkspacePlugin(target,payload,signal,storage,launchConfig,{pkg:selected,isolated:!!instance,signal:abort.signal,readWorkspaceFile:workspaceModelReader(client,selected,abort.signal)});
        })
        .catch(error=>{if(!abort.signal.aborted){clearTimeout(timer);
          const secret=/ui\.secrets\.(unauthorized|missing): ([A-Za-z0-9_-]+)/.exec(error.message||'');
          setStatus(secret?tr('ui.secrets.'+secret[1],{name:secret[2]}):error.message);}});
    };
    let blobUrl=null;
    const guardNavigation=event=>{
      if(event.source===frame.current?.contentWindow && event.origin===location.origin &&
         event.data?.type==='wasm-agent-plugin-guard-navigated')navigation.current?.();
    };
    if(strict) {
      addEventListener('message',guardNavigation);
      pluginFrameBlobUrl(abort.signal,!instance,selected.name).then(blob=>{
        if(abort.signal.aborted)return URL.revokeObjectURL(blob);
        blobUrl=blob;
        setFrameSrc(blob);
      })
        .catch(error=>{if(!abort.signal.aborted){clearTimeout(timer);
          const secret=/ui\.secrets\.(unauthorized|missing): ([A-Za-z0-9_-]+)/.exec(error.message||'');
          setStatus(secret?tr('ui.secrets.'+secret[1],{name:secret[2]}):error.message);}});
    } else {
      setFrameSrc(null);
    }
    return()=>{
      clearTimeout(timer);
      abort.abort();
      if(strict)removeEventListener('message',guardNavigation);
      if(blobUrl)URL.revokeObjectURL(blobUrl);
      navigation.current=null;
      connection.close();
      dirty.current=false;
      onDirty?.(false);
    };
  },[client,generation,workspace,locale,selected.id,selected.revision,selected.sandbox,instance]);
  useEffect(()=>{
    if(instance)return; // An ephemeral child cannot block closing the parent UI.
    const warn=event=>{if(dirty.current){event.preventDefault();event.returnValue='';}};
    addEventListener('beforeunload',warn);
    return()=>removeEventListener('beforeunload',warn);
  },[instance]);
  const discard=()=>!dirty.current||confirm(tr('ui.editor.discard'));
  const title=selected.builtin?tr(selected.name):selected.name;
  const url=new URL(selected.workspaceManifest?workspaceFrameUrl(selected):selected.view);
  if(selected.builtin)url.searchParams.set('locale',locale);
  else url.searchParams.set('wasm-agent-revision',selected.revision);
  // A strict plugin creates its iframe only after this mount's verified blob
  // is ready. No initial about:blank or old blob load can be mistaken for
  // the first document. Every later actual load is still treated as navigation.
  const strict=selected.workspaceManifest && selected.sandbox!==false;
  const src=strict ? frameSrc : url.href;
  const pluginFrame=src&&<iframe ref={frame} src={src} title={title}
    referrerPolicy="no-referrer" sandbox={selected.builtin||strict?undefined:selected.workspaceManifest&&selected.sandbox===false?'allow-scripts allow-same-origin':'allow-scripts'}
    allow={selected.builtin?undefined:pluginFrameAllow(!instance)}
    onLoad={event=>{if(event.currentTarget===frame.current)navigation.current?.();}}/>;
  return <section className={visible?'workspace-editor-panel':undefined} hidden={!visible} aria-label={title}>
    <div className="workspace-editor-toolbar">
      {(!packages||packages.length===1)?<Text size="sm" fw={600}>{title}</Text>:
        <NativeSelect aria-label={tr('ui.tools.select')} value={selected.id}
          data={packages.map(row=>({value:row.id,label:row.builtin?tr(row.name):row.name}))}
          onChange={event=>{if(discard())onSelect(event.currentTarget.value);}}/>}
      <ActionIcon variant="subtle" aria-label={tr('ui.editor.close')} onClick={()=>{if(discard())onClose();}}><Icon name="close"/></ActionIcon>
    </div>
    {!selected.builtin&&status&&<Text role="status" size="xs">{tr(status)}</Text>}
    {visible&&selected.workspaceFileExchange&&<FileExchange key={generation} pkg={selected} tr={tr} ready={!status}/>}
    {pluginFrame}
  </section>;
}

function FileExchange({pkg,tr,ready}) {
  const [name,setName]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const active=useRef(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  const transfer=async action=>{
    if(active.current)return;
    const controller=new AbortController();
    active.current=controller;
    setBusy(true);
    setError('');
    try {
      await navigator.locks.request('wasm-agent-file-exchange:'+pkg.id,{signal:controller.signal},async()=>{
        const call=await awaitToolPort(pkg,controller.signal);
        await action((method,args)=>call(method,args,controller.signal));
      });
    } catch(error) {
      if(!controller.signal.aborted)setError(error.message);
    } finally {
      active.current=null;
      if(!controller.signal.aborted)setBusy(false);
    }
  };
  const upload=file=>transfer(async call=>{
    await sendPluginFile(call,file.name,file);
    setName(file.name);
  });
  const download=()=>transfer(async call=>{
    const filename=name.trim();
    const href=URL.createObjectURL(await receivePluginFile(call,filename));
    const link=document.createElement('a');
    link.href=href;
    link.download=filename;
    link.click();
    setTimeout(()=>URL.revokeObjectURL(href),30000);
  });
  return <Group px="xs" pb="xs" gap="xs">
    <FileButton onChange={file=>file&&upload(file)}>{props=>
      <Button {...props} size="xs" disabled={!ready||busy}>{tr('ui.tools.file_upload')}</Button>}</FileButton>
    <TextInput size="xs" aria-label={tr('ui.tools.file_name')} placeholder={tr('ui.tools.file_name')}
      value={name} onChange={event=>setName(event.currentTarget.value)}/>
    <Button size="xs" disabled={!ready||busy||!name.trim()} onClick={download}>{tr('ui.tools.file_download')}</Button>
    {error&&<Text size="xs" role="alert">{tr(error)}</Text>}
  </Group>;
}
