const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const vm=require('node:vm');

test('WebSocket handshake, text, binary and close over TCP bridge', {timeout: 3000}, async(t)=>{ const timer=setInterval(()=>{},1000);t.after(()=>clearInterval(timer));
  global.window={location:{href:'https://example.test/'}};
  vm.runInThisContext(fs.readFileSync('examples/tailscale/tailscale-websocket.js','utf8'));
  let queue=[], waiting, input=Buffer.alloc(0), handshaken=false, closed=false;
  const push=bytes=>{if(waiting){let resolve=waiting;waiting=null;resolve(new Uint8Array(bytes));}else queue.push(new Uint8Array(bytes));};
  const serverFrame=(opcode,payload)=>Buffer.concat([Buffer.from([0x80|opcode,payload.length]),payload]);
  const conn={read:()=>queue.length?Promise.resolve(queue.shift()):closed?Promise.resolve(null):new Promise(resolve=>waiting=resolve),close:()=>{closed=true;if(waiting){waiting(null);waiting=null;}},write:async bytes=>{
    input=Buffer.concat([input,Buffer.from(bytes)]);
    if(!handshaken){const end=input.indexOf('\r\n\r\n');if(end<0)return bytes.length;
      const headers=input.subarray(0,end).toString();const key=/Sec-WebSocket-Key: (.+)/i.exec(headers)[1].trim();
      const accept=crypto.createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      input=input.subarray(end+4);handshaken=true;push(Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n'));
    }
    while(input.length>=6){let len=input[1]&127;if(len>=126 || input.length<6+len)break;const opcode=input[0]&15,mask=input.subarray(2,6),payload=Buffer.from(input.subarray(6,6+len));input=input.subarray(6+len);for(let i=0;i<len;i++)payload[i]^=mask[i%4];
      if(opcode===1||opcode===2)push(serverFrame(opcode,payload));if(opcode===8)push(serverFrame(8,payload));
    } return bytes.length;
  }};
  let dial;
  const socket=createProxiedWebSocket({dialTCP:async(address,tls)=>{dial={address,tls};return conn;}},'wss://service.example:8443/socket',[]);
  socket.binaryType='arraybuffer';
  await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=()=>reject(Error('open failed'));});
  assert.deepEqual(dial,{address:'service.example:8443',tls:true});
  const receive=()=>new Promise(resolve=>socket.onmessage=e=>resolve(e.data));
  let pending=receive();socket.send('hello');assert.equal(await pending,'hello');
  pending=receive();socket.send(new Uint8Array([0,1,255]));assert.deepEqual([...new Uint8Array(await pending)],[0,1,255]);
  const done=new Promise(resolve=>socket.onclose=resolve);socket.close(1000);const event=await done;assert.equal(event.code,1000);assert.equal(event.wasClean,true);
});

test('WebSocket framing works with a real local TCP upgrade server', {timeout:5000}, async t=>{
  const http=require('node:http'),net=require('node:net');
  const server=http.createServer();
  server.on('upgrade',(req,socket)=>{
    const accept=crypto.createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
    let pending=Buffer.alloc(0);socket.on('data',data=>{pending=Buffer.concat([pending,data]);while(pending.length>=6){const len=pending[1]&127;if(len>=126||pending.length<6+len)return;const opcode=pending[0]&15,mask=pending.subarray(2,6),body=Buffer.from(pending.subarray(6,6+len));pending=pending.subarray(6+len);for(let i=0;i<len;i++)body[i]^=mask[i%4];socket.write(Buffer.concat([Buffer.from([128|opcode,len]),body]));if(opcode===8)socket.end();}});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close());
  global.window={location:{href:'https://example.test/'}};
  vm.runInThisContext(fs.readFileSync('examples/tailscale/tailscale-websocket.js','utf8'));
  const ipn={dialTCP:async(address,tls)=>{assert.equal(tls,false);const tcp=net.connect(server.address().port,'127.0.0.1');await new Promise((resolve,reject)=>{tcp.once('connect',resolve);tcp.once('error',reject);});let queue=[],waiter,ended=false;tcp.on('data',b=>{if(waiter){let done=waiter;waiter=null;done(new Uint8Array(b));}else queue.push(new Uint8Array(b));});tcp.on('end',()=>{ended=true;if(waiter){waiter(null);waiter=null;}});return {read:()=>queue.length?Promise.resolve(queue.shift()):ended?Promise.resolve(null):new Promise(resolve=>waiter=resolve),write:async bytes=>{tcp.write(bytes);return bytes.length;},close:()=>tcp.destroy()};}};
  const socket=createProxiedWebSocket(ipn,`ws://127.0.0.1:${server.address().port}/socket`,[]);
  await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=()=>reject(Error('upgrade failed'));});
  let received=new Promise(resolve=>socket.onmessage=e=>resolve(e.data));socket.send('actual tcp');assert.equal(await received,'actual tcp');
  const done=new Promise(resolve=>socket.onclose=resolve);socket.close(1000);assert.equal((await done).wasClean,true);
});
