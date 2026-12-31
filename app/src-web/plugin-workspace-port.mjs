// Structured clone a native File snapshot, not a JS buffer, Base64 or FSA handle.
export function bindReadOnlyPort(port,read,signal){
  let pending=0;
  const close=()=>{port.close();signal.removeEventListener('abort',close);};
  if(signal.aborted){close();return close;}
  signal.addEventListener('abort',close,{once:true});
  port.onmessage=async ({data})=>{
    const {id,path}=data ?? {};if(!Number.isSafeInteger(id)||id<1)return;
    if(typeof path!=='string'||path.length>1024||pending>=8){port.postMessage({id,error:'Invalid or busy workspace file request'});return;}
    pending++;
    try{const file=await read(path);if(!signal.aborted)port.postMessage({id,file});}
    catch{if(!signal.aborted)port.postMessage({id,error:'Workspace file unavailable. Approve it in plugin Launch settings.'});}
    finally{pending--;}
  };return close;
}
export function readOnlyFileApi(port){
  const pending=new Map();let seq=0;
  port.onmessage=({data})=>{
    const item=pending.get(data?.id);if(!item)return;
    clearTimeout(item.timer);pending.delete(data.id);
    if(data.file instanceof Blob)item.resolve(data.file);else item.reject(Error(data.error||'Workspace file unavailable'));
  };
  return Object.freeze({open(path){
    if(typeof path!=='string'||path.length>1024||pending.size>=8)return Promise.reject(Error('Invalid or busy workspace file request'));
    const id=++seq;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{pending.delete(id);reject(Error('Workspace file request timed out'));},30000);
      pending.set(id,{resolve,reject,timer});
      try{port.postMessage({id,path});}catch(e){clearTimeout(timer);pending.delete(id);reject(e);}
    });
  }});
}
