#!/usr/bin/env node
// One ACP subprocess per connection. The operator supplies the executable and
// arguments at startup; HTTP requests only carry ACP JSON-RPC frames.
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {randomUUID, timingSafeEqual} from 'node:crypto';
import {StringDecoder} from 'node:string_decoder';

const [command, ...args] = process.argv.slice(2);
const origin = process.env.ACP_GATEWAY_ORIGIN;
const token = process.env.ACP_GATEWAY_TOKEN;
const port = Number(process.env.ACP_GATEWAY_PORT ?? 3285);
if (!command || !origin || !token || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('Set ACP_GATEWAY_ORIGIN and ACP_GATEWAY_TOKEN, then pass the ACP executable and arguments');
}
const expected = Buffer.from('Bearer ' + token);
const limit = 16 * 1024 * 1024;
const clients = new Map();
const authorized = req => {
  const provided = Buffer.from(req.headers.authorization ?? '');
  return provided.length === expected.length && timingSafeEqual(provided, expected);
};

function launch(response, initialize) {
  const id = randomUUID();
  // The child does not need the gateway's bearer credential.
  const env = {...process.env};
  delete env.ACP_GATEWAY_TOKEN;
  const child = spawn(command, args, {env, stdio:['pipe', 'pipe', 'inherit']});
  const streams = new Set();
  const decoder = new StringDecoder('utf8');
  const pending = [];
  let bytes = 0;
  let buffered = '';
  let primary;
  let initialized = false;
  let idle;
  function dispose() {
    if (!clients.delete(id)) return;
    clearTimeout(idle);
    if (!response.writableEnded) response.writeHead(502).end();
    for (const stream of streams) stream.end();
    child.kill();
    const kill = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 2000);
  }
  function armIdle() {
    clearTimeout(idle);
    if (!primary) idle = setTimeout(dispose, initialized ? 60_000 : 20_000);
  }
  function publish(line) {
    const event = 'data: ' + line + '\n\n';
    if (primary) {
      if (primary.writableLength + Buffer.byteLength(event) > limit) dispose();
      else primary.write(event);
    } else {
      bytes += Buffer.byteLength(event);
      if (bytes > limit) dispose();
      else pending.push(event);
    }
  }
  clients.set(id, {
    dispose,
    accept(frame) {
      if (!child.stdin.writable || child.stdin.writableLength >= limit) return false;
      child.stdin.write(JSON.stringify(frame) + '\n');
      return true;
    },
    subscribe(res, session) {
      if (streams.size >= 4) return res.writeHead(429).end();
      // Route all agent messages to the connection SSE exactly once.
      if (!session && primary) return res.writeHead(409).end();
      streams.add(res);
      res.writeHead(200, {'Content-Type':'text/event-stream', 'Cache-Control':'no-store', 'X-Accel-Buffering':'no'});
      res.write(': connected\n\n');
      if (!session) {
        primary = res;
        for (const frame of pending) primary.write(frame);
        pending.length = 0;
        bytes = 0;
        armIdle();
      }
      const heartbeat = setInterval(() => {
        if (res.writableLength < limit) res.write(': heartbeat\n\n');
      }, 15000);
      res.on('close', () => {
        clearInterval(heartbeat);
        streams.delete(res);
        if (primary === res) {
          primary = undefined;
          armIdle();
        }
      });
    },
  });
  child.stdout.on('data', chunk => {
    buffered += decoder.write(chunk);
    let end;
    while (clients.has(id) && (end = buffered.indexOf('\n')) !== -1) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      if (Buffer.byteLength(line) > limit) return dispose();
      let frame;
      try { frame = JSON.parse(line); } catch { return dispose(); }
      if (!initialized && frame?.id === initialize.id && (frame.result || frame.error)) {
        initialized = true;
        response.writeHead(200, {'Content-Type':'application/json', 'Acp-Connection-Id':id}).end(line);
        if (frame.error) return dispose();
        armIdle();
      } else publish(line);
    }
    if (Buffer.byteLength(buffered) > limit) dispose();
  });
  child.on('error', dispose);
  child.stdin.on('error', dispose);
  child.on('exit', dispose);
  response.on('close', () => { if (!initialized) dispose(); });
  armIdle();
  clients.get(id).accept(initialize);
}

const server = createServer(async (req, res) => {
  if (req.url !== '/acp') return res.writeHead(404).end();
  if (req.headers.origin !== origin) return res.writeHead(403).end();
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Expose-Headers', 'Acp-Connection-Id');
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Acp-Connection-Id, Acp-Session-Id');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    return res.writeHead(204).end();
  }
  if (!authorized(req)) return res.writeHead(401).end();
  const id = req.headers['acp-connection-id'];
  if (req.method === 'GET') {
    const client = clients.get(id);
    if (!client) return res.writeHead(404).end();
    return client.subscribe(res, req.headers['acp-session-id']);
  }
  if (req.method !== 'POST') return res.writeHead(405).end();
  let size = 0;
  const chunks = [];
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) return res.writeHead(413).end();
      chunks.push(chunk);
    }
    const frame = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!frame || typeof frame !== 'object' || frame.jsonrpc !== '2.0') return res.writeHead(400).end();
    if (!id && frame.method === 'initialize' && typeof frame.id === 'string') {
      if (clients.size >= 4) return res.writeHead(429).end();
      return launch(res, frame);
    }
    const client = clients.get(id);
    if (!client) return res.writeHead(404).end();
    return res.writeHead(client.accept(frame) ? 202 : 503).end();
  } catch {
    if (!res.headersSent) res.writeHead(400).end();
  }
});
server.listen(port, '127.0.0.1');

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    for (const client of clients.values()) client.dispose();
    server.close();
    server.closeAllConnections();
  });
}
