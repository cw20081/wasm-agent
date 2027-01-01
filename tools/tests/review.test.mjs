import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { approvalChild, commandInfo, chatTitle, localAction, resultGrid, workflowReply } from '../../app/src-web/review.mjs';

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

test('recipe cards parse saved replies before and after localization', () => {
  const path = 'recipes/demo.yaml';
  const code = '```json\n{"items": 2}\n```';
  for (const header of ['Recipe 執行完成：', '流程配方執行完成：', 'Recipe finished: ']) {
    const result = header === 'Recipe finished: ' ? 'Result:' : '結果：';
    assert.deepEqual(workflowReply(header + path + '\n\n' + result + '\n' + code), {path, code});
  }
  assert.deepEqual(workflowReply(
    'Recipe failed and did not finish: ' + path + '\n\nReason: sample failure\n\nCompleted tool actions are not rolled back automatically.',
  ), {path, error:'sample failure'});
  assert.equal(workflowReply('Unrelated response'), null);
});

test('task cards keep expanded instructions and raw arguments in details', () => {
  for (const text of ['/skill campaign-role\n{"brief":"private"}', '# Loaded Skill: campaign-role (ACP)\n\nprivate']) {
    assert.deepEqual(commandInfo(text, tr), {name:tr('ui.team.title'),kind:tr('ui.cap.skill')});
  }
});

import { approvalSummary } from '../../app/src-web/review.mjs';

test('pinned commands compact raw inputs and technical previews without hiding target or risk', () => {
  const hash='a'.repeat(64);
  assert.deepEqual(commandInfo('/recipe app/x/tutor.yaml --sha256 '+hash+' --allow-file-parameters {"answer":"private"}',tr).values,{answer:'private'});
  assert.equal(commandInfo('/skill translate --sha256 '+hash+'\nprivate text',tr).prompt,'private text');
  let summary=approvalSummary('write_file','寫入指令檔 .agents/SKILL.md（6 位元組）——此內容之後會被當作 skill/recipe 指令執行，請檢查：\nsecret code',tr);
  assert.match(summary.head,/Write .agents\/SKILL.md/);
  assert(summary.notice.some(n=>n.includes('Review this content')));
  assert(!summary.head.includes('secret code'));
  assert.equal(summary.detail,'secret code');
  summary=approvalSummary('browser_action','訂單或付款｜https://shop.example｜點擊 Buy｜目的地 https://example.org\n過濾詞命中：需你審核確認，放行才執行，拒絕不執行。',tr);
  assert.match(summary.head,/Order or payment/);
  assert(summary.notice.some(n=>n.includes('https://example.org')));
  assert(summary.notice.some(n=>n.includes('requires your approval')));
  summary=approvalSummary('manage_schedule','Create scheduled recipe\nEffective scope — tools: [write_file]; write paths: [test]',tr);
  assert.equal(summary.notice.length,1);
  assert.match(summary.notice[0],/write_file/);
});

test('only a local structured approval can identify its child job', () => {
  const id = 's-' + 'a'.repeat(32);
  const presentation = {childSession: id};
  assert.equal(approvalChild({presentation}), undefined);
  assert.equal(approvalChild({backend:'local',presentation}), id);
  assert.equal(approvalChild({backend:'goose',presentation}), undefined);
  assert.equal(approvalChild({backend:'local',toolCall:{title:id,rawInput:{childSession:id}}}), undefined);
  for (const childSession of [null, [id], id+'0', 's-123', 'ROLE_ads']) {
    assert.equal(approvalChild({backend:'local',presentation:{childSession}}), undefined);
  }
});

test('direct and nested recipe denials are localized without rewriting other errors', () => {
  const denied = 'The user denied this action. Do not retry it; ask what they would like instead.';
  const zh = JSON.parse(readFileSync(new URL('../../crates/ui-i18n/locales/zh-Hant.json', import.meta.url)));
  const reply = reason => 'Recipe failed and did not finish: a.yaml\n\nReason: '+reason+'\n\nCompleted actions are not rolled back.';
  for (const text of [denied, 'JsValue(Error: '+denied, 'JsValue(Error: '+denied+')']) {
    assert.equal(workflowReply(reply(text), tr).error, 'You denied this step. It did not run.');
    assert.equal(workflowReply(reply(text), key=>zh[key]).error, '你已拒絕這個步驟，該步驟未執行。');
  }
  for (const text of ['JsValue(Error: file unavailable', denied+' More details', 'Example: '+denied]) {
    assert.equal(workflowReply(reply(text), tr).error, text);
  }
});
