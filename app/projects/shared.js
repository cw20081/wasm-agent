export const { run, present, labels, target } = window.wasmAgentApp;
export const tr = (key) => labels[key] || key;
export const get = (id) => document.getElementById(id);
export function setup(prefix) {
  const t = (name) => tr('ui.' + prefix + '.' + name);
  for (const node of document.querySelectorAll('[data-label]')) node.textContent = t(node.dataset.label);
  get('privacy').textContent = target ? t('privacy') + ' · ' + target : tr('ui.report.denied');
  get('submit').disabled = !target;
  return t;
}

// Only the fields deliberately included in these templates are resumable.
export function resumeForm(form) {
  const saved = window.wasmAgentState.load();
  for (const [name, value] of Object.entries(saved?.fields || {})) {
    const control = form.elements.namedItem(name);
    if (control) control.value = value;
  }
  form.addEventListener('input', () =>
    window.wasmAgentState.save({ fields: Object.fromEntries(new FormData(form)) }),
  );
  return saved;
}
