import {WASI, File, OpenFile, PreopenDirectory, ConsoleStdout} from '@bjorn3/browser_wasi_shim';
import {runExtism} from './plugin-extism.js';

const types = {s32:0x7f, f32:0x7d, f64:0x7c};

function checkSections(bytes, memoryAllowed, memoryMiB) {
  const data = new Uint8Array(bytes);
  let offset = 8;
  let normalized=data;
  const leb=value=>{const out=[];do {let byte=value%128;value=Math.floor(value/128);if(value)byte|=128;out.push(byte);} while(value);return out;};
  function size() {
    let result = 0;
    for (let shift = 0; shift <= 28 && offset < data.length; shift += 7) {
      const byte = data[offset++];
      result += (byte & 127) * 2 ** shift;
      if (!(byte & 128)) return result;
    }
    throw Error('Invalid section size');
  }
  while (offset < data.length) {
    const sectionStart=offset;
    const section = data[offset++];
    const length = size();
    const end = offset + length;
    if (end > data.length) throw Error('Invalid section');
    if (section === 8 || (!memoryAllowed && (section === 4 || section === 5))) throw Error('Unsupported section');
    if (section === 4) {
      if (size()!==1) throw Error('Only one table is supported');
      const type=data[offset++], flags=size(),minimum=size();
      if (![0x70,0x6f].includes(type) || flags!==1) throw Error('Table must have an explicit maximum');
      const maximum=size();
      if (minimum>maximum || maximum>100000 || offset!==end) throw Error('Table limit exceeded');
    }
    if (section === 5) {
      // A WASI command may use one bounded, non-shared wasm32 memory.
      if (size()!==1) throw Error('One memory required');
      const flags=size(),minimum=size();
      if (flags!==0 && flags!==1) throw Error('Unsupported memory');
      const maximum=flags===1?size():minimum;
      if (maximum>memoryMiB*16 || offset!==end) throw Error('Memory limit exceeded');
      if (flags===0) {
        // Keep the stored, hash-checked binary unchanged. The execution copy is
        // given a memory maximum so the engine enforces the configured limit.
        const payload=Uint8Array.of(1,1,...leb(minimum),...leb(memoryMiB*16));
        const header=Uint8Array.of(5,...leb(payload.length));
        normalized=new Uint8Array(sectionStart+header.length+payload.length+data.length-end);
        normalized.set(data.subarray(0,sectionStart));normalized.set(header,sectionStart);
        normalized.set(payload,sectionStart+header.length);
        normalized.set(data.subarray(end),sectionStart+header.length+payload.length);
      }
    }
    offset = end;
  }
  return normalized;
}

function checkSignature(fn, params, results) {
  // The engine compares the exact signature when linking a Wasm function import.
  const signature = [0x60,params.length,...params,results.length,...results];
  const typeSection = [1, ...signature];
  const importSection = [1, 1, 109, 1, 102, 0, 0]; // import m.f, function type 0
  const adapter = Uint8Array.of(0,97,115,109,1,0,0,0,1,typeSection.length,...typeSection,
    2,importSection.length,...importSection);
  new WebAssembly.Instance(new WebAssembly.Module(adapter), {m:{f:fn}});
}

const wasiImports = new Set(['args_get','args_sizes_get','environ_get','environ_sizes_get',
  'clock_res_get','clock_time_get','random_get','sched_yield','proc_exit','fd_close',
  'fd_advise','fd_allocate','fd_datasync','fd_fdstat_get','fd_fdstat_set_flags','fd_filestat_get','fd_filestat_set_size','fd_filestat_set_times',
  'fd_pread','fd_pwrite','fd_read','fd_readdir','fd_write','fd_seek','fd_tell','fd_sync','fd_prestat_get',
  'fd_prestat_dir_name','path_open','path_filestat_get','path_filestat_set_times','path_create_directory','path_link',
  'path_readlink','path_remove_directory','path_rename','path_symlink','path_unlink_file','poll_oneoff',
  'sock_accept','sock_recv','sock_send','sock_shutdown']);

// Read-only, per-call files supplied explicitly by the caller. Do not attach OPFS.
class InputDirectory extends PreopenDirectory {
  path_open(dirflags,path,oflags,rights,inheriting,flags) {
    if (oflags || flags) return {ret:63,fd_obj:null};
    const result=super.path_open(dirflags,path,oflags,rights,inheriting,flags);
    if (result.fd_obj instanceof OpenFile) {
      result.fd_obj.fd_allocate=()=>63;
      result.fd_obj.fd_filestat_set_size=()=>63;
      result.fd_obj.fd_pwrite=()=>({ret:63,nwritten:0});
    }
    return result;
  }
}

// Each call owns a bounded scratch directory. Its contents are returned to the
// caller, never mounted onto the application's workspace or persistent storage.
class OutputDirectory extends PreopenDirectory {
  constructor() { super('/output',new Map()); }
  path_open(dirflags,path,oflags,rights,inheriting,flags) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(path) || flags || (oflags & ~9)) return {ret:63,fd_obj:null};
    let file=this.dir.contents.get(path);
    if (!file) {
      if (!(oflags & 1)) return {ret:44,fd_obj:null};
      if (this.dir.contents.size >= 16) return {ret:51,fd_obj:null};
      file=new File(new Uint8Array());
      this.dir.contents.set(path,file);
    }
    if (oflags & 8) file.data=new Uint8Array();
    const fd=new OpenFile(file);
    const allowed=size=>size<=65536 && [...this.dir.contents.values()].reduce((n,item)=>n+item.data.length,0)-file.data.length+size<=262144;
    const write=fd.fd_write.bind(fd), pwrite=fd.fd_pwrite.bind(fd), resize=fd.fd_filestat_set_size.bind(fd);
    fd.fd_write=data=>allowed(Math.max(file.data.length,Number(fd.file_pos)+data.length))?write(data):{ret:51,nwritten:0};
    fd.fd_pwrite=(data,offset)=>offset<=65536n && allowed(Math.max(file.data.length,Number(offset)+data.length))?pwrite(data,offset):{ret:51,nwritten:0};
    fd.fd_filestat_set_size=size=>size<=65536n && allowed(Number(size))?resize(size):51;
    fd.fd_allocate=(offset,length)=>offset<=65536n && length<=65536n && allowed(Number(offset+length))
      ? OpenFile.prototype.fd_allocate.call(fd,offset,length) : 51;
    return {ret:0,fd_obj:fd};
  }
}

async function runWasi(module,args) {
  const output = () => {
    const buffer = new Uint8Array(8192);
    let length = 0;
    const fd = new ConsoleStdout(chunk=>{
      if (chunk.length > buffer.length-length) throw Error('Output limit exceeded');
      buffer.set(chunk,length);
      length += chunk.length;
    });
    return {fd,text:()=>new TextDecoder().decode(buffer.subarray(0,length))};
  };
  const stdout=output(), stderr=output();
  const stdin=new OpenFile(new File(new TextEncoder().encode(args?.stdin ?? ''),{readonly:true}));
  const files=new Map();
  let total=0;
  for (const file of args?.files ?? []) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(file.name) || files.has(file.name)) throw Error('Invalid file name');
    const bytes=new TextEncoder().encode(file.content);
    total+=bytes.length;
    if (bytes.length>65536 || total>262144) throw Error('File limit exceeded');
    files.set(file.name,new File(bytes,{readonly:true}));
  }
  const outputFiles=new OutputDirectory();
  const wasi=new WASI(['plugin',...(args?.argv ?? [])],[],[stdin,stdout.fd,stderr.fd,new InputDirectory('/input',files),outputFiles]);
  const imports=Object.create(null);
  for (const field of WebAssembly.Module.imports(module)) {
    if (field.kind!=='function' || field.module!=='wasi_snapshot_preview1' ||
        !wasiImports.has(field.name) || typeof wasi.wasiImport[field.name]!=='function')
      throw Error(`Unsupported WASI import: ${field.module}.${field.name}`);
    imports[field.name]=field.name.startsWith('sock_') ? ()=>52 : wasi.wasiImport[field.name];
  }
  const instance=await WebAssembly.instantiate(module,{wasi_snapshot_preview1:imports});
  if (!(instance.exports.memory instanceof WebAssembly.Memory)) throw Error('Missing memory export');
  checkSignature(instance.exports._start,[],[]);
  if (args===null) return null;
  const exitCode=wasi.start(instance);
  const exported=[...outputFiles.dir.contents].map(([name,file])=>({name,content:btoa(Array.from(file.data,byte=>String.fromCharCode(byte)).join(''))}));
  return {exitCode,stdout:stdout.text(),stderr:stderr.text(),files:exported};
}

self.onmessage = async ({data:{id,bytes,mapping,args,memoryMiB,variables}}) => {
  try {
    if (mapping.type==='wit' || mapping.type==='inspect-component') {
      const adapter=await import(new URL('./runtime/plugin-component/adapter.js',self.location.href).href);
      await adapter.default();
      const binary=new Uint8Array(bytes);
      const result=mapping.type==='inspect-component' ? adapter.inspect_component(binary)
        : adapter.invoke_component(binary,JSON.stringify(mapping),JSON.stringify(args),memoryMiB);
      self.postMessage({id,result:JSON.parse(result)});
      return;
    }
    const wasi=mapping.profile==='wasi-command';
    const pointer=mapping.profile==='pointer-length';
    const extism=mapping.profile==='extism';
    if (!WebAssembly.validate(bytes)) throw Error('Invalid module');
    const normalized=checkSections(bytes,wasi||pointer||extism,memoryMiB);
    const module = await WebAssembly.compile(normalized);
    if (extism) {
      const state=await runExtism(module,mapping,args,checkSignature,variables);
      self.postMessage({id,...state});
      return;
    }
    if (wasi) {
      self.postMessage({id,result:await runWasi(module,args)});
      return;
    }
    if (WebAssembly.Module.imports(module).length ||
        !WebAssembly.Module.exports(module).some(field=>field.name===mapping.export && field.kind==='function'))
      throw Error('Unsupported imports or missing export');
    const instance = await WebAssembly.instantiate(module, {});
    if (pointer) {
      const {alloc,free,memory:memoryName,export:exportName}=mapping;
      const memory=instance.exports[memoryName], allocate=instance.exports[alloc], release=instance.exports[free], invoke=instance.exports[exportName];
      if (!(memory instanceof WebAssembly.Memory)) throw Error('Missing memory');
      checkSignature(allocate,[0x7f],[0x7f]);
      checkSignature(release,[0x7f,0x7f],[]);
      checkSignature(invoke,[0x7f,0x7f],[0x7e]);
      if (args===null) { self.postMessage({id,result:null}); return; }
      const input=new TextEncoder().encode(args.input);
      if (input.length>1048576) throw Error('Input limit exceeded');
      const ptr=allocate(input.length) >>> 0;
      const within=(p,n)=>p<=memory.buffer.byteLength && n<=memory.buffer.byteLength-p;
      if (!within(ptr,input.length)) throw Error('Invalid allocation');
      new Uint8Array(memory.buffer,ptr,input.length).set(input);
      const packed=BigInt.asUintN(64,invoke(ptr,input.length));
      const outputPtr=Number(packed & 0xffffffffn), outputLength=Number(packed >> 32n);
      if (outputLength>1048576 || !within(outputPtr,outputLength)) throw Error('Invalid output');
      const result=new TextDecoder('utf-8',{fatal:true}).decode(new Uint8Array(memory.buffer,outputPtr,outputLength));
      // The ABI requires distinct, non-overlapping allocations for input and output.
      if (input.length && outputLength && ptr < outputPtr+outputLength && outputPtr < ptr+input.length)
        throw Error('Aliased output');
      release(outputPtr,outputLength);
      release(ptr,input.length);
      self.postMessage({id,result});
      return;
    }
    const fn = instance.exports[mapping.export];
    checkSignature(fn,mapping.params.map(param=>types[param.type]),[types[mapping.result]]);
    const result = args === null ? null : fn(...mapping.params.map(param=>args[param.name]));
    if (result !== null && !Number.isFinite(result)) throw Error('Invalid result');
    self.postMessage({id,result});
  } catch (error) {
    self.postMessage({id,error:String(error?.message || error).slice(0,500)});
  }
};
