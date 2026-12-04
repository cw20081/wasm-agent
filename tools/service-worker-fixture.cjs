const fs=require('node:fs');
const path=require('node:path');
const esbuild=require('../app/node_modules/esbuild');

exports.serviceWorkerFixture=async ({version,assets,fixture='',stub=false})=>{
 const source=fixture+fs.readFileSync('tools/service-worker.js','utf8')
  .replace('__VERSION__',version).replace('__ASSETS__',JSON.stringify(assets));
 const {outputFiles}=await esbuild.build({
  stdin:{contents:source,resolveDir:path.resolve('app'),sourcefile:'service-worker.js'},
  bundle:true,format:'iife',write:false,define:{'import.meta.url':'self.location.href'},
  plugins:[{name:'worker-fixture-paths',setup(build){
   build.onResolve({filter:/oauth-identity\.js$/},()=>({path:path.resolve('app/js/oauth-identity.js')}));
   if(stub){
    build.onResolve({filter:/pwa\/background\.js$/},()=>({path:'worker-stub',namespace:'fixture'}));
    build.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export function installBackground() {}'}));
   }
  }}],
 });
 return outputFiles[0].text;
};
