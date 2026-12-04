// Generic, bounded extraction of pinned package archives.
import {unzipSync} from 'fflate';
import {maxPluginBytes as MAX} from './plugin-fetch.js';
const COUNT=4096;
function safePath(name) {
  if(typeof name!=='string' || !name || name.startsWith('/') || name.includes('\\') || name.includes('\0') || name.split('/').some(x=>x==='..' || x==='.' || !x)) throw Error('Invalid archive path');
  return name;
}
async function gunzip(bytes) {
  if(typeof DecompressionStream!=='function')throw Error('Gzip decompression is unavailable');
  const reader=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const chunks=[];let size=0;
  try {for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>MAX)throw Error('Archive exceeds 512 MiB');chunks.push(value);}}
  finally {await reader.cancel().catch(()=>{});}
  const result=new Uint8Array(size);let offset=0;for(const chunk of chunks){result.set(chunk,offset);offset+=chunk.length;}return result;
}
function tar(bytes) {
  const decoder=new TextDecoder(),out=[];let pos=0,size=0;
  const field=(offset,n)=>decoder.decode(bytes.subarray(offset,offset+n)).split('\0')[0];
  while(pos+512<=bytes.length) {
    if(bytes.subarray(pos,pos+512).every(x=>x===0)) return out;
    const head=bytes.subarray(pos,pos+512),name=field(pos,100),prefix=field(pos+345,155),type=head[156],raw=field(pos+124,12).trim();
    if(!/^[0-7]*$/.test(raw))throw Error('Unsupported tar size');
    const len=parseInt(raw||'0',8);if(!Number.isSafeInteger(len)||len>MAX||pos+512+len>bytes.length)throw Error('Invalid tar entry');
    const path=(prefix?prefix+'/':'')+name;
    const stored=field(pos+148,8).trim();let checksum=0;for(let i=0;i<512;i++)checksum+=i>=148&&i<156?32:head[i];
    if(!/^[0-7]+$/.test(stored)||parseInt(stored,8)!==checksum)throw Error('Invalid tar checksum');
    if(type===53){safePath(path.replace(/\/$/,''));}
    else if(type===0||type===48){safePath(path);size+=len;if(size>MAX||out.length>=COUNT)throw Error('Archive exceeds limits');out.push([path,bytes.slice(pos+512,pos+512+len)]);}
    else throw Error('Unsupported tar entry type');
    pos+=512+Math.ceil(len/512)*512;
  }
  throw Error('Invalid tar archive');
}
export async function extractArchive(bytes,format) {
  if(format==='tar.gz')return tar(await gunzip(bytes));
  if(format==='gzip')return [[null,await gunzip(bytes)]];
  if(format!=='zip')throw Error('Unsupported archive format');
  let declared=0,count=0;const seen=new Set();
  const files=unzipSync(bytes,{filter:info=>{
    if(info.name.endsWith('/')){safePath(info.name.slice(0,-1));return false;}
    safePath(info.name);if(seen.has(info.name))throw Error('Duplicate archive path');seen.add(info.name);declared+=info.originalSize;
    if(!Number.isSafeInteger(declared)||declared>MAX||++count>COUNT)throw Error('Archive exceeds limits');
    return true;
  }});
  const entries=Object.entries(files);let actual=0;
  for(const [,content] of entries){actual+=content.length;if(actual>MAX)throw Error('Archive exceeds limits');}
  return entries;
}
