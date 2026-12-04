// Shared origin storage; service workers may read grants but never prompt.
export const openNetworkPolicy=()=>new Promise((resolve,reject)=>{
  const request=indexedDB.open('wasm-agent-network-policy-v1',1);
  request.onupgradeneeded=()=>request.result.createObjectStore('grants');
  request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
});
export async function readAgentNetworkGrants(){const db=await openNetworkPolicy();try{return await new Promise((resolve,reject)=>{const tx=db.transaction('grants');const req=tx.objectStore('grants').get('agent');req.onsuccess=()=>resolve(Array.isArray(req.result)?req.result:[]);req.onerror=()=>reject(req.error);});}finally{db.close();}}
export async function writeAgentNetworkGrants(rows){const db=await openNetworkPolicy();try{await new Promise((resolve,reject)=>{const tx=db.transaction('grants','readwrite');tx.objectStore('grants').put(rows,'agent');tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});}finally{db.close();}}
