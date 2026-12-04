// Run against an extracted copy of the upstream web distribution.
import {existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {resolve, join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const [directory, id, name, version, selector='canvas', query=''] = process.argv.slice(2);
if (!directory || !/^[a-z][a-z0-9_]{0,23}$/.test(id ?? '') ||
    id.includes('__') || id === 'text_editor' || !name || name.length > 80 ||
    !/^\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?$/i.test(version ?? '') || version.length > 40 ||
    (query && !/^\?[a-zA-Z0-9_=&.-]+$/.test(query))) {
  throw Error('Usage: node tools/prepare-canvas-plugin.mjs WEB_DIRECTORY ID NAME VERSION [CANVAS_SELECTOR] [?QUERY]');
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entry = resolve(directory, 'index.html');
const bridge = resolve(directory, 'wasm-agent-plugin');
const manifest = resolve(directory, 'wasm-agent-plugin.json');
const html = readFileSync(entry,'utf8');
const head = /<head(?:\s[^>]*)?>/i.exec(html);
const bodyEnd = html.toLowerCase().lastIndexOf('</body>');
if (!head || bodyEnd < head.index || existsSync(bridge) || existsSync(manifest)) {
  throw Error('Use a fresh copy of the web distribution with an index.html containing <head> and </body>.');
}

mkdirSync(bridge);
execFileSync('sh',[join(root,'tools/build-ui-component.sh'),'browser-ui',bridge],{stdio:'inherit'});
for (const file of ['canvas-plugin.js','wasm-tool-view.js','canvas-plugin-start.js','canvas-plugin-webgl.js']) {
  copyFileSync(join(root,'app/js',file),join(bridge,file));
}
const attr = value => value.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;');
const headEnd = head.index + head[0].length;
writeFileSync(entry,html.slice(0,headEnd)
  + '\n<script src="./wasm-agent-plugin/canvas-plugin-webgl.js" data-selector="'+attr(selector)+'"></script>'
  + html.slice(headEnd,bodyEnd)
  + '<script type="module" src="./wasm-agent-plugin/canvas-plugin-start.js" data-wasm-agent-canvas data-selector="'+attr(selector)+'" data-name="'+attr(name)+'" data-version="'+attr(version)+'"></script>\n'
  + html.slice(bodyEnd));
writeFileSync(manifest,JSON.stringify({
  manifestVersion:2, id, name, version, view:'./index.html'+query,
  componentWorld:'wasm-agent:ui-plugin/plugin@1.0.0', canvas:true, tools:[],
},null,2)+'\n');
