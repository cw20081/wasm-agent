// Build from the pinned Debian package without changing terminal-only installs.
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const assert = require('node:assert/strict');
const folder = path.join(__dirname,'../examples/unkernel-workspace');
const read = name => fs.readFileSync(path.join(folder,name),'utf8');
const manifest = JSON.parse(read('manifest.json'));
const view = manifest.workspaceAssets.find(a=>a.path===manifest.view);
const source = read('terminal.html');
assert.equal(Buffer.from(view.base64,'base64').toString(),source);
const html = source.replace('const {createKernel,','const {domCodeToLinux,createKernel,')
  .replace('activeVm=vm;',()=>`activeVm=vm;
  const {attachGuestDisplay}=await import('./gui.mjs');
  if (!validating) attachGuestDisplay(vm,domCodeToLinux);`);
assert(html.includes('const {domCodeToLinux,createKernel,') && html.includes('if (!validating) attachGuestDisplay('));
const gui = Buffer.from(read('gui.js'));
manifest.workspaceAssets.push({path:'gui.mjs',sha256:createHash('sha256').update(gui).digest('hex'),base64:gui.toString('base64')});
view.base64 = Buffer.from(html).toString('base64');
view.sha256 = createHash('sha256').update(html).digest('hex');
Object.assign(manifest,{id:'unkernel_gui',name:'unkernel Linux GUI',canvas:true,canvasSelector:'#guest-display'});
delete manifest.headless;
manifest.workspaceLaunchDefaults.display = {width:800,height:600};
const output = JSON.stringify(manifest,null,2)+'\n';
if (process.argv.includes('--check')) assert.equal(read('manifest.gui.json'),output);
else fs.writeFileSync(path.join(folder,'manifest.gui.json'),output);
