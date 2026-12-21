// Small WebDriver adapter for installing test extensions in real Firefox.
const {spawn}=require('node:child_process');

exports.launchFirefox=async (driver,binary,xpi)=>{
 const process=spawn(driver,['--port','0'],{stdio:['ignore','pipe','pipe']});
 let base;
 const deadline=setTimeout(()=>process.kill(),12000);
 try {
  base=await new Promise((resolve,reject)=>{
   let output='';
   process.stdout.on('data',chunk=>{
    output+=chunk.toString();
    const match=/Listening on (127\.0\.0\.1:\d+)/.exec(output);
    if(match)resolve('http://'+match[1]);
   });
   process.once('error',reject);
   process.once('exit',()=>reject(Error('geckodriver exited')));
  });
 } finally {clearTimeout(deadline);}
 if(!base)throw Error('geckodriver did not start');
 async function command(path,body,method=body===undefined?'GET':'POST'){
  const response=await fetch(base+path,{method,headers:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  const {value}=await response.json();
  if(!response.ok)throw Error(value.message);
  return value;
 }
 try{
  const {sessionId}=await command('/session',{capabilities:{alwaysMatch:{
   browserName:'firefox','moz:firefoxOptions':{binary,args:['-headless','-remote-allow-system-access'],prefs:{'permissions.default.desktop-notification':1}},
  }}});
  const call=(path,body,method)=>command('/session/'+sessionId+path,body,method);
  await call('/moz/addon/install',{path:xpi,temporary:true});
  await call('/timeouts',{script:35000});
  const evaluate=async(fn,arg)=>{
   const result=await call('/execute/async',{script:
    `const done=arguments[arguments.length-1]; Promise.resolve().then(()=> (${fn})(arguments[0])).then(value=>done({value}),error=>done({error:error.message}));`,args:[arg??null]});
   if(result.error)throw Error(result.error);
   return result.value;
  };
  const begin=async url=>{
   const {handle}=await call('/window/new',{type:'tab'});
   await call('/window',{handle});
   await call('/url',{url});
  };
  const closeTab=async()=>{
   const handles=await call('/window',undefined,'DELETE');
   if(handles.length)await call('/window',{handle:handles[0]});
  };
  // Seed the extension's appOrigins allowlist the way a user would in the
  // options page, so a test app on a non-default loopback port can reach
  // the bridge (unauthorized origins get silence by design).
  const authorizeOrigins=async(addonId,origins)=>{
   await call('/moz/context',{context:'chrome'});
   let hostname;
   try {
    hostname=await evaluate(id=>WebExtensionPolicy.getByID(id)?.mozExtensionHostname,addonId);
   } finally { await call('/moz/context',{context:'content'}); }
   if(!hostname)throw Error('extension hostname not found for '+addonId);
   await begin('moz-extension://'+hostname+'/options.html');
   await evaluate(async list=>{
    const api=globalThis.browser??globalThis.chrome;
    await api.storage.local.set({appOrigins:list});
   },origins);
   await closeTab();
  };
  return {evaluate,begin,closeTab,authorizeOrigins,
   close:async()=>{await call('',undefined,'DELETE').catch(()=>{});process.kill();}};
 }catch(error){process.kill();throw error;}
};
