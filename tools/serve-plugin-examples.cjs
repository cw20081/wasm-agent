#!/usr/bin/env node
// Serve local example packages for the browser plugin installer.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const root = fs.realpathSync(path.join(__dirname, '..', 'examples'));
const port = Number(process.env.PLUGIN_EXAMPLES_PORT || 8765);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid PLUGIN_EXAMPLES_PORT');

// Package assets are downloaded and verified as bytes by the installer.
// Serving HTML as a document allows browser filters to inject scripts into it.
const types = {'.json': 'application/json', '.html': 'application/octet-stream',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm', '.tgz': 'application/gzip', '.gz': 'application/gzip'};

http.createServer(async (request, response) => {
  const origin = request.headers.origin;
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'http:' || !['localhost', 'localhost.', '127.0.0.1', '[::1]'].includes(parsed.hostname)) throw Error();
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
    } catch {
      response.writeHead(403).end();
      return;
    }
  }
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  if (request.method === 'OPTIONS') {
    response.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    response.writeHead(204).end();
    return;
  }
  if (!['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(405, {'Allow': 'GET, HEAD, OPTIONS'}).end();
    return;
  }
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    if (!pathname.startsWith('/examples/') || pathname.includes('\0') || pathname.includes('\\')) throw Error();
    const file = await fs.promises.realpath(path.join(root, pathname.slice('/examples/'.length)));
    if (!file.startsWith(root + path.sep)) throw Error();
    const info = await fs.promises.stat(file);
    if (!info.isFile()) throw Error();
    if (path.extname(file).toLowerCase() === '.html') response.setHeader('Content-Disposition', 'attachment');
    response.writeHead(200, {'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Content-Length': info.size});
    if (request.method === 'HEAD') response.end();
    else fs.createReadStream(file).on('error', () => response.destroy()).pipe(response);
  } catch {
    response.writeHead(404).end();
  }
}).listen(port, '127.0.0.1', () => {
  console.log(`Plugin examples: http://localhost:${port}/examples/`);
  console.log(`Tailscale manifest: http://localhost:${port}/examples/tailscale/manifest.json`);
});
