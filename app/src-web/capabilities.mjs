// Only plain variables are created here. Existing, richer Goose templates
// still go through the native renderer and existing settings editor.
export function parameterNames(text) {
  const keys = new Set();
  const remainder = text.replace(/{{\s*([A-Za-z][A-Za-z0-9_]{0,47})\s*}}/g, (_, key) => {
    keys.add(key);
    return '';
  });
  if (/{{|}}|{%|{#|^\s*```(?:js|javascript)(?:\s|$)/im.test(remainder) || keys.size > 20)
    throw Error('ui.cap.invalid');
  return [...keys];
}

export function recipeFile(title, text, types) {
  const name = title.trim();
  if (!name || /[\\/\x00-\x1f{}]/.test(name) || name.startsWith('.') || !text.trim())
    throw Error('ui.cap.invalid');
  const parameters = parameterNames(text).map((key) => ({
    key,
    input_type: Object.hasOwn(types, key) ? types[key] : 'string',
    requirement: 'required',
    description: key,
  }));
  return {
    action: 'write',
    path: '.goose/recipes/' + name + '.json',
    previous: null,
    content: JSON.stringify({ title: name, description: name, prompt: text, parameters }, null, 2),
  };
}

export function matchRows(rows, query, kind) {
  const normalize = (value) => value.normalize('NFKC').toLowerCase();
  const words = normalize(query).trim().split(/\s+/);
  return rows.filter((row) => {
    if (kind !== 'all' && row.kind !== kind) return false;
    const text = normalize(
      [row.title, row.name, row.description, row.original, row.path, row.group].join(' '),
    );
    return words.every((word) => text.includes(word));
  });
}

export function recipeCommand(path, values) {
  return '/recipe ' + JSON.stringify(path) + ' ' + JSON.stringify(values);
}

// Convenience format for new files only. Rust validates workspace paths,
// the frontmatter and the expected previous content on every write.
export function skillFile(name, description, instructions) {
  name = name.trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || !description.trim() || !instructions.trim())
    throw Error('ui.cap.skillInvalid');
  // Quoted YAML scalars keep names like "true" and descriptions with
  // punctuation from being interpreted as booleans or extra metadata.
  const content = [
    '---', 'name: ' + JSON.stringify(name), 'description: ' + JSON.stringify(description.trim()),
    '---', instructions, '',
  ].join('\n');
  return { action: 'write', path: '.agents/skills/' + name + '/SKILL.md', previous: null, content };
}
