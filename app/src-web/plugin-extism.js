// Fixed, capability-free subset of the Extism host ABI. Each invocation gets
// its own Worker and block store; no filesystem, config, network or host calls.
export async function runExtism(module,mapping,args,checkSignature,initialVariables=[]) {
  const blocks=new Map(), variables=new Map(initialVariables);
  let next=1,allocated=0,input=0n,output=null,error=null;
  const cap=1024*1024;
  const addr=(id,offset=0)=>BigInt(id)<<48n | BigInt(offset);
  const alloc=size=>{
    if (typeof size!=='bigint' || size<0n || size>BigInt(cap) || allocated+Number(size)>cap || next>65535)
      throw Error('Extism allocation limit');
    const id=next++, bytes=new Uint8Array(Number(size));
    blocks.set(id,bytes);allocated+=bytes.length;
    return addr(id);
  };
  const slice=(address,length)=>{
    const raw=BigInt.asUintN(64,address), id=Number(raw>>48n), offset=Number(raw&0xffffffffffffn), block=blocks.get(id);
    if (!block || offset>block.length || length<0 || length>block.length-offset) throw Error('Extism invalid address');
    return block.subarray(offset,offset+length);
  };
  const remaining=address=>{
    const raw=BigInt.asUintN(64,address), block=blocks.get(Number(raw>>48n)), offset=Number(raw&0xffffffffffffn);
    if (!block || offset>block.length) return 0;
    return block.length-offset;
  };
  const load=(address,size)=>new DataView(slice(address,size).buffer,slice(address,size).byteOffset,size);
  const api={
    alloc, free:address=>{const id=Number(BigInt.asUintN(64,address)>>48n),block=blocks.get(id);if(block){allocated-=block.length;blocks.delete(id);}},
    length:address=>BigInt(remaining(address)),length_unsafe:address=>BigInt(remaining(address)),
    load_u8:address=>load(address,1).getUint8(0),load_u64:address=>load(address,8).getBigUint64(0,true),
    store_u8:(address,value)=>load(address,1).setUint8(0,value),store_u64:(address,value)=>load(address,8).setBigUint64(0,value,true),
    input_offset:()=>input,input_length:()=>BigInt(remaining(input)),
    input_load_u8:offset=>load(input+offset,1).getUint8(0),input_load_u64:offset=>load(input+offset,8).getBigUint64(0,true),
    output_set:(address,length)=>{if(length<0n || length>32768n)throw Error('Extism output limit');slice(address,Number(length));output={address,length:Number(length)};},
    error_set:address=>{error=address;},
    config_get:()=>0n,
    var_set:(key,value)=>{
      const k=new TextDecoder().decode(slice(key,remaining(key)));
      if(value===0n){variables.delete(k);return;}
      const data=slice(value,remaining(value)).slice();
      if(data.length>cap || [...variables.values()].reduce((n,v)=>n+v.length,0)-(variables.get(k)?.length ?? 0)+data.length>cap) throw Error('Extism variable limit');
      variables.set(k,data);
    },
    var_get:key=>{
      const data=variables.get(new TextDecoder().decode(slice(key,remaining(key))));
      if(!data)return 0n;
      const address=alloc(BigInt(data.length));slice(address,data.length).set(data);return address;
    },
  };
  for (const item of WebAssembly.Module.imports(module))
    if (item.kind!=='function' || item.module!=='extism:host/env' || !Object.hasOwn(api,item.name)) throw Error(`Unsupported Extism import: ${item.module}.${item.name}`);
  const instance=await WebAssembly.instantiate(module,{'extism:host/env':api});
  const fn=instance.exports[mapping.export];
  checkSignature(fn,[],[0x7f]);
  if (args===null) return {result:null,variables:[...variables]};
  const bytes=new TextEncoder().encode(args.input);
  if (bytes.length>32768) throw Error('Extism input limit');
  input=alloc(BigInt(bytes.length));slice(input,bytes.length).set(bytes);
  if (fn()!==0 || error) throw Error('Extism plugin error');
  return {result:new TextDecoder('utf-8',{fatal:true}).decode(output?slice(output.address,output.length):new Uint8Array()),variables:[...variables]};
}
