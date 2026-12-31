import {fetchPlugin,maxPluginBytes as maxBytes} from './plugin-fetch.js';
const typeSchema = {s8:{type:'integer'},u8:{type:'integer'},s16:{type:'integer'},u16:{type:'integer'},s32:{type:'integer'},u32:{type:'integer'},s64:{type:'string',maxLength:20},u64:{type:'string',maxLength:20},char:{type:'string',maxLength:2},bool:{type:'boolean'},string:{type:'string',maxLength:32768},'list<u8>':{type:'array',items:{type:'integer'},maxItems:4096},f32:{type:'number'},f64:{type:'number'}};

function witSchema(descriptor, invalid, depth = 0) {
  if (depth > 8) throw invalid();
  if (typeof descriptor === 'string' && Object.hasOwn(typeSchema,descriptor)) return typeSchema[descriptor];
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor) ||
      Object.keys(descriptor).length !== 1) throw invalid();
  const child = type => witSchema(type,invalid,depth+1);
  const caseName = name => typeof name === 'string' && /^[A-Za-z][A-Za-z0-9-]{0,127}$/.test(name) &&
    name !== 'constructor' && name !== 'prototype';
  const names = values => Array.isArray(values) && values.length > 0 && values.length <= 32 &&
    values.every(caseName) && new Set(values).size === values.length;
  const cases = entries => ({oneOf:entries.map(([name,type])=>({
    type:'object',properties:{[name]:type === null ? {type:'null'} : child(type)},
    required:[name],additionalProperties:false,
  }))});
  if (names(descriptor.enum)) return {type:'string',enum:descriptor.enum,maxLength:128};
  if (names(descriptor.flags)) return {type:'array',items:{type:'string',enum:descriptor.flags,maxLength:128},
    uniqueItems:true,maxItems:descriptor.flags.length};
  if (Object.hasOwn(descriptor,'option') && descriptor.option !== null)
    return cases([['none',null],['some',descriptor.option]]);
  const result = descriptor.result;
  if (result && Object.hasOwn(result,'ok') && Object.hasOwn(result,'err') && Object.keys(result).length === 2)
    return cases([['ok',result.ok],['err',result.err]]);
  const variant = descriptor.variant;
  if (Array.isArray(variant) && variant.every(entry=>Array.isArray(entry) && entry.length === 2) &&
      names(variant.map(([name])=>name))) return cases(variant);
  if (Object.hasOwn(descriptor,'list')) {
    if (descriptor.list === 'u8') throw invalid(); // Canonical spelling is list<u8>.
    return {type:'array',items:child(descriptor.list),maxItems:4096};
  }
  if (Array.isArray(descriptor.tuple) && descriptor.tuple.length <= 32) {
    return {type:'array',prefixItems:descriptor.tuple.map(child),items:false,
      minItems:descriptor.tuple.length,maxItems:descriptor.tuple.length};
  }
  const fields = descriptor.record;
  if (fields && typeof fields === 'object' && !Array.isArray(fields)) {
    const names = Object.keys(fields);
    if (names.length > 32 || names.some(name => !/^[A-Za-z][A-Za-z0-9-]{0,127}$/.test(name) ||
        name === 'constructor' || name === 'prototype')) throw invalid();
    return {type:'object',properties:Object.fromEntries(names.map(name=>[name,child(fields[name])])),
      required:names,additionalProperties:false};
  }
  throw invalid();
}

export function binaryManifest(value, resolveEntry, identifier, invalid) {
  const {runtime,interface:mapping,integrity,permissions,limits} = value;
  const wasi = runtime.type === 'wasi';
  const component = runtime.type === 'component';
  const extism = runtime.type === 'extism';
  const pointer = runtime.type === 'core' && mapping?.profile === 'pointer-length';
  if ((component ? mapping?.type !== 'wit' || mapping.discovery !== 'binary'
                  : !pointer && mapping?.profile !== (wasi?'wasi-command':extism?'extism':'wasm-core')) ||
      !/^[a-f0-9]{64}$/.test(integrity?.sha256 ?? '') ||
      (permissions !== undefined && (!permissions || Object.keys(permissions).some(key=>!['filesystem','network','gpu'].includes(key)) ||
        ['filesystem','network'].some(key=>permissions[key] !== undefined &&
          (!Array.isArray(permissions[key]) || permissions[key].length)) ||
        (permissions.gpu !== undefined && permissions.gpu !== false))) ||
      (limits !== undefined && (!limits || Object.keys(limits).some(key=>!['timeoutMs','concurrency','memoryMiB'].includes(key)))) ||
      (limits?.concurrency !== undefined && limits.concurrency !== 1) ||
      (limits?.memoryMiB !== undefined && (!Number.isSafeInteger(limits.memoryMiB) || limits.memoryMiB < 0 || limits.memoryMiB > 256)))
    throw invalid();
  const timeoutMs = limits?.timeoutMs ?? 30000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw invalid();
  const base = {
    runtime:{type:runtime.type,entry:resolveEntry(runtime.entry)}, integrity:{sha256:integrity.sha256},
    permissions:{filesystem:[],network:[],gpu:false},
    limits:{timeoutMs,concurrency:1,memoryMiB:limits?.memoryMiB ?? (wasi||component||pointer||extism?64:0)},
  };
  const description = mapping.description;
  if (typeof description !== 'string' || !description.trim() || description.length > 300) throw invalid();
  if (extism) {
    const {export:exportName,name=exportName}=mapping;
    if (!identifier(exportName) || !identifier(name) || base.limits.memoryMiB < 1) throw invalid();
    return {...base,interface:{profile:'extism',export:exportName,name,description},tools:[{name,description,
      inputSchema:{type:'object',required:['input'],additionalProperties:false,properties:{input:{type:'string',maxLength:32768}}},
      outputSchema:{type:'string',maxLength:32768}}]};
  }
  if (pointer) {
    const {export:exportName,alloc,free,memory='memory',name=exportName} = mapping;
    if (![exportName,alloc,free,memory,name].every(value=>identifier(value)) || base.limits.memoryMiB < 1)
      throw invalid();
    return {...base,interface:{profile:'pointer-length',export:exportName,alloc,free,memory,name,description},
      tools:[{name,description,inputSchema:{type:'object',required:['input'],additionalProperties:false,
        properties:{input:{type:'string',maxLength:1048576}}},outputSchema:{type:'string',maxLength:1048576}}]};
  }
  if (wasi) {
    const name = mapping.name ?? 'run';
    if (!identifier(name) || base.limits.memoryMiB < 1) throw invalid();
    return {...base,interface:{profile:'wasi-command',name,description},tools:[{name,description,
      inputSchema:{type:'object',required:[],additionalProperties:false,properties:{
        argv:{type:'array',maxItems:24,items:{type:'string',maxLength:256}},
        stdin:{type:'string',maxLength:8192},
        files:{type:'array',maxItems:16,items:{type:'object',required:['name','content'],additionalProperties:false,
          properties:{name:{type:'string',maxLength:128},content:{type:'string',maxLength:65536}}}},
      }},
      outputSchema:{type:'object',required:['exitCode','stdout','stderr','files'],additionalProperties:false,properties:{
        exitCode:{type:'integer'},stdout:{type:'string',maxLength:8192},stderr:{type:'string',maxLength:8192},
        files:{type:'array',maxItems:16,items:{type:'object',required:['name','content'],additionalProperties:false,
          properties:{name:{type:'string',maxLength:128},content:{type:'string',maxLength:87384}}}},
      }},
    }]};
  }
  if (typeof mapping.export !== 'string' || !mapping.export || mapping.export.length > 128 ||
      (!component && !['s32','f32','f64'].includes(mapping.result)) || !Array.isArray(mapping.params) || mapping.params.length > 16)
    throw invalid();
  if (component && mapping.interfaceId !== undefined &&
      (typeof mapping.interfaceId !== 'string' || mapping.interfaceId.length > 160 || !mapping.interfaceId))
    throw invalid();
  const names = new Set();
  const params = mapping.params.map(param=>{
    if (!identifier(param?.name) || ['constructor','prototype'].includes(param.name) ||
        names.has(param.name) || (!component && !['s32','f32','f64'].includes(param.type))) throw invalid();
    names.add(param.name);
    return {name:param.name,type:param.type};
  });
  const name = mapping.name ?? mapping.export;
  if (!identifier(name)) throw invalid();
  return {
    ...base,
    interface:{...(component?{type:'wit',discovery:'binary',interfaceId:mapping.interfaceId}:{profile:'wasm-core'}),
      export:mapping.export,name,description,params,result:mapping.result},
    tools:[{name,description,inputSchema:{type:'object',
      properties:Object.fromEntries(params.map(param=>[param.name,witSchema(param.type,invalid)])),
      required:[...names],additionalProperties:false},
      outputSchema:component && mapping.result==='void'?{type:'null'}:witSchema(mapping.result,invalid)}],
  };
}

async function directory() {
  const root = await navigator.storage.getDirectory();
  const app = await root.getDirectoryHandle('wasm-agent',{create:true});
  return app.getDirectoryHandle('plugin-artifacts',{create:true});
}

export async function removeBinary(revision) {
  await (await directory()).removeEntry(revision);
}

export async function saveBinary(revision,bytes) {
  const file = await (await directory()).getFileHandle(revision,{create:true});
  const writer = await file.createWritable();
  try {
    await writer.write(bytes);
    await writer.close();
  } catch(error) {
    await writer.abort().catch(()=>{});
    throw error;
  }
}

export async function verifyBinary(pkg,bytes) {
  if (bytes.byteLength > maxBytes ||
      Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('') !== pkg.integrity.sha256)
    throw Error('ui.tools.integrity');
  return bytes;
}

export async function downloadBinary(pkg,file,signal) {
  if (file) {
    if (file.size > maxBytes) throw Error('ui.tools.invalid');
    return verifyBinary(pkg,await file.arrayBuffer());
  }
  const response = await fetchPlugin(pkg.runtime.entry,{signal});
  if (new URL(pkg.runtime.entry).protocol === 'https:' && new URL(response.url).protocol !== 'https:') throw Error('ui.tools.install_failed');
  const reader = response.ok && response.body?.getReader();
  if (!reader) throw Error('ui.tools.install_failed');
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) throw Error('ui.tools.invalid');
      chunks.push(value);
    }
    return verifyBinary(pkg,await new Blob(chunks).arrayBuffer());
  } finally { await reader.cancel().catch(()=>{}); }
}

const extismVariables=new Map();
export function forgetBinaryState(revision) { if (revision) extismVariables.delete(revision); }
export function runBinary(pkg,bytes,args,signal,stateKey=pkg.revision) {
  for (const {name,type} of pkg.interface.params ?? []) {
    const ranges={s8:[-128,127],u8:[0,255],s16:[-32768,32767],u16:[0,65535]};
    if (args && ranges[type] && (args[name]<ranges[type][0] || args[name]>ranges[type][1])) throw Error('ui.tools.invalid');
    if (args && type==='s32' && (args[name] < -2147483648 || args[name] > 2147483647))
      throw Error('ui.tools.invalid');
    if (args && type==='u32' && (args[name] < 0 || args[name] > 4294967295)) throw Error('ui.tools.invalid');
  }
  if (args?.argv?.some(argument=>argument.includes('\0'))) throw Error('ui.tools.invalid');
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const worker = new Worker(new URL('plugin-binary-worker.js',document.baseURI),{type:'module'});
    const id = crypto.randomUUID();
    let settled=false;
    const finish = (error,result)=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      signal.removeEventListener('abort',cancel);
      worker.terminate();
      if (error) reject(Error(error));
      else resolve(result);
    };
    const cancel = ()=>finish('ui.tools.cancelled');
    const timer = setTimeout(()=>finish('ui.tools.timeout'),pkg.limits.timeoutMs);
    signal.addEventListener('abort',cancel,{once:true});
    worker.onerror = ()=>finish('ui.tools.call_failed');
    worker.onmessageerror = worker.onerror;
    worker.onmessage = ({data})=>{
      if (!settled && data?.id===id) {
        if (!data.error && pkg.interface.profile==='extism' && pkg.revision && args!==null)
          extismVariables.set(stateKey,data.variables);
        finish(data.error?`ui.tools.call_failed: ${data.error}`:null,data.result);
      }
    };
    try { worker.postMessage({id,bytes,mapping:pkg.interface,args,memoryMiB:pkg.limits.memoryMiB,variables:extismVariables.get(stateKey)},[bytes]); }
    catch { finish('ui.tools.call_failed'); }
  });
}

// Raw verified bytes for custodian provision (background tickets).
export async function binaryBytes(pkg) {
  const file = await (await (await directory()).getFileHandle(pkg.artifact)).getFile();
  if (file.size > maxBytes) throw Error('ui.tools.integrity');
  return new Uint8Array(await verifyBinary(pkg,await file.arrayBuffer()));
}

export async function invokeBinary(pkg,args,signal,stateKey=pkg.revision) {
  const file = await (await (await directory()).getFileHandle(pkg.artifact)).getFile();
  if (file.size > maxBytes) throw Error('ui.tools.integrity');
  return runBinary(pkg,await verifyBinary(pkg,await file.arrayBuffer()),args,signal,stateKey);
}
