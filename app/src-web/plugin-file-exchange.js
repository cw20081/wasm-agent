const chunkSize=12*1024;
const maxSize=16*1024*1024;

export function checkExchangeName(name) {
  if(typeof name!=='string'||!name.trim()||name.length>255||name==='.'||name==='..'||/[\\/\x00-\x1f]/.test(name))
    throw Error('ui.tools.invalid');
}

export async function sendPluginFile(call,name,file) {
  checkExchangeName(name);
  if(file.size>maxSize)throw Error('ui.tools.file_limit');
  for(let offset=0;offset<file.size||offset===0;offset+=chunkSize) {
    const bytes=new Uint8Array(await file.slice(offset,offset+chunkSize).arrayBuffer());
    const data=btoa(String.fromCharCode(...bytes));
    await call('js_file_put',{name,offset,data,eof:offset+bytes.length===file.size});
  }
  return {name,bytes:file.size};
}

export async function receivePluginFile(call,name) {
  checkExchangeName(name);
  const parts=[];
  let offset=0;
  for(;;) {
    const result=await call('js_file_get',{name,offset});
    if(typeof result?.eof!=='boolean'||typeof result?.data!=='string'||result.data.length>chunkSize*4/3)
      throw Error('ui.tools.invalid_result');
    const bytes=Uint8Array.from(atob(result.data),char=>char.charCodeAt(0));
    if((!bytes.length&&!result.eof)||offset+bytes.length>maxSize)throw Error('ui.tools.file_limit');
    parts.push(bytes);
    offset+=bytes.length;
    if(result.eof)return new Blob(parts);
  }
}
