import test from 'node:test';
import assert from 'node:assert/strict';
import { actionCommand, assemble, readProject } from '../../app/src-web/app-project.mjs';
import { appPaths } from '../../app/src-web/preview.mjs';

test('project includes stay inside one workspace folder and cannot load unrelated files', async () => {
  const read = () => assert.fail('unexpected read');
  for (const path of [
    '../private.html',
    '/workspace/apps/x/index.html',
    'x/../a.js',
    'https://a.invalid/a.js',
    'dir\\file.html',
    '../secrets.md',
    '%2e%2e/foo.html',
    'APP.md',
  ]) {
    await assert.rejects(assemble('{{include ' + path + '}}', read));
  }
  await assert.rejects(readProject({ editorRequest: read }, 'apps/../APP.md'));
  await assert.rejects(
    readProject(
      {
        editorRequest: async (raw) => {
          const entry = JSON.parse(raw).path.endsWith('APP.md');
          return JSON.stringify({
            context: entry ? 'old' : 'new',
            content: entry ? '{{include index.html}}' : '<html></html>',
          });
        },
      },
      'apps/test/APP.md',
    ),
  );
});
test('action declarations reject ambiguous steps and paths outside the project', async () => {
  for (const spec of [
    { skill: 'x', recipe: 'a.yaml' },
    { recipe: '../../test.yaml' },
    { tool: 'write_file' },
    { skill: 'abc\n/model abc' },
    { acp: 'one\ntwo' },
    { recipe: 'test.js' },
  ]) {
    const text = '~~~actions\n' + JSON.stringify({ run: spec }) + '\n~~~\n{{include index.html}}';
    await assert.rejects(assemble(text, async () => '<html></html>'));
  }
});
test('project cards only recognize the project entry, and actions cannot add recipients', async () => {
  const path = 'apps/qa/APP.md';
  assert.deepEqual(
    appPaths(
      [
        ['code', path],
        ['code', 'apps/qa/private.md'],
        ['code', 'apps/../APP.md'],
      ],
      [],
    ),
    [path],
  );
  const acp = { kind: 'acp', value: 'Code review' };
  assert.throws(() => actionCommand(path, acp, '@other forward', [{ name: acp.value }]));
  assert.throws(() => actionCommand(path, acp, 'review', []));
  assert.equal(actionCommand(path, acp, 'review', [{ name: acp.value }]), '@"Code review" review');
});

test('standalone copies cannot borrow a recipe from an arbitrary workspace folder', () => {
  assert.throws(() => actionCommand(undefined, { kind: 'recipe', value: 'process.yaml' }, {}, []));
  assert.equal(
    actionCommand(undefined, { kind: 'recipe', value: '.goose/recipes/process.yaml' }, {}, []),
    '/recipe .goose/recipes/process.yaml {}',
  );
  assert.equal(
    actionCommand(undefined, { kind: 'skill', value: 'delegation' }, 'Review', []),
    '/skill delegation\nReview',
  );
});

test('app checkpoints reject malformed and oversized data and preserve JSON', async () => {
  const { decodeState } = await import('../../app/src-web/app-shelf.mjs');
  const progress = { custom: JSON.stringify({ stage: 3, done: ['A', 'B'] }) };
  assert.deepEqual(decodeState(JSON.stringify(progress)), progress);
  assert.equal(decodeState('{"fields":[]}'), null);
  for (const bad of [
    null,
    '{}',
    '{"custom":"!"}',
    JSON.stringify({ custom: JSON.stringify('字'.repeat(30000)) }),
  ]) {
    assert.throws(() => decodeState(bad));
  }
});
