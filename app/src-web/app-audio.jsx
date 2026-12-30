import React, {useLayoutEffect,useRef,useState} from 'react';
import {audioRequest,recordAudio,validDuration} from './app-audio.mjs';

// Only the visible and granted app document may request audio. The grant is
// stored by the host, separately from app-supplied state/checkpoints.
export function useAppAudio(frame,token,available) {
  const current=useRef(null);
  const [recording,setRecording]=useState(false);
  const stop=()=>current.current?.abort();
  useLayoutEffect(()=>{
    const receive=async event=>{
      if(!audioRequest(event,frame.current,token))return;
      const port=event.ports[0],seconds=event.data.seconds;
      if(!available || !validDuration(seconds) || current.current ||
         document.visibilityState!=='visible' || frame.current.hidden ||
         !frame.current.isConnected){
        port.postMessage({error:'Microphone permission unavailable'});
        port.close();return;
      }
      const controller=new AbortController();
      current.current=controller;
      setRecording(true);
      let timer;
      try {
        // Include the browser permission prompt in a bounded request deadline.
        timer=setTimeout(()=>controller.abort(),60000);
        const blob=await Promise.race([
          recordAudio(seconds,{signal:controller.signal}),
          new Promise((_,reject)=>controller.signal.addEventListener('abort',()=>reject(Error('Cancelled')),{once:true})),
        ]);
        if(!controller.signal.aborted && current.current===controller)
          port.postMessage({blob});
        else port.postMessage({error:'Recording cancelled'});
      } catch {
        port.postMessage({error:'Recording unavailable or cancelled'});
      } finally {
        clearTimeout(timer);port.close();
        if(current.current===controller){current.current=null;setRecording(false);}
      }
    };
    const hide=()=>{if(document.visibilityState!=='visible')stop();};
    window.addEventListener('message',receive);
    document.addEventListener('visibilitychange',hide);
    return ()=>{
      window.removeEventListener('message',receive);
      document.removeEventListener('visibilitychange',hide);
      stop();
    };
  },[frame,token,available]);
  return {recording,stop};
}

export function AppSecurity({tr,granted,disabled,recording,stop,change}) {
  return <div className="app-security"><details>
    <summary>{tr('ui.project.sandboxOn')}</summary>
    <p>{tr('ui.project.sandboxWhy')}</p>
    <label><input type="checkbox" className="app-microphone" checked={granted} disabled={disabled}
      onChange={e=>change(e.currentTarget.checked)} /> {tr('ui.project.microphone')}</label>
    <p>{tr('ui.project.microphoneHint')}</p>
  </details>
    {recording&&<div role="status" className="app-recording">
      {tr('ui.project.recording')} <button type="button" onClick={stop}>{tr('ui.project.recordingStop')}</button>
    </div>}
  </div>;
}
