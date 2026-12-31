import { htmlDocument } from './preview.mjs';
import { delegateAddress } from './acp-mention.mjs';
import { parseDocument } from 'yaml';

const relative = /^(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.(?:html|css|js|md|json|ya?ml)$/i;
const installedRecipe = /^\.goose\/recipes\/[a-z0-9_-]+\.(?:json|ya?ml)$/i;
const folder = /^apps?\/[a-z0-9_-]+\/APP\.md$/i;
export const isProject = (path) => folder.test(path);
const editor = async (client, action, path) =>
  JSON.parse(await client.editorRequest(JSON.stringify({ action, path })));

export async function workspaceProjects(client) {
  const root = await editor(client, 'list', '');
  const items = [];
  for (const [base, directory] of root.entries) {
    if (!directory || !['app', 'apps'].includes(base)) continue;
    const apps = await editor(client, 'list', base);
    check(apps.context === root.context);
    for (const [name, dir] of apps.entries) {
      const path = base + '/' + name;
      if (!dir && /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*\.html?$/iu.test(name))
        items.push({ path, title: name });
      if (!dir || !isProject(path + '/APP.md')) continue;
      let entry;
      try {
        entry = await editor(client, 'read', path + '/APP.md');
      } catch {
        continue;
      }
      check(entry.context === root.context);
      items.push({ path: path + '/APP.md', title: entry.content.match(/^# (.{1,100})$/m)?.[1] || name });
    }
  }
  return items;
}

export class DesignOutputError extends Error {
  constructor(key, file, partial=false) {
    super('ui.project.' + key); this.key=key; this.file=file; this.partial=partial;
  }
}
// A failed read alone does not prove a file is missing. Confirm using the
// containing directory and the same workspace context.
async function designFile(client, base, file, context) {
  if (!relative.test(file)) throw new DesignOutputError('manifestInvalid');
  const path=base+file;
  let part;
  try { part=await editor(client,'read',path); }
  catch {
    let parent;
    try { parent=await editor(client,'list',path.slice(0,path.lastIndexOf('/'))); } catch {}
    const name=path.slice(path.lastIndexOf('/')+1);
    if (Array.isArray(parent?.entries) && (context===undefined || parent.context===context) &&
        !parent.entries.some(([entry,dir])=>entry===name && !dir))
      throw new DesignOutputError(file==='APP.md'?'manifestMissing':'includeMissing',file,file!=='APP.md'||parent.entries.some(([,dir])=>!dir));
    throw new DesignOutputError('outputUnreadable');
  }
  if (context!==undefined && context!==part.context) throw new DesignOutputError('outputUnreadable');
  return part;
}
export async function readProject(client, path, diagnose=false) {
  if (!isProject(path)) throw Error();
  const base = path.slice(0, path.lastIndexOf('/') + 1);
  const read=(file,ctx)=>diagnose ? designFile(client,base,file,ctx) : editor(client,'read',base+file);
  const main = await read('APP.md');
  const files = { 'APP.md': main.content };
  try {
    const project = await assemble(main.content, async (file) => {
      const part = await read(file,main.context);
      if (part.context !== main.context) throw Error();
      files[file] = part.content;
      return part.content;
    });
    let total = 0;
    for (const { kind, value } of project.actions.values()) {
      if (kind !== 'recipe' || installedRecipe.test(value) || Object.hasOwn(files, value)) continue;
      check(Object.keys(files).length < 65);
      const part = await read(value,main.context);
      check(part.context === main.context && (total += part.content.length) <= 1048576);
      files[value] = part.content;
    }
    return { ...project, files };
  } catch (cause) {
    if (diagnose && !(cause instanceof DesignOutputError)) throw new DesignOutputError('manifestInvalid',undefined,true);
    throw cause;
  }
}

function check(value) {
  if (!value) throw Error('ui.project.invalid');
}
export async function assemble(markdown, read) {
  const files = [];
  const actions = new Map();
  let flow, blockKind;
  let block = '',
    lines = [],
    html = '',
    assets = '',
    plan = '',
    size = markdown.length;
  for (const line of markdown.split(/\r?\n/)) {
    if (block) {
      if (line.trim() !== block) {
        lines.push(line);
        continue;
      }
      const entries = JSON.parse(lines.join('\n'));
      if (blockKind === 'flow') {
        check(flow === undefined && Array.isArray(entries));
        flow = entries;
        block = '';
        lines = [];
        continue;
      }
      check(entries && typeof entries === 'object' && !Array.isArray(entries));
      for (const [key, spec] of Object.entries(entries)) {
        check(/^[\w-]{1,64}$/.test(key) && !actions.has(key) && Object.keys(spec).length === 1);
        const [[kind, value]] = Object.entries(spec);
        check(
          typeof value === 'string' &&
            (kind === 'recipe'
              ? installedRecipe.test(value) || (relative.test(value) && /\.(json|ya?ml)$/.test(value))
              : kind === 'skill'
                ? /^[a-z0-9_-]{1,64}$/.test(value)
                : kind === 'acp' && value.trim() && !/[\r\n]/.test(value)),
        );
        actions.set(key, { kind, value });
      }
      block = '';
      lines = [];
      continue;
    }
    const fence = /^(`{3}|~{3})(actions|flow)\s*$/.exec(line);
    if (fence) {
      block = fence[1];
      blockKind = fence[2];
      continue;
    }
    const include = /^\{\{include\s+([^}]+)\}\}\s*$/.exec(line);
    if (!include) {
      plan += line + '\n';
      continue;
    }
    const file = include[1].trim();
    check(relative.test(file) && file !== 'APP.md' && files.length < 32 && !files.includes(file));
    files.push(file);
  }
  check(!block && files.length);
  for (const file of files) {
    const content = await read(file);
    check(typeof content === 'string' && (size += content.length) <= 2 * 1024 * 1024);
    switch (file.split('.').pop()) {
      case 'html':
        check(!html && htmlDocument(content));
        html = content;
        break;
      case 'md':
        plan += '\n' + content;
        break;
      case 'css':
        assets += '<style>' + content.replace(/<\/style/gi, '<\\/style') + '</style>';
        break;
      case 'js':
        assets += '<script>' + content.replace(/<\/script/gi, '<\\/script') + '</script>';
        break;
      default:
        check(false);
    }
  }
  check(html);
  const source = html.replace(/(<\/body\s*>\s*)?<\/html\s*>\s*$/i, (tail) => assets + tail);
  return { plan: plan.trim(), actions, source, flow: workflow(flow, actions) };
}

export function actionCommand(path, { kind, value }, input, servers, pin) {
  if (kind === 'recipe') {
    check(installedRecipe.test(value) || isProject(path));
    check(input && typeof input === 'object' && !Array.isArray(input));
    const recipe = installedRecipe.test(value)
      ? value
      : path.slice(0, path.lastIndexOf('/') + 1) + value;
    if (pin) check(/^[a-f0-9]{64}$/.test(pin.digest));
    return '/recipe ' + recipe + (pin ? ' --sha256 ' + pin.digest + (pin.allowFileParameters ? ' --allow-file-parameters' : '') : '') + ' ' + JSON.stringify(input);
  }
  check(typeof input === 'string' && input.trim());
  if (kind === 'skill') {
    if (pin) check(/^[a-f0-9]{64}$/.test(pin.digest) && !pin.allowFileParameters);
    return '/skill ' + value + (pin ? ' --sha256 ' + pin.digest : '') + '\n' + input;
  }
  check(
    kind === 'acp' &&
      !input.trimStart().startsWith('@') &&
      servers.some((server) => server.name === value),
  );
  return delegateAddress(value) + input;
}

// The app cannot mint an authorization by passing a name, argument, or
// path from its opaque iframe. Only the host's pinned definition and the
// session's current policy epoch contribute to the grant identity.
export const bundledRecipe = ({kind, value}) => kind === 'recipe' &&
  relative.test(value) && /\.(json|ya?ml)$/.test(value);
export async function sourceDigest(text) {
  check(typeof text === 'string');
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}
export function actionGrantKey(app, runtime, action, digest) {
  const definition = app.run?.definition;
  if (runtime.remote || !runtime.approvalScope || app.test || app.trustedTemplate ||
      !app.run?.id || !isProject(definition?.path) || app.origin !== definition.path ||
      !/^[a-f0-9]{64}$/.test(definition.revision) || !/^[a-f0-9]{64}$/.test(digest) ||
      !['recipe','skill'].includes(action.kind)) return null;
  return JSON.stringify([runtime.approvalScope, app.run.id, definition.path,
    definition.revision, action.kind, action.value, digest]);
}
export function activeActionGrants(run, scope) {
  if (!run || !scope || !Array.isArray(run.progress.actionGrants)) return [];
  return run.progress.actionGrants.filter(key => {
    try {
      const [epoch,id,path,revision,kind,target,digest] = JSON.parse(key);
      return epoch === scope && id === run.id && path === run.definition.path &&
        revision === run.definition.revision && ['recipe','skill'].includes(kind) &&
        typeof target === 'string' && /^[a-f0-9]{64}$/.test(digest);
    } catch { return false; }
  });
}
// Classify only a well-formed, ordinary recipe. Alias/merge/custom-tag
// documents fail closed for automatic execution; the native pinned
// prepare path enforces the actual File restriction on the same bytes.
export function recipeFileInputs(source) {
  try {
    const doc = parseDocument(source, {uniqueKeys:true,merge:false});
    if (doc.errors.length || doc.warnings.length) return null;
    const recipe = doc.toJS({maxAliasCount:0});
    if (!recipe || Array.isArray(recipe) || typeof recipe !== 'object' || Object.hasOwn(recipe,'<<')) return null;
    if (recipe.parameters === undefined || recipe.parameters === null) return [];
    if (!Array.isArray(recipe.parameters) || !recipe.parameters.every(p => p &&
      typeof p.key === 'string' && !Object.hasOwn(p,'<<') &&
      ['file','string','number','boolean','date','select','choice'].includes(p.input_type))) return null;
    return recipe.parameters.filter(p=>p.input_type==='file').map(p=>({key:p.key,default:p.default}));
  } catch { return null; }
}
export function recipeFileParameters(source) {
  const fileInputs=recipeFileInputs(source);
  return fileInputs === null ? null : fileInputs.length > 0;
}

// Resolve shared recipe and skill targets from the host's own workspace,
// not from iframe parameters. Digest is checked again by native execution
// against the exact bytes it actually parses, closing the time-of-check gap.
export async function resolveActionPin(app, runtime, action) {
  if (!app.run || app.test || app.trustedTemplate || runtime.remote || !runtime.workspace ||
      !isProject(app.run.definition.path) || app.origin !== app.run.definition.path) return null;
  if (action.kind === 'recipe') {
    const own = bundledRecipe(action);
    const path = own ? app.origin.slice(0, app.origin.lastIndexOf('/')+1) + action.value : action.value;
    let text;
    if (own) {
      await verifyRecipe(app.client, app.run.definition, action);
      text = app.run.definition.files[action.value];
    } else if (installedRecipe.test(path)) {
      text = (await runtime.workspace({action:'read',path})).content;
    } else return null;
    const digest = await sourceDigest(text);
    const fileInputs = recipeFileInputs(text);
    const fileParameters = fileInputs === null ? null : fileInputs.length > 0;
    return {digest, own, fileParameters, fileInputs, key:actionGrantKey(app,runtime,action,digest)};
  }
  if (action.kind !== 'skill') return null;
  // The catalog uses the same precedence as native /skill, including
  // built-ins shadowing workspace names. A built-in's rendered identity is
  // hashed only for the grant key; its immutable compiled source needs no
  // command pin. Workspace skills are checked again by the native /skill.
  const catalog = await runtime.workspace({action:'capabilities'});
  const row = catalog.rows?.find(r => r.kind === 'skill' && r.name === action.value);
  if (!row) return null;
  if (row.builtin === true && row.path === 'built-in/' + action.value) {
    const preview = await runtime.workspace({action:'preview_skill',name:action.value});
    const digest = await sourceDigest(preview.prompt);
    return {digest,builtin:true,key:actionGrantKey(app,runtime,action,digest)};
  }
  if (row.path !== '.agents/skills/' + action.value + '/SKILL.md' &&
      row.path !== '.goose/skills/' + action.value + '/SKILL.md') return null;
  const {content} = await runtime.workspace({action:'read',path:row.path});
  const digest = await sourceDigest(content);
  return {digest,builtin:false,key:actionGrantKey(app,runtime,action,digest)};
}

export function autoAppAction(runtime, action, pin) {
  return !!pin?.key && ['review','auto'].includes(runtime.mode) &&
    (action.kind === 'recipe' ? pin.own && pin.fileParameters === false :
      action.kind === 'skill' && pin.builtin === true);
}

const stepKinds = new Set([
  'ui',
  'script',
  'condition',
  'skill',
  'recipe',
  'tool',
  'sub-agent',
  'acp',
  'result',
]);
export function workflow(steps, actions) {
  if (steps === undefined) return [];
  check(Array.isArray(steps) && steps.length > 0 && steps.length <= 100);
  return steps.map(({ kind, label, action, target, branches }) => {
    check(stepKinds.has(kind) && typeof label === 'string' && label.trim() && label.length <= 180);
    const ref = actions.get(action);
    if (action !== undefined) check(ref);
    if (['recipe', 'skill', 'acp'].includes(kind)) check(ref?.kind === kind);
    if (kind === 'sub-agent') check(ref);
    if (kind === 'tool') check(typeof target === 'string' && target.trim());
    if (target !== undefined) check(typeof target === 'string' && target.length <= 160);
    if (branches !== undefined) {
      check(branches && typeof branches === 'object' && !Array.isArray(branches));
      for (const [when, index] of Object.entries(branches))
        check(
          when.trim() &&
            when.length <= 100 &&
            Number.isInteger(index) &&
            index >= 1 &&
            index <= steps.length,
        );
    }
    return { kind, label, action, target: kind === 'tool' ? target : ref?.value || target, branches };
  });
}

export async function verifyRecipe(client, definition, action) {
  if (action.kind !== 'recipe' || installedRecipe.test(action.value)) return;
  const { files, path } = definition;
  check(isProject(path) && Object.hasOwn(files, action.value));
  const current = await editor(client, 'read', path.slice(0, path.lastIndexOf('/') + 1) + action.value);
  check(current.content === files[action.value]);
}
