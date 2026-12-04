import {useEffect,useState} from 'react';

export function useCompanions() {
  const [available,setAvailable] = useState(globalThis.wasmAgentCompanions || {});
  useEffect(()=>{
    const change = event=>setAvailable(event.detail);
    addEventListener('wasm-agent-companions',change);
    globalThis.wasmAgentProbeCompanions?.();
    return ()=>removeEventListener('wasm-agent-companions',change);
  },[]);
  return available;
}
