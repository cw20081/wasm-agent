import React, {useLayoutEffect, useRef, useState} from 'react';
import {appFrameMessage, previewGuestWindow} from './preview.mjs';
import {voiceRequest, playbackGrant} from './app-voice.mjs';
import {createVoiceController} from './voice-controller.mjs';

function reply(port, data) {
  try {port.postMessage(data);} finally {port.close();}
}
// Private per-operation port. Recording always needs an actual host click.
// Playback may reuse only an explicit playback grant, never a recipe or agent grant.
export function AppSpeech({frame, client, sandboxEnabled, token, tr, enabled, session}) {
  const current = useRef(null);
  const [view,setView] = useState(null);
  const [granted,setGranted]=useState(false);
  const revoke=()=>{
    playbackGrant(client,session,'revoke',sandboxEnabled,'revoke');
    setGranted(false);
    if(current.current?.op==='tts') current.current.end('AbortError');
  };
  const t = k => tr('ui.project.voice.'+k);
  useLayoutEffect(() => {
    const cancel = () => current.current?.end('AbortError');
    const visibility = () => {if(document.hidden) cancel();};
    function refresh(){
      try {
        const c=createVoiceController(client);
        if(current.current && c.route(current.current.op).key!==current.current.route.key) cancel();
        setGranted(playbackGrant(client,session,c.route('tts').key,sandboxEnabled));
      } catch {
        cancel();playbackGrant(client,session,'invalid',sandboxEnabled,'revoke');setGranted(false);
      }
    }
    const storage=(e)=>{if(!e.key||e.key==='wasm-agent/vault/v1') refresh();};
    refresh();
    function receive(event) {
      if (!appFrameMessage(event,frame.current,sandboxEnabled) || event.data?.type !== 'app-voice-v1' ||
          event.ports.length !== 1) return;
      const port=event.ports[0], request=voiceRequest(event.data,token);
      if (!request) return reply(port,{error:'DataError'});
      if (!enabled || current.current || document.hidden) return reply(port,{error:'InvalidStateError'});
      let controller,route;
      try {
        controller=createVoiceController(client);
        if(!controller.available(request.op)) return reply(port,{error:'NotSupportedError'});
        route=controller.route(request.op);
      } catch { return reply(port,{error:'NotSupportedError'}); }
      const outer=frame.current, guest=event.source;
      const inner=sandboxEnabled ? outer.contentDocument?.querySelector('iframe[data-preview-guest]') : null;
      const ac=new AbortController();
      const stillHere=()=>outer===frame.current && outer.isConnected && !outer.hidden && !document.hidden &&
        previewGuestWindow(outer,sandboxEnabled)===guest;
      const row={...request,route,phase:'review',finish:()=>{}};
      let timeout;
      row.end=(error,text)=>{
        if(current.current!==row) return;
        current.current=null;
        clearTimeout(timeout);
        outer.removeEventListener('load',cancel);
        inner?.removeEventListener('load',cancel);
        if(error) ac.abort();
        setView(null);
        reply(port,error?{error}: {text});
      };
      row.start=async(remember=false)=>{
        if(current.current!==row || row.phase!=='review') return;
        if(!stillHere()) return row.end('AbortError');
        clearTimeout(timeout);
        timeout=setTimeout(()=>row.end('TimeoutError'),270000);
        row.phase='active'; setView({...row});
        try {
          if(controller.route(request.op).key!==route.key) return row.end('NotAllowedError');
          const options={...(request.lang?{lang:request.lang}:{}),signal:ac.signal,expectedRouteKey:route.key};
          let text;
          if(request.op==='stt'){
            const recording=controller.listen(options);
            row.finish=()=>{
              if(current.current!==row || row.phase!=='active') return;
              row.phase='processing';setView({...row});
              try {recording.stop();} catch {row.end('OperationError');}
            };
            setView({...row});
            text=await recording.result;
            if(typeof text!=='string'||text.length>65536) return row.end('DataError');
          } else await controller.speak({...options,text:request.text});
          if(current.current===row && remember && request.op==='tts' && stillHere() && controller.route('tts').key===route.key)
            setGranted(playbackGrant(client,session,route.key,sandboxEnabled,'allow'));
          row.end(stillHere()?null:'AbortError',text);
        } catch(error) {
          // Do not disclose host exception messages, upstream responses or URLs.
          const name=error?.name;
          row.end(['AbortError','NotAllowedError','NotSupportedError','InvalidStateError','TimeoutError'].includes(name)?name:'OperationError');
        }
      };
      current.current=row;
      port.onmessage=({data})=>{if(current.current!==row)return;if(data==='cancel')row.end('AbortError');else if(data==='finish')row.finish();};
      port.onmessageerror=()=>row.end('DataError');
      outer.addEventListener('load',cancel);
      inner?.addEventListener('load',cancel);
      timeout=setTimeout(()=>row.end('TimeoutError'),60000);
      if(request.op==='tts' && playbackGrant(client,session,route.key,sandboxEnabled)) row.start();
      else setView({...row});
    }
    window.addEventListener('wasm-agent-voice-settings-changed',refresh);
    window.addEventListener('storage',storage);
    window.addEventListener('message',receive);
    document.addEventListener('visibilitychange',visibility);
    window.addEventListener('pagehide',cancel);
    return ()=>{
      window.removeEventListener('wasm-agent-voice-settings-changed',refresh);
      window.removeEventListener('storage',storage);
      window.removeEventListener('message',receive);
      document.removeEventListener('visibilitychange',visibility);
      window.removeEventListener('pagehide',cancel);
      cancel();
    };
  },[frame,client,sandboxEnabled,token,enabled,session]);
  const revokeButton=granted && <button type="button" className="app-voice-revoke" onClick={revoke}>{t('revoke')}</button>;
  if (!view) return revokeButton || null;
  return <section className="project-review app-voice-review" role={view.phase==='review'?'alertdialog':'status'}
    aria-label={t(view.op)}>
    <strong>{t(view.op)}</strong>
    <span className="app-voice-route">{tr('ui.project.voice.route',{route:view.route.label})}</span>
    <small>{view.phase==='review' ? t(view.op==='stt'?'scope':'ttsScope') :
      t(view.phase==='processing'?'processing':view.op==='stt'?'capturing':'playing')}</small>
    {view.op==='tts' && <details><summary>{t('text')}</summary><pre>{view.text}</pre></details>}
    {view.phase==='review'?<>
      <button type="button" className="app-voice-deny" onClick={()=>view.end('NotAllowedError')}>{tr('ui.deny.0f7e826a')}</button>
      <button type="button" className="app-voice-start" onClick={e=>{if(e.nativeEvent.isTrusted)view.start();}}>{t(view.op==='stt'?'start':'play')}</button>
      {session && view.op==='tts' && <button type="button" className="app-voice-session" onClick={e=>{if(e.nativeEvent.isTrusted)view.start(true);}}>{t('session')}</button>}
    </>:<>
      {view.phase==='active' && view.op==='stt' && <button type="button" className="app-voice-finish" onClick={view.finish}>{t('finish')}</button>}
      <button type="button" className="app-voice-cancel" onClick={()=>view.end('AbortError')}>{tr('ui.cancel.2cd0f3be')}</button>
    </>}
    {revokeButton}
  </section>;
}
