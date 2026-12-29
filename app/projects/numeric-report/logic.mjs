// Only literal separators cross the model boundary. The same parser runs in
// validation, the sandbox and the downloaded standalone report.
export function parseRow(line, schema) {
  const { prefix, separator, suffix, reversed } = schema;
  if (!line.startsWith(prefix) || !line.endsWith(suffix)) return;
  const body = line.slice(prefix.length, line.length - suffix.length);
  const split = reversed ? body.indexOf(separator) : body.lastIndexOf(separator);
  if (split < 0) return;
  const left = body.slice(0, split);
  const right = body.slice(split + separator.length);
  const label = reversed ? right : left;
  const value = reversed ? left : right;
  if (!label.trim() || !/^[+-]?\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value)))
    return;
  return { label, value };
}

export function validateReport(response, sample) {
  const data = JSON.parse(response.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''));
  const { label, title, unit, order } = data;
  let value = String(data.value);
  if (
    ![label, title, unit].every((s) => typeof s === 'string' && !/[\r\n]/.test(s)) ||
    !title.trim() ||
    title.length > 90 ||
    unit.length > 20 ||
    !['desc', 'asc'].includes(order)
  )
    throw Error();
  const start = sample.indexOf(label);
  // Models can drop the decimal point. Never use a reconstructed number as data.
  const candidates = [...sample.matchAll(/[+-]?\d+(?:\.\d+)?/g)].filter(
    (m) =>
      (m.index >= start + label.length || m.index + m[0].length <= start) &&
      (m[0] === value || m[0].replace('.', '') === value),
  );
  if (candidates.length !== 1) throw Error();
  const number = candidates[0].index;
  value = candidates[0][0];
  if (start < 0 || number < 0 || sample.lastIndexOf(label) !== start) throw Error();
  const reversed = number < start;
  const prefix = sample.slice(0, Math.min(start, number));
  const separator = reversed
    ? sample.slice(number + value.length, start)
    : sample.slice(start + label.length, number);
  const suffix = sample.slice(reversed ? start + label.length : number + value.length);
  if (!separator || (unit && ![prefix, separator, suffix].some((x) => x.includes(unit))))
    throw Error();
  const schema = { prefix, separator, suffix, reversed, title, unit, order };
  const row = parseRow(sample, schema);
  if (row?.label !== label || row.value !== value) throw Error();
  return schema;
}

export async function designReport(task, sample, ask) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const prompt = { task, sample };
    if (attempt)
      prompt.correction =
        'Previous mapping did not round-trip. Use exact substrings of sample for label and value. Include every word of the item name. Return title, label, value, unit and order (asc or desc) as JSON strings.';
    const response = await ask(JSON.stringify(prompt), attempt);
    try {
      return validateReport(response, sample);
    } catch {
      /* never evaluate model text */
    }
  }
  throw Error('ui.report.invalid');
}

function runReport(schema, parse) {
  const get = (id) => document.getElementById(id);
  const log = get('log'),
    min = get('min'),
    search = get('search'),
    sort = get('sort');
  const state = window.wasmAgentState?.load() || {};
  log.value = state.log ?? '';
  min.value = state.min ?? '';
  search.value = state.search ?? '';
  sort.value = state.order ?? schema.order;
  let rows = [];
  function render() {
    const query = search.value.toLowerCase();
    const filtered = rows.filter(
      (r) =>
        (min.value === '' || Number(r.value) >= Number(min.value)) &&
        r.label.toLowerCase().includes(query),
    );
    if (sort.value === 'asc') filtered.sort((a, b) => Number(a.value) - Number(b.value));
    get('shown').textContent = filtered.length;
    const body = get('rows');
    body.replaceChildren();
    for (const item of filtered) {
      const row = body.insertRow();
      row.insertCell().textContent = item.label;
      row.insertCell().textContent = item.value;
    }
    get('empty').hidden = filtered.length > 0;
    try {
      window.wasmAgentState?.save({
        log: log.value,
        min: min.value,
        search: search.value,
        order: sort.value,
      });
      get('large').hidden = true;
    } catch {
      get('large').hidden = false;
    }
  }
  function read() {
    const lines = log.value.split(/\r?\n/).filter((line) => line.trim());
    rows = lines
      .map((line) => parse(line, schema))
      .filter(Boolean)
      .sort((a, b) => Number(b.value) - Number(a.value));
    get('total').textContent = rows.length;
    get('ignored').textContent = lines.length - rows.length;
    render();
  }
  log.oninput = read;
  min.oninput = search.oninput = sort.onchange = render;
  read();
}

export function reportPage(schema, tr) {
  const safe = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const t = (k) => safe(tr('ui.report.' + k));
  const metric = safe(schema.unit) || t('value');
  const title = safe(schema.title);
  const config = JSON.stringify(schema).replaceAll('<', '\\u003c');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>
*{box-sizing:border-box}body{background:#101928;color:#eef6ff;font:16px/1.55 system-ui;margin:auto;max-width:1100px;padding:clamp(14px,3vw,40px)}
h1{font-size:clamp(22px,4vw,32px);margin:0 0 12px}label,small,th{color:#b3c9e1}textarea,input,select{display:block;color:inherit;background:#18273d;border:1px solid #48617d;border-radius:9px;font:inherit;padding:8px;width:100%}
textarea{resize:vertical;font:14px/1.5 monospace}section,header{display:flex;flex-wrap:wrap;gap:14px;margin:16px 0}section label{flex:1 1 150px}header span{padding:8px 14px;background:#20344b;border-radius:10px}b{color:#78f1cf;font-size:20px}
table{width:100%;border-collapse:collapse}td,th{text-align:left;border-bottom:1px solid #304763;padding:9px;overflow-wrap:anywhere}td:last-child,th:last-child{width:30%;text-align:right;font-variant-numeric:tabular-nums;color:#78f1cf}th{position:sticky;top:0;background:#101928}tr:hover{background:#223656}#large{color:#ffcd89}
</style></head><body><h1>${title}</h1>
<label>${t('paste')}<textarea id="log" rows="3"></textarea></label>
<header><span>${t('total')} <b id="total"></b></span><span>${t('shown')} <b id="shown"></b></span><span>${t('ignored')} <b id="ignored"></b></span></header>
<section><label>${t('search')}<input id="search" type="search"></label><label>${t('min')} · ${metric}<input id="min" type="number" step="any"></label><label>${t('order')}<select id="sort"><option value="desc">${t('desc')}</option><option value="asc">${t('asc')}</option></select></label></section>
<p hidden id="large">${t('large')}</p><table><thead><tr><th>${t('name')}</th><th>${metric}</th></tr></thead><tbody id="rows"></tbody></table><p id="empty">${t('empty')}</p>
<script>(${runReport.toString()})(${config},${parseRow.toString()})</script></body></html>`;
}
