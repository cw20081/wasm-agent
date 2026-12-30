import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { build } from 'esbuild';
import { assemble } from './src-web/app-project.mjs';

const projects = {};
const skillNames = new Set(['document-qa']);
for (const folder of readdirSync('projects', { withFileTypes: true })) {
  if (!folder.isDirectory()) continue;
  const path = 'projects/' + folder.name;
  const files = { 'shared.css': readFileSync('projects/shared.css', 'utf8') };
  for (const file of readdirSync(path)) {
    if (/\.(md|html|css)$/.test(file)) files[file] = readFileSync(path + '/' + file, 'utf8');
  }
  const bundle = await build({
    entryPoints: [path + '/main.js'],
    bundle: true,
    write: false,
    format: 'iife',
  });
  files['main.js'] = bundle.outputFiles[0].text;
  const project = await assemble(files['APP.md'], (name) => files[name]);
  for (const { kind, value } of project.actions.values()) {
    if (kind !== 'skill') throw Error('Bundled apps can only use installed skills: ' + path);
    skillNames.add(value);
  }
  projects[folder.name] = files;
}
mkdirSync('generated', { recursive: true });
writeFileSync('generated/projects.json', JSON.stringify(projects));

const skills = Object.fromEntries(
  [...skillNames].map((name) => [name, readFileSync('../skills/' + name + '/SKILL.md', 'utf8')]),
);
writeFileSync('generated/project-skills.json', JSON.stringify(skills));
