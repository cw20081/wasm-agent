import Papa from 'papaparse';

export const maxBytes = 1024 * 1024;
const decimal = /^[+-]?\d{1,15}(?:\.\d{1,6})?$/;

// Use fixed point so a displayed total and the agent's copy always agree.
function units(text) {
  const [whole, fraction = ''] = text.replace(/^[+-]/, '').split('.');
  return (text.startsWith('-') ? -1n : 1n) * BigInt(whole + fraction.padEnd(6, '0'));
}

export function amount(value) {
  const digits = (value < 0n ? -value : value).toString().padStart(7, '0');
  return (
    (value < 0n ? '-' : '') +
    digits.slice(0, -6) +
    ('.' + digits.slice(-6)).replace(/0+$/, '').replace(/\.$/, '')
  );
}

export function readTable(text) {
  if (text.length > maxBytes || new TextEncoder().encode(text).length > maxBytes)
    throw Error('ui.table.size');
  const { data, errors } = Papa.parse(text, {
    skipEmptyLines: true,
    delimitersToGuess: [',', '\t', ';'],
    preview: 10002,
  });
  const [headers = [], ...rows] = data;
  if (rows.length > 10000 || headers.length > 64) throw Error('ui.table.size');
  if (
    errors.length ||
    !rows.length ||
    headers.length < 2 ||
    rows.some((row) => row.length !== headers.length)
  )
    throw Error('ui.table.invalid');
  const names = headers.map((name) => name.trim());
  if (names.some((name) => !name || name.length > 100) || new Set(names).size !== names.length)
    throw Error('ui.table.headers');
  const columns = names.map((_, i) => i);
  const numeric = columns.filter((i) => rows.every((row) => decimal.test(row[i].trim())));
  const groups = columns.filter((i) => rows.every((row) => row[i].trim() && row[i].length <= 100));
  if (!groups.length) throw Error('ui.table.groups');
  const group = groups.find((i) => !numeric.includes(i)) ?? groups[0];
  const metric = numeric.find((i) => i !== group) ?? -1;
  return { names, rows, numeric, groups, group, metric };
}

export function summarize({ rows }, group, metric) {
  const buckets = new Map();
  let total = 0n;
  for (const row of rows) {
    const label = row[group];
    const value = metric === -1 ? 1000000n : units(row[metric].trim());
    total += value;
    buckets.set(label, (buckets.get(label) ?? 0n) + value);
  }
  const entries = [...buckets].sort(([, a], [, b]) => (a === b ? 0 : a > b ? -1 : 1));
  return { total, count: entries.length, top: entries.slice(0, 12) };
}

// Keep message rendering bounded. Parse the full input only on explicit open.
export function isTableCandidate(text) {
  if (text.length > maxBytes) return false;
  const [header, row] = text.slice(0, 4096).split('\n', 2);
  if (!row) return false;
  return [',', '\t', ';'].some((separator) => {
    const names = header.trim().split(separator);
    return (
      names.length > 1 && names.every((name) => name.trim()) && row.split(separator).length === names.length
    );
  });
}
