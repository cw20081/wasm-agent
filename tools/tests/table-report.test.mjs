import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readTable, summarize, amount } from '../../app/src-web/table-report.mjs';

test('quoted fields, embedded line breaks, Excel tabs and exact decimals', () => {
  for (const sep of [',', ';', '\t']) {
    const table = readTable(
      ['team;amount;note', '"a;b";-0.012345;"two\r\nlines"', '"a;b";0.2;"ok"']
        .join('\r\n')
        .replaceAll(';', sep),
    );
    assert.equal(table.rows[0][2], 'two\r\nlines');
    const report = summarize(table, 0, 1);
    assert.equal(amount(report.total), '0.187655');
    assert.equal(amount(report.top[0][1]), '0.187655');
    assert.equal(amount(summarize(table, 0, -1).total), '2');
  }
});

test('no silent partial sums or approximate values', () => {
  const table = readTable('area,x,y,z\na,2,3,5.3333333\nb,,oops,0');
  assert.deepEqual(table.numeric, []);
  assert.equal(table.metric, -1);
  assert.throws(() => readTable('x,x\n1,2'), /headers/);
  assert.throws(() => readTable('a,b\n1,2\n3,4,5'), /invalid/);
  assert.throws(() => readTable('a,b\n"1,2'), /invalid/);
  assert.throws(() => readTable('a,b\n' + '1,2\n'.repeat(10001)), /size/);
});

test('ranking limits disclosed labels while keeping the grand total', () => {
  const table = readTable(
    'name,value\n' + Array.from({ length: 14 }, (_, i) => 'row' + i + ',' + (i - 2)).join('\n'),
  );
  const report = summarize(table, 0, 1);
  assert.equal(amount(report.total), '63');
  assert.equal(report.count, 14);
  assert.equal(report.top.length, 12);
  assert.equal(report.top[0][0], 'row13');
});
