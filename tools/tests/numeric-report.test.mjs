import test from 'node:test';
import assert from 'node:assert/strict';
import {
  designReport,
  parseRow,
  reportPage,
  validateReport,
} from '../../app/projects/numeric-report/logic.mjs';

const sample = '✔ request 2 (worker) (1.717601ms)';
const response = (extra = {}) =>
  JSON.stringify({
    title: 'Latency',
    label: 'request 2 (worker)',
    unit: 'ms',
    value: '1.717601',
    order: 'desc',
    ...extra,
  });

test('numeric report preserves source precision when the model drops a decimal point', () => {
  const schema = validateReport(response({ value: 1717601 }), sample);
  assert.deepEqual(parseRow(sample, schema), { label: 'request 2 (worker)', value: '1.717601' });
  assert.deepEqual(parseRow('✔ text (nested) <b> (12.040ms)', schema), {
    label: 'text (nested) <b>',
    value: '12.040',
  });
  for (const line of ['✘ failure (1ms)', 'ℹ tests 10', '✔ name (1s)', '✔ name (1e3ms)'])
    assert.equal(parseRow(line, schema), undefined);
});

test('numeric report also supports measurement-first formats and literal delimiters', () => {
  const schema = validateReport(
    response({ label: 'New York', value: '-12', unit: '°C', order: 'asc' }),
    '-12°C | New York',
  );
  assert.deepEqual(parseRow('23.5°C | Taipei | East', schema), {
    label: 'Taipei | East',
    value: '23.5',
  });
  assert.equal(schema.order, 'asc');
});

test('ambiguous or invented mappings fail closed and correction attempts are bounded', async () => {
  for (const bad of [
    response({ value: '7' }),
    response({ unit: 'kg' }),
    response({ label: 'another' }),
    'invalid',
  ])
    assert.throws(() => validateReport(bad, sample));
  let attempts = 0;
  await assert.rejects(
    designReport('task', sample, async () => {
      attempts++;
      return '{}';
    }),
    /ui.report.invalid/,
  );
  assert.equal(attempts, 3);
  const schema = await designReport('task', sample, async (prompt) =>
    JSON.parse(prompt).correction ? response() : 'invalid',
  );
  assert.equal(schema.title, 'Latency');
});

test('model and sample markup cannot introduce scripts in the standalone document', () => {
  const attack = '</script><script>alert(1)</script>';
  const schema = validateReport(response({ title: attack }), attack + sample);
  const page = reportPage(schema, (key) => key);
  assert(!page.includes(attack));
  assert.equal(page.match(/<script>/g).length, 1);
  assert(!page.includes('request 2 (worker)'));
});
