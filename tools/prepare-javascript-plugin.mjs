// Add the fixed host bridge to a copy of a web distribution. The supplied JSON
// declares API mappings and schemas; it cannot contain executable code.
import {existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {resolve, join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const [directory, configFile] = process.argv.slice(2);
if (!directory || !configFile) throw Error('Usage: node tools/prepare-javascript-plugin.mjs WEB_DIRECTORY CONFIG.json');
const config = JSON.parse(readFileSync(configFile, 'utf8'));
const {id, name, version, methods, tools} = config;
if (!/^[a-z][a-z0-9_]{0,23}$/.test(id ?? '') || id.includes('__') || id === 'text_editor' ||
    typeof name !== 'string' || !name || name.length > 80 ||
    !/^\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?$/i.test(version ?? '') ||
    !methods || typeof methods !== 'object' || Array.isArray(methods) || !Array.isArray(tools) ||
    tools.length !== Object.keys(methods).length || tools.some(t => !Object.hasOwn(methods,t.name))) throw Error('Invalid configuration');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entry = resolve(directory, 'index.html');
const bridge = resolve(directory, 'wasm-agent-plugin');
const manifest = resolve(directory, 'wasm-agent-plugin.json');
const html = readFileSync(entry, 'utf8');
const bodyEnd = html.toLowerCase().lastIndexOf('</body>');
if (bodyEnd < 0 || existsSync(bridge) || existsSync(manifest)) throw Error('Use a fresh web distribution containing index.html');
mkdirSync(bridge);
execFileSync('sh', [join(root,'tools/build-ui-component.sh'),'browser-ui',bridge], {stdio:'inherit'});
for (const file of ['javascript-plugin.js','javascript-plugin-start.js','wasm-tool-view.js'])
  copyFileSync(join(root,'app/js',file),join(bridge,file));
writeFileSync(join(bridge,'config.json'), JSON.stringify({name,version,methods},null,2)+'\n');
writeFileSync(entry, html.slice(0,bodyEnd) +
  '<script type="module" src="./wasm-agent-plugin/javascript-plugin-start.js" data-wasm-agent-javascript data-config="./wasm-agent-plugin/config.json"></script>\n' + html.slice(bodyEnd));
writeFileSync(manifest, JSON.stringify({manifestVersion:2,id,name,version,view:'./index.html',bridge:'javascript',
  componentWorld:'wasm-agent:ui-plugin/plugin@1.0.0',tools},null,2)+'\n');
