#!/usr/bin/env python3
"""Bundle the shared DOM driver into the installable userscript."""
from pathlib import Path
import sys
import json

root = Path(__file__).resolve().parents[1]
userscript = root / "userscript"
source = (userscript / "provider-source.js").read_text()
driver = (root / "extension/browser-page.js").read_text()
pairing = (userscript / "browser-pairing.js").read_text()
locales = {name: json.loads((userscript / 'locales' / (name + '.json')).read_text()) for name in ['zh-Hant', 'en']}
source = source.replace('/* I18N_CATALOG */', json.dumps(locales, ensure_ascii=False))
bundle = source.replace("  /* BROWSER_BLOCK */", driver + "\n" + pairing)
output = userscript / "wasm-agent.user.js"
if "--check" in sys.argv:
    if output.read_text() != bundle:
        sys.exit("Userscript bundle is out of date")
else:
    output.write_text(bundle)
