import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  matchRows,
  parameterNames,
  recipeFile,
  recipeCommand,
} from '../../app/src-web/capabilities.mjs';

test('recipe builder deduplicates typed placeholders, including object property names', () => {
  const file = recipeFile(' 每週 盤點 ', '{{count}} {{ count }} {{constructor}}', { count: 'number' });
  assert.equal(file.path, '.goose/recipes/每週 盤點.json');
  assert.equal(file.previous, null);
  const recipe = JSON.parse(file.content);
  assert.deepEqual(
    recipe.parameters.map((p) => p.input_type),
    ['number', 'string'],
  );
  assert.equal(recipe.parameters[0].key, 'count');
  assert.equal(recipe.parameters[1].key, 'constructor');
  assert.equal(
    recipeCommand(file.path, { count: '2' }),
    '/recipe ".goose/recipes/每週 盤點.json" {"count":"2"}',
  );
});

test('simple builder refuses script fences, unsupported syntax and path traversal', () => {
  for (const text of [
    '{{unfinished',
    '{{a+b}}',
    '{% include "file" %}',
    '   ```jAvAsCriPt extra\nreturn 1;\n```',
    Array.from({ length: 21 }, (_, i) => '{{k' + i + '}}').join(' '),
  ]) {
    assert.throws(() => parameterNames(text), /ui.cap.invalid/);
  }
  for (const name of ['.hidden', '../outside', 'a/b', 'a\\b', '{{title}}', ''])
    assert.throws(() => recipeFile(name, 'test', {}));
});

test('capability search uses localized names, source paths and plugin identifiers', () => {
  const rows = [
    { name: 'meeting-notes', title: '會議', kind: 'skill' },
    { name: 'wasm_ui_acme__add', description: '合計 金額', kind: 'tool' },
    { path: '月報.json', kind: 'recipe' },
  ];
  assert.deepEqual(matchRows(rows, '會議', 'all'), [rows[0]]);
  assert.deepEqual(matchRows(rows, 'ＡＣＭＥ 金額', 'tool'), [rows[1]]);
  assert.deepEqual(matchRows(rows, '月報', 'recipe'), [rows[2]]);
  assert.deepEqual(matchRows(rows, '會議', 'tool'), []);
});
