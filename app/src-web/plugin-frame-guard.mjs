// The parent of the opaque guest owns the navigation policy. Never run package
// code in this wrapper: only the host-supplied bootstrap is embedded as srcdoc.
export const pluginFrameAllow=interactive=>"cross-origin-isolated; "+(interactive?"clipboard-read; clipboard-write; ":"clipboard-read 'none'; clipboard-write 'none'; ")+"camera 'none'; microphone 'none'; geolocation 'none'; payment 'none'";
const attribute=value=>String(value).replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
function guardRelay(){
  let frame,armed=false,closed=false;
  addEventListener('DOMContentLoaded',()=>{
    frame=document.querySelector('iframe[data-plugin-guest]');
    // Listen on the element itself: a window capture listener does not
    // reliably observe iframe loads. The host mounts only after this
    // wrapper has loaded, so the initial srcdoc load is not a teardown.
    frame?.addEventListener('load',()=>{
      if(!armed||closed)return;
      closed=true;
      parent.postMessage({type:'wasm-agent-plugin-guard-navigated'},location.origin);
      frame.remove();
    });
  },{once:true});
  addEventListener('message',event=>{
    if(closed||!frame)return;
    const type=event.data?.type;
    if(event.source===parent && event.origin===location.origin &&
        (type==='wasm-agent-workspace-mount'||type==='wasm-agent-component-connect-v1')){
      armed=true;
      frame.contentWindow.postMessage(event.data,'*',event.ports);
    }else if(event.source===frame.contentWindow && event.origin==='null' &&
        (type==='wasm-agent-component-ready-v1'||type==='wasm-agent-clipboard')){
      parent.postMessage(event.data,location.origin,event.ports);
    }
  });
}
export function pluginFrameGuard(shell,interactive=false,title=''){
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="frame-src \'none\'">'+
    '<style>html,body,iframe{width:100%;height:100%;margin:0;border:0}iframe{display:block}</style>'+
    '<script>('+guardRelay.toString()+')()</script>'+
    '<iframe data-plugin-guest sandbox="allow-scripts" referrerpolicy="no-referrer" allow="'+attribute(pluginFrameAllow(interactive))+'" title="'+attribute(title)+'" srcdoc="'+attribute(shell)+'"></iframe>';
}
