#!/usr/bin/env python3
"""Generate a deployment CSP for one Trunk output and explicit network origins."""
import argparse
import base64
import hashlib
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urlsplit

class Scripts(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.inline = None
        self.scripts = []
    def handle_starttag(self, tag, attrs):
        if tag == 'script' and not any(k.lower() == 'src' for k, _ in attrs):
            self.inline = []
    def handle_data(self, data):
        if self.inline is not None:
            self.inline.append(data)
    def handle_endtag(self, tag):
        if tag == 'script' and self.inline is not None:
            self.scripts.append(''.join(self.inline))
            self.inline = None

def origin(raw):
    u = urlsplit(raw)
    if (u.scheme not in ('https','http','wss','ws') or not u.hostname or u.username or u.password
            or u.path not in ('', '/') or u.query or u.fragment or any(c.isspace() for c in raw)):
        raise ValueError('Expected a complete HTTP(S) or WS(S) origin without path, credentials or wildcards')
    if '*' in u.netloc or ';' in u.netloc or "'" in u.netloc:
        raise ValueError('Invalid network origin')
    # Accessing port rejects malformed or out-of-range values.
    _ = u.port
    return u.scheme + '://' + u.netloc.lower()

def policy(index, origins, tool_origins=(), script_hashes=()):
    parser = Scripts()
    parser.feed(index)
    hashes = ["'sha256-" + base64.b64encode(hashlib.sha256(s.encode()).digest()).decode() + "'" for s in parser.scripts]
    tools = list(dict.fromkeys(origin(value) for value in tool_origins))
    if any(not item.startswith(('https://', 'http://')) for item in tools):
        raise ValueError('WASM tool origins must use HTTP(S)')
    connect = list(dict.fromkeys([*(origin(value) for value in origins), *tools]))
    return '; '.join([
        "default-src 'self'",
        # blob: + 'unsafe-inline': sandboxed plugin/sandbox blob documents
        # inherit this policy and need inline bootstraps + dynamic importmap.
        'script-src ' + ' '.join(["'self'", "'wasm-unsafe-eval'", 'blob:', "'unsafe-inline'", *hashes,
            *["'sha256-" + h.removeprefix('sha256-') + "'" for h in script_hashes]]),
        "style-src 'self' 'unsafe-inline'",
        'connect-src ' + ' '.join(["'self'", *connect]),
        'frame-src ' + ' '.join(["'self'", *tools]),
        "worker-src 'self' blob:",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "object-src 'none'",
        "base-uri 'self'",
        "frame-ancestors 'none'",
    ])

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('index', type=Path, help='built index.html')
    p.add_argument('--connect', action='append', default=[], metavar='ORIGIN', help='allow a provider, MCP or ACP origin; repeat as needed')
    p.add_argument('--tool-origin', action='append', default=[], metavar='ORIGIN',
                   help='allow this independent WASM tool origin to serve manifests and frames')
    a = p.parse_args()
    try:
        print(policy(a.index.read_text(encoding='utf-8'), a.connect, a.tool_origin, a.script_hash))
    except (OSError, ValueError) as error:
        p.error(str(error))

if __name__ == '__main__':
    main()
