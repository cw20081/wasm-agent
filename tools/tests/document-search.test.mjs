import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collect, rank } from '../../app/src-web/document-search.js';

const doc = (name, text) => new File([text], name);

test('CJK retrieval, line anchors and distinct private paragraphs', async () => {
  const data = await collect([
    doc('guide.md', '機密薪資資料\r\n\r\n退貨期限為十四天。\r\n需附發票。'),
    doc('a.md', '運送說明'),
  ]);
  const hits = rank(data.chunks, '退貨期限？');
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0], { name: 'guide.md', line: 3, text: '退貨期限為十四天。\n需附發票。' });
  assert.deepEqual(rank(data.chunks, '缺席'), []);
});

test('mixed Han text and identifiers can be found independently without whitespace', async () => {
  const { chunks } = await collect([doc('guide.md', 'VPN連線逾時請參閱SSO_42設定。')]);
  for (const query of ['vpn', '連線逾時', 'SSO_42', '設定']) {
    assert.deepEqual(rank(chunks, query), chunks, query);
  }
  assert.deepEqual(rank(chunks, 'SSO_43'), []);
});

test('folder selection excludes sensitive filenames, dependencies, binary data and invalid text', async () => {
  const files = [
    doc('.env.txt', 'x'),
    doc('credentials.json', 'x'),
    doc('bad.txt', '\x00'),
    doc('bad.md', new Uint8Array([255])),
    doc('secret.yaml', 'x'),
    doc('a.txt', 'x'),
  ];
  Object.defineProperty(files.at(-1), 'webkitRelativePath', { value: 'proj/node_modules/a.txt' });
  const { skipped, chunks } = await collect(files);
  assert.equal(skipped, 6);
  assert.deepEqual(chunks, []);
  await assert.rejects(collect(Array(201).fill(doc('a.md', 'a'))), /limit/);
  await assert.rejects(collect([doc('a.txt', 'x'.repeat(8 * 1024 * 1024 + 1))]), /limit/);
});

test('bounded retrieval preserves Unicode and ranks specific matches first', async () => {
  const line = 'a'.repeat(799) + '😀more notes';
  const { chunks } = await collect([
    doc('long.txt', line),
    doc('a.md', 'word\n\n'.repeat(100) + 'word specific'),
  ]);
  assert.equal(chunks[0].text + chunks[1].text, line);
  const hits = rank(chunks, 'WORD specific');
  assert.equal(hits.length, 12);
  assert.equal(hits[0].text, 'word specific');
});
