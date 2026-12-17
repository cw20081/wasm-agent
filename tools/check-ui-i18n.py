#!/usr/bin/env python3
"""Check catalog coverage for static UI strings and interpolation placeholders."""
import json, pathlib, re, sys
root = pathlib.Path(__file__).resolve().parents[1]
zh = json.loads((root/'crates/ui-i18n/locales/zh-Hant.json').read_text())
en = json.loads((root/'crates/ui-i18n/locales/en.json').read_text())
issues=[]
for locale_root in [root/'crates/ui-i18n/locales',root/'userscript/locales',root/'extension/_locales']:
    for path in locale_root.rglob('*.json'):
        data=json.loads(path.read_text())
        for key in data:
            if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*',key):
                issues.append(f'{path.relative_to(root)}: invalid message ID {key!r}')
if zh.keys() != en.keys():
    issues.append(f'catalog keys differ: zh-only={sorted(zh.keys()-en.keys())}, en-only={sorted(en.keys()-zh.keys())}')
for key in zh.keys() & en.keys():
    fields=lambda text: sorted(re.findall(r'\{[^{}]*\}', text))
    if fields(zh[key])!=fields(en[key]) or (not key.startswith(('ui.', 'auth.')) and fields(key)!=fields(zh[key])): issues.append(f'placeholder mismatch: {key}')
# companion-manifest.js is generated data (file paths, not message IDs).
files=list((root/'app/src-web').glob('*.jsx'))+list((root/'app/src').glob('*.rs'))+[p for p in (root/'app/js').glob('*.js') if p.name!='companion-manifest.js']+[root/'app/i18n.js']
for path in files:
    text=path.read_text()
    for match in re.finditer(r'''\b(?:tr|tf)\(\s*(["'])([^"'\n]*?)\1''',text):
        key=match.group(2).replace('\\n','\n')
        if re.search(r'[\u4e00-\u9fff]',key):
            issues.append(f'{path.relative_to(root)}:{text.count(chr(10),0,match.start())+1}: source text used as message ID {key!r}')
    if path.name=='provider-dialog.jsx':
        for match in re.finditer(r'''label\s*[:=]\s*(["'])([^"'\n]*[\u4e00-\u9fff][^"'\n]*)\1''',text):
            issues.append(f'{path.relative_to(root)}: untranslated provider label {match.group(2)!r}')
# Stable IDs must exist in both catalogs even when they contain no Han text.
for path in files + [root/'app/js/chatgpt-plan.js', root/'app/js/oauth-identity.js']:
    text=path.read_text()
    for match in re.finditer(r"['\"]((?:ui|auth)\.[a-z0-9_.]+)['\"]", text):
        key=match.group(1)
        # Prefix checks and non-message protocol values are not translation IDs.
        if key.endswith('.') and any(message_id.startswith(key) for message_id in en):
            continue
        if key not in en: issues.append(f'{path.relative_to(root)}: unknown translation ID {key}')
# The legacy view is decorated recursively at render time; its literal text and
# aria labels are translation keys rather than direct tr() calls.
path=root/'app/src-web/html-view.js'
text=path.read_text()
for match in re.finditer(r'"([^"\n]*[\u4e00-\u9fff][^"\n]*)"',text):
    key=match.group(1)
    if key not in en: issues.append(f'{path.relative_to(root)}: missing {key!r}')
# Bridge failures cross WASM; check their literal message keys too.
for rel in ('app/js/chatgpt-plan.js', 'app/js/oauth-identity.js'):
    text=(root/rel).read_text()
    for match in re.finditer(r"(?:bridgeText|fail|Error)\(\s*['\"]([^'\"\n]*[\u4e00-\u9fff][^'\"\n]*)['\"]",text):
        key=match.group(1)
        if key not in en: issues.append(f'{rel}: missing bridge message {key!r}')
if issues:
    print('\n'.join(issues));sys.exit(1)
print(f'UI catalogs OK: {len(en)} entries, static labels and placeholders checked')
