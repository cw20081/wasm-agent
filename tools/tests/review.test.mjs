import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { commandInfo, chatTitle, localAction, resultGrid } from '../../app/src-web/review.mjs';

const en = JSON.parse(readFileSync(new URL('../../crates/ui-i18n/locales/en.json', import.meta.url)));
const tr = (key, args) => en[key].replace(/{(\w+)}/g, (_, name) => args[name]);

test('only valid generated commands are compacted, including a path with spaces', () => {
  const text = '/recipe ".goose/recipes/invoice review.json" {"amount":0}';
  assert.equal(commandInfo(text, tr).name, 'invoice review.json');
  assert.equal(chatTitle(text), 'invoice review');
  assert.equal(commandInfo('/recipe "oops.json" [42]', tr), null);
  assert.equal(commandInfo('explain /recipe "oops.json"', tr), null);
  assert.equal(
    commandInfo('Recipe: Review\nSource: x.yaml\n\n\n\nCheck\namount', tr).prompt,
    'Check\namount',
  );
});

test('localized approvals keep the actual target and risky instruction preview visible', () => {
  const content = '修改 notes.txt\nSave a long-term memory: not a UI label';
  const text =
    '寫入指令檔 .agents/SKILL.md（55 位元組）——此內容之後會被當作 skill/recipe 指令執行，請檢查：\n' +
    content;
  const result = localAction('write_file', text, tr);
  assert.match(result, /Write .agents\/SKILL.md · 55 bytes/);
  assert.match(result, /Review this content/);
  assert(result.endsWith(content));
  assert.equal(localAction('other', text, tr), text);
});

test('browser risk, page and destination survive translation', () => {
  const action =
    '訂單或付款｜https://example.org｜點擊 Buy｜目的地 https://shop.example\n過濾詞命中：需你審核確認，放行才執行，拒絕不執行。';
  const result = localAction('browser_action', action, tr);
  assert.match(result, /Order or payment · https:\/\/example.org · Click Buy/);
  assert.match(result, /Destination · https:\/\/shop.example/);
  assert.match(result, /requires your approval/);
});

test('result tables preserve false, zero and null and fall back for unequal columns', () => {
  const data = {
    count: 2,
    rows: [
      { n: 0, ok: false },
      { n: 1, ok: null },
    ],
  };
  const grid = resultGrid(JSON.stringify(data));
  assert.deepEqual(grid.rows, data.rows);
  assert.deepEqual(grid.fields, [['count', 2]]);
  assert.equal(resultGrid('[{"n":1},{"m":2}]'), null);
  assert.equal(resultGrid('[{"n":{"more":true}}]'), null);
  assert.equal(resultGrid('42'), null);
});
