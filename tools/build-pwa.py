#!/usr/bin/env python3
"""Generate a versioned service worker from the actual Trunk staging output."""
import hashlib
import json
import os
import subprocess
from pathlib import Path

root = Path(os.environ["TRUNK_STAGING_DIR"])
files = sorted(p for p in root.rglob("*") if p.is_file() and p.name not in ("service-worker.js", "version.json"))
digest = hashlib.sha256()
paths = []
for path in files:
    relative = path.relative_to(root).as_posix()
    # Deployment providers commonly omit dotfiles (for example .gitkeep).
    # A single missing precache entry makes cache.addAll reject the install.
    if any(part.startswith('.') for part in path.relative_to(root).parts) or relative.endswith((".d.ts", ".map")):
        continue
    paths.append("./" + relative)
    digest.update(relative.encode())
    digest.update(hashlib.sha256(path.read_bytes()).digest())
template = (Path(__file__).parent / "service-worker.js").read_bytes()
digest.update(template)
version = digest.hexdigest()[:20]
# The running document carries its own version, independent of the active worker.
index = root / 'index.html'
html = index.read_text()
html = html.replace('</head>', f'<meta name="wasm-agent-version" content="{version}"></head>')
index.write_text(html)
(root / 'version.json').write_text(json.dumps({'version': version}))
source = template.decode()
source = source.replace("__VERSION__", version)
source = source.replace("__ASSETS__", json.dumps(paths, ensure_ascii=False))
# Firefox ESR 140 supports classic service workers. Bundle the JS modules
# while leaving the shared WASM binary as a separate versioned asset.
esbuild = Path(__file__).resolve().parent.parent / "app/node_modules/.bin/esbuild"
subprocess.run([
    str(esbuild), "--sourcefile=service-worker.entry.js", "--bundle", "--format=iife",
    "--define:import.meta.url=self.location.href", "--outfile=service-worker.js",
], cwd=root, input=source, text=True, check=True)
