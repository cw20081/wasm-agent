const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {zipSync,gzipSync}=require('../../app/node_modules/fflate');
const esbuild=require('../../app/node_modules/esbuild');
const output=esbuild.buildSync({entryPoints:['app/src-web/plugin-archive.js'],bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text;
const Module=require('node:module'),moduleInstance=new Module('archive-test');moduleInstance._compile(output,'archive-test.cjs');
const {extractArchive}=moduleInstance.exports;
test('extracts a ZIP and rejects traversal',async()=>{
 const data=new TextEncoder().encode('ok');
 const ok=await extractArchive(zipSync({'package/file.txt':data}),'zip');assert.equal(new TextDecoder().decode(ok[0][1]),'ok');
 await assert.rejects(()=>extractArchive(zipSync({'../escape':data}),'zip'),/Invalid archive path/);
});
test('extracts gzip and rejects unsupported formats',async()=>{
 const data=new TextEncoder().encode('hello');const out=await extractArchive(gzipSync(data),'gzip');assert.equal(new TextDecoder().decode(out[0][1]),'hello');
 await assert.rejects(()=>extractArchive(data,'unknown'),/Unsupported archive/);
});
test('extracts the bundled unkernel tar.gz',async()=>{
 const path=process.env.OFFICIAL_TARBALL || require.resolve('../../examples/unkernel-workspace/unkernel.tgz');
 const entries=await extractArchive(fs.readFileSync(path),'tar.gz');assert(entries.some(([name])=>name==='package/dist/web.mjs'));
});
