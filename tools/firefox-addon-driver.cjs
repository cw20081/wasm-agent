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
   browserName:'firefox','moz:firefoxOptions':{binary,args:['-headless'],prefs:{'permissions.default.desktop-notification':1}},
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
  return {evaluate,begin,closeTab,
   close:async()=>{await call('',undefined,'DELETE').catch(()=>{});process.kill();}};
 }catch(error){process.kill();throw error;}
};
