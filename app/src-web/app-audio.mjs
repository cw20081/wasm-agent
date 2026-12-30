// Host-mediated microphone access. The app iframe stays opaque and receives
// only a bounded audio Blob; it never receives a MediaStream or host credentials.
export const MAX_SECONDS = 30;
export const MAX_BYTES = 4 * 1024 * 1024;
const requestType = 'app-audio-record-v1';

function guestAudio(token, request) {
  const record = (seconds = 5) => new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(()=>{port1.close();reject(Error('Recording timed out'));}, 75000);
    port1.onmessage = ({ data }) => {
      clearTimeout(timer);
      port1.close();
      if (data?.error) reject(Error(data.error));
      else if (data?.blob instanceof Blob) resolve(data.blob);
      else reject(Error('Invalid recording'));
    };
    parent.postMessage({ type:request, token, seconds }, '*', [port2]);
  });
  Object.defineProperty(window, 'wasmAgentAudio', {value:Object.freeze({record})});
}

export function audioScript(token) {
  return '<script>(' + guestAudio.toString() + ')(' +
    JSON.stringify(token) + ',' + JSON.stringify(requestType) + ')</script>';
}

export function audioRequest(event, frame, token) {
  return !!frame && event.source===frame.contentWindow && event.origin==='null' &&
    event.data?.type===requestType && event.data.token===token &&
    event.ports?.length===1;
}

export function validDuration(seconds) {
  return Number.isInteger(seconds) && seconds>=1 && seconds<=MAX_SECONDS;
}

// Abort also releases a stream obtained after cancellation (getUserMedia
// permission prompts are not abortable). Limit both duration and byte size.
export async function recordAudio(seconds, {signal, status=()=>{}}) {
  if (!validDuration(seconds) || !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder==='undefined') throw Error('Microphone unavailable');
  const stopTracks = stream => stream?.getTracks().forEach(track=>track.stop());
  if(signal.aborted) throw Error('Recording cancelled');
  const stream = await navigator.mediaDevices.getUserMedia({audio:true,video:false});
  if(signal.aborted){stopTracks(stream);throw Error('Recording cancelled');}
  try {
    const recorder = new MediaRecorder(stream);
    return await new Promise((resolve,reject)=>{
      const parts=[];let size=0,timer,deadline,settled=false;
      function finish(error) {
        if(settled)return;settled=true;
        clearTimeout(timer);clearTimeout(deadline);
        signal.removeEventListener('abort',cancel);
        try { if(recorder.state!=='inactive')recorder.stop(); } catch {}
        stopTracks(stream);
        if(error)reject(Error(error));
        else resolve(new Blob(parts,{type:recorder.mimeType || parts[0]?.type || ''}));
      }
      const cancel=()=>finish('Recording cancelled');
      signal.addEventListener('abort',cancel,{once:true});
      if(signal.aborted){cancel();return;}
      recorder.ondataavailable=({data})=>{
        size+=data.size;
        if(size>MAX_BYTES)finish('Recording too large');
        else if(data.size)parts.push(data);
      };
      recorder.onerror=()=>finish('Recording failed');
      recorder.onstop=()=>finish(size ? null : 'Empty recording');
      try {
        recorder.start(250);
        status();
        timer=setTimeout(()=>{
          try {if(recorder.state!=='inactive')recorder.stop();}
          catch {finish('Recording failed');}
        }, seconds*1000);
        deadline=setTimeout(()=>finish('Recording timed out'), seconds*1000+2000);
      } catch {finish('Recording failed');}
    });
  } finally {stopTracks(stream);}
}
