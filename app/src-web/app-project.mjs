import { htmlDocument } from './preview.mjs';
import { delegateAddress } from './acp-mention.mjs';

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

export async function readProject(client, path) {
  if (!isProject(path)) throw Error();
  const base = path.slice(0, path.lastIndexOf('/') + 1);
  const main = await editor(client, 'read', path);
  const files = { 'APP.md': main.content };
  const project = await assemble(main.content, async (file) => {
    const part = await editor(client, 'read', base + file);
    if (part.context !== main.context) throw Error();
    files[file] = part.content;
    return part.content;
  });
  let total = 0;
  for (const { kind, value } of project.actions.values()) {
    if (kind !== 'recipe' || installedRecipe.test(value) || Object.hasOwn(files, value)) continue;
    check(Object.keys(files).length < 65);
    const part = await editor(client, 'read', base + value);
    check(part.context === main.context && (total += part.content.length) <= 1048576);
    files[value] = part.content;
  }
  return { ...project, files };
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

export function actionCommand(path, { kind, value }, input, servers) {
  if (kind === 'recipe') {
    check(installedRecipe.test(value) || isProject(path));
    check(input && typeof input === 'object' && !Array.isArray(input));
    const recipe = installedRecipe.test(value)
      ? value
      : path.slice(0, path.lastIndexOf('/') + 1) + value;
    return '/recipe ' + recipe + ' ' + JSON.stringify(input);
  }
  check(typeof input === 'string' && input.trim());
  if (kind === 'skill') return '/skill ' + value + '\n' + input;
  check(
    kind === 'acp' &&
      !input.trimStart().startsWith('@') &&
      servers.some((server) => server.name === value),
  );
  return delegateAddress(value) + input;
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
