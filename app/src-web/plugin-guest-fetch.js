export async function guestFetch(guestNet,url,{method='GET',headers,body,signal}={}) {
  method=method.toUpperCase();
  let bodyB64;
  if (body != null) {
    if (method === 'GET' || method === 'HEAD') throw new TypeError('Guest request body is not allowed for GET or HEAD');
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    if (bytes.length > 1024 * 1024) throw new TypeError('Guest request body exceeds 1 MiB');
    let binary = '';
    for (let offset=0;offset<bytes.length;offset+=8192)
      binary += String.fromCharCode(...bytes.subarray(offset,offset+8192));
    bodyB64 = btoa(binary);
  }
  return new Promise((resolve,reject)=>{
    if (signal?.aborted) {reject(signal.reason);return;}
    let stream;
    const request=guestNet.fetchStream(url,{
      onHead({status,headers:upstreamHeaders}) {
        const headers=new Headers(upstreamHeaders);
        // Fetch decodes transfer compression before exposing the bytes.
        if (headers.has('content-encoding')) {
          headers.delete('content-encoding');
          headers.delete('content-length');
        }
        const hasBody=method !== 'HEAD' && ![204,205,304].includes(status);
        try {
          const body=hasBody ? new ReadableStream({
            start(controller) {stream=controller;},
            pull() {request.pull();},
            cancel() {request.cancel();},
          },{highWaterMark:0}) : null;
          resolve(new Response(body,{status,headers}));
          if (!hasBody) request.cancel();
        } catch (error) {
          request.cancel();
          reject(error);
        }
      },
      onChunk(bytes) {stream.enqueue(bytes);},
    },{method,headers:[...new Headers(headers)],bodyB64,pull:true});
    const abort=()=>request.cancel();
    signal?.addEventListener('abort',abort,{once:true});
    request.promise.then(
      ()=>stream?.close(),
      error=>{stream?.error(error);reject(error);},
    ).finally(()=>signal?.removeEventListener('abort',abort));
  });
}
