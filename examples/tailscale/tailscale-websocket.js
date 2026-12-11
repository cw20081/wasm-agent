// WebSocket framing over the existing Tailscale WASM TCP bridge.
(() => {
    const encoder = new TextEncoder();
    const MAX_MESSAGE = 64 * 1024 * 1024;
    const constants = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 };

    // Amortized growth: a fragmented frame does not copy its entire prefix on every read.
    class ByteQueue {
        constructor() { this.bytes = new Uint8Array(4096); this.start = this.end = 0; }
        get length() { return this.end - this.start; }
        append(bytes) {
            const size = this.length + bytes.length;
            if (size > MAX_MESSAGE + 65550) throw new Error('WebSocket receive buffer exceeded');
            if (this.end + bytes.length > this.bytes.length) {
                if (size > this.bytes.length) {
                    const next = new Uint8Array(Math.max(size, this.bytes.length * 2));
                    next.set(this.bytes.subarray(this.start, this.end));
                    this.bytes = next;
                } else this.bytes.copyWithin(0, this.start, this.end);
                this.end = this.length;
                this.start = 0;
            }
            this.bytes.set(bytes, this.end);
            this.end += bytes.length;
        }
        view() { return this.bytes.subarray(this.start, this.end); }
        consume(n) { this.start += n; if (this.start === this.end) this.start = this.end = 0; }
    }

    function frame(opcode, payload) {
        const size = payload.length;
        const offset = size < 126 ? 2 : size <= 65535 ? 4 : 10;
        const bytes = new Uint8Array(offset + 4 + size);
        bytes[0] = 0x80 | opcode;
        bytes[1] = 0x80 | (offset === 2 ? size : offset === 4 ? 126 : 127);
        const view = new DataView(bytes.buffer);
        if (offset === 4) view.setUint16(2, size);
        if (offset === 10) view.setBigUint64(2, BigInt(size));
        const mask = crypto.getRandomValues(new Uint8Array(4));
        bytes.set(mask, offset);
        for (let i = 0; i < size; i++) bytes[offset + 4 + i] = payload[i] ^ mask[i & 3];
        return bytes;
    }

    globalThis.createProxiedWebSocket = function (ipn, url, protocols) {
        const u = new URL(String(url), window.location.href);
        if (u.protocol === 'http:') u.protocol = 'ws:';
        if (u.protocol === 'https:') u.protocol = 'wss:';
        if (!['ws:', 'wss:'].includes(u.protocol) || u.hash || u.username || u.password)
            throw new DOMException('Invalid WebSocket URL', 'SyntaxError');
        const requested = protocols === undefined ? [] : typeof protocols === 'string' ? [protocols] : [...protocols];
        if (new Set(requested).size !== requested.length || requested.some(p => typeof p !== 'string' || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(p)))
            throw new DOMException('Invalid WebSocket protocols', 'SyntaxError');

        const socket = new EventTarget();
        Object.assign(socket, constants, { url: u.href, readyState: 0, protocol: '', extensions: '', bufferedAmount: 0 });
        let binaryType = 'blob';
        Object.defineProperty(socket, 'binaryType', {
            get: () => binaryType,
            set: value => { if (value === 'blob' || value === 'arraybuffer') binaryType = value; }
        });
        // EventTarget alone does not implement WebSocket's onmessage/onopen properties.
        for (const type of ['open', 'message', 'error', 'close']) {
            let handler = null;
            Object.defineProperty(socket, 'on' + type, {
                get: () => handler,
                set: value => {
                    if (handler) socket.removeEventListener(type, handler);
                    handler = typeof value === 'function' ? value : null;
                    if (handler) socket.addEventListener(type, handler);
                }
            });
        }
        let conn, timer, writes = Promise.resolve(), sentClose = false;
        let closeCode = 1006, closeReason = '', receivedClose = false;
        const finish = () => {
            if (socket.readyState === 3) return;
            clearTimeout(timer);
            socket.readyState = 3;
            try { conn?.close(); } catch (_) { /* already closed */ }
            socket.bufferedAmount = 0;
            socket.dispatchEvent(new CloseEvent('close', {
                code: closeCode, reason: closeReason, wasClean: receivedClose && sentClose
            }));
        };
        const fail = () => {
            if (socket.readyState === 3) return;
            socket.dispatchEvent(new Event('error'));
            finish();
        };
        const writeAll = async bytes => {
            for (let offset = 0; offset < bytes.length;) {
                if (socket.readyState === 3) throw new Error('Socket closed');
                // The existing Go write callback is synchronous. Bound each write
                // and yield between chunks so browser network events can run.
                const end = Math.min(bytes.length, offset + 16384);
                const count = await conn.write(bytes.subarray(offset, end));
                if (!Number.isInteger(count) || count <= 0 || count > end - offset)
                    throw new Error('WebSocket TCP write failed');
                offset += count;
                if (offset < bytes.length) await new Promise(resolve => setTimeout(resolve, 0));
            }
        };
        const enqueue = (opcode, getPayload, size = 0) => {
            socket.bufferedAmount += size;
            writes = writes.then(async () => {
                const payload = await getPayload();
                await writeAll(frame(opcode, payload));
            }).finally(() => { socket.bufferedAmount = Math.max(0, socket.bufferedAmount - size); });
            writes.catch(fail);
            return writes;
        };
        socket.send = data => {
            if (socket.readyState === 0) throw new DOMException('WebSocket is connecting', 'InvalidStateError');
            if (socket.readyState !== 1) return;
            let payload, size, opcode = 2;
            if (Object.prototype.toString.call(data) === '[object Blob]') { size = data.size; payload = () => data.arrayBuffer().then(b => new Uint8Array(b)); }
            else {
                let bytes;
                if (Object.prototype.toString.call(data) === '[object ArrayBuffer]') bytes = new Uint8Array(data).slice();
                else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
                else { bytes = encoder.encode(String(data)); opcode = 1; }
                size = bytes.length; payload = () => bytes;
            }
            if (size + socket.bufferedAmount > MAX_MESSAGE) { fail(); return; }
            enqueue(opcode, payload, size);
        };
        socket.close = (code, reason = '') => {
            if (code !== undefined && code !== 1000 && !(Number.isInteger(code) && code >= 3000 && code <= 4999))
                throw new DOMException('Invalid close code', 'InvalidAccessError');
            const reasonBytes = encoder.encode(String(reason));
            if (reasonBytes.length > 123) throw new DOMException('Close reason too long', 'SyntaxError');
            if (socket.readyState >= 2) return;
            if (socket.readyState === 0) { fail(); return; }
            socket.readyState = 2;
            const payload = code === undefined && !reasonBytes.length ? new Uint8Array() : new Uint8Array(2 + reasonBytes.length);
            if (payload.length) { new DataView(payload.buffer).setUint16(0, code ?? 1000); payload.set(reasonBytes, 2); }
            enqueue(8, () => payload).then(() => { sentClose = true; }).catch(() => {});
            timer = setTimeout(finish, 5000);
        };

        timer = setTimeout(fail, 15000);
        (async () => {
            const port = u.port || (u.protocol === 'wss:' ? '443' : '80');
            const host = u.hostname.includes(':') ? `[${u.hostname.replace(/^\[|\]$/g, '')}]` : u.hostname;
            conn = await ipn.dialTCP(`${host}:${port}`, u.protocol === 'wss:');
            if (socket.readyState === 3) { conn.close(); return; }
            const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
            const digest = await crypto.subtle.digest('SHA-1', encoder.encode(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'));
            const accept = btoa(String.fromCharCode(...new Uint8Array(digest)));
            const path = u.pathname || '/';
            const protocolHeader = requested.length ? `Sec-WebSocket-Protocol: ${requested.join(', ')}\r\n` : '';
            const origin = `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`;
            await writeAll(encoder.encode(`GET ${path}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: ${origin}\r\nSec-WebSocket-Key: ${key}\r\n${protocolHeader}Sec-WebSocket-Version: 13\r\n\r\n`));
            const queue = new ByteQueue();
            let opened = false, messageOpcode = 0, fragments = [], messageSize = 0;
            while (socket.readyState !== 3) {
                const chunk = await conn.read();
                if (!chunk?.length) break;
                queue.append(chunk);
                if (!opened) {
                    const bytes = queue.view();
                    let end = -1;
                    for (let i = 0; i + 3 < bytes.length; i++) {
                        if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) { end = i + 4; break; }
                    }
                    if (end < 0) { if (queue.length > 16384) throw new Error('Upgrade headers too large'); continue; }
                    if (end > 16384) throw new Error('Upgrade headers too large');
                    const lines = new TextDecoder().decode(bytes.subarray(0, end)).split('\r\n');
                    if (!/^HTTP\/1\.[01] 101(?: |$)/.test(lines.shift())) throw new Error('WebSocket upgrade rejected');
                    const headers = new Headers();
                    for (const line of lines) {
                        const colon = line.indexOf(':');
                        if (colon > 0) headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
                    }
                    const selected = headers.get('sec-websocket-protocol') || '';
                    if (headers.get('sec-websocket-accept') !== accept || headers.get('upgrade')?.toLowerCase() !== 'websocket' ||
                        !headers.get('connection')?.toLowerCase().split(/\s*,\s*/).includes('upgrade') ||
                        headers.has('sec-websocket-extensions') || (selected && !requested.includes(selected)) || (requested.length && !selected))
                        throw new Error('Invalid WebSocket upgrade');
                    queue.consume(end);
                    clearTimeout(timer);
                    opened = true;
                    socket.protocol = selected;
                    socket.readyState = 1;
                    socket.dispatchEvent(new Event('open'));
                }
                while (queue.length >= 2 && socket.readyState !== 3) {
                    const bytes = queue.view();
                    const fin = !!(bytes[0] & 128), opcode = bytes[0] & 15;
                    if ((bytes[0] & 112) || (bytes[1] & 128)) throw new Error('Unsupported WebSocket frame');
                    let size = bytes[1] & 127, offset = 2;
                    if (size === 126) {
                        if (bytes.length < 4) break;
                        size = new DataView(bytes.buffer, bytes.byteOffset).getUint16(2); offset = 4;
                        if (size < 126) throw new Error('Invalid frame length');
                    } else if (size === 127) {
                        if (bytes.length < 10) break;
                        const large = new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(2);
                        if (large > BigInt(MAX_MESSAGE) || large <= 65535n) throw new Error('Invalid frame length');
                        size = Number(large); offset = 10;
                    }
                    if (size > MAX_MESSAGE || (opcode >= 8 && (!fin || size > 125))) throw new Error('Invalid frame');
                    if (bytes.length < offset + size) break;
                    const payload = bytes.slice(offset, offset + size);
                    queue.consume(offset + size);
                    if (opcode === 8) {
                        if (size === 1) throw new Error('Invalid close payload');
                        closeCode = size ? new DataView(payload.buffer).getUint16(0) : 1005;
                        if (size && !(closeCode >= 3000 && closeCode <= 4999) &&
                            ![1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014].includes(closeCode))
                            throw new Error('Invalid close code');
                        closeReason = new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(2));
                        receivedClose = true;
                        const wasClosing = socket.readyState === 2;
                        socket.readyState = 2;
                        if (!wasClosing) await enqueue(8, () => payload);
                        else await writes;
                        sentClose = true;
                        finish(); return;
                    }
                    if (opcode === 9) { if (socket.readyState === 1) await enqueue(10, () => payload); continue; }
                    if (opcode === 10) continue;
                    if (![0, 1, 2].includes(opcode) || (opcode === 0 ? !messageOpcode : !!messageOpcode))
                        throw new Error('Invalid message continuation');
                    if (opcode) messageOpcode = opcode;
                    messageSize += size;
                    if (messageSize > MAX_MESSAGE) throw new Error('WebSocket message exceeded limit');
                    fragments.push(payload);
                    if (fin) {
                        let message;
                        if (fragments.length === 1) message = payload;
                        else { message = new Uint8Array(messageSize); let pos = 0; for (const fragment of fragments) { message.set(fragment, pos); pos += fragment.length; } }
                        const data = messageOpcode === 1 ? new TextDecoder('utf-8', { fatal: true }).decode(message) :
                            binaryType === 'blob' ? new Blob([message]) : message.buffer;
                        fragments = []; messageSize = 0; messageOpcode = 0;
                        if (socket.readyState === 1) socket.dispatchEvent(new MessageEvent('message', { data, origin: u.origin }));
                    }
                }
            }
            finish();
        })().catch(fail);
        return socket;
    };
})();
