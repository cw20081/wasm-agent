// Prepare an existing pinned workspace manifest and its local assets for folder upload.
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve,dirname,relative,isAbsolute,join} from 'node:path';
import {createHash} from 'node:crypto';

const [source, destination] = process.argv.slice(2);
if (!source || !destination) throw Error('Usage: node tools/prepare-workspace-package.mjs manifest.json output-directory');
const manifestPath=resolve(source), output=resolve(destination);
const manifest=JSON.parse(await readFile(manifestPath,'utf8'));
if (!Array.isArray(manifest.workspaceAssets)) throw Error('Manifest has no workspaceAssets');
await mkdir(output,{recursive:true});
for (const asset of manifest.workspaceAssets) {
  if (!asset || typeof asset.path!=='string' || !/^[\w.\-/]+$/.test(asset.path) || asset.path.split('/').some(x=>!x || x==='.' || x==='..')) throw Error('Invalid asset path');
  let bytes;
  if (typeof asset.base64==='string') bytes=Buffer.from(asset.base64,'base64');
  else {
    if (typeof asset.url!=='string' || isAbsolute(asset.url) || /^[a-z]+:/i.test(asset.url)) throw Error('Expected a local relative asset URL: '+asset.path);
    const input=resolve(dirname(manifestPath),asset.url);
    const rel=relative(dirname(manifestPath),input);
    if (rel==='..' || rel.startsWith('../') || isAbsolute(rel)) throw Error('Asset escapes manifest directory');
    bytes=await readFile(input);
  }
  if (!/^[a-f0-9]{64}$/.test(asset.sha256 || '') || createHash('sha256').update(bytes).digest('hex')!==asset.sha256) throw Error('SHA-256 mismatch: '+asset.path);
  const target=join(output,asset.path);
  await mkdir(dirname(target),{recursive:true});
  await writeFile(target,bytes);
}
await writeFile(join(output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');
console.log(`Prepared ${manifest.workspaceAssets.length} verified assets in ${output}`);
