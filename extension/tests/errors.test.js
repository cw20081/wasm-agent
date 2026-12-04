import {test} from 'node:test';
import assert from 'node:assert/strict';
import {httpError} from '../errors.js';

test('retry status and Retry-After survive without exposing credentials', async () => {
  const error = await httpError(new Response('{"error":{"message":"SECRET"}}',{status:429,headers:{'retry-after':'3'}}),'responses',['SECRET']);
  assert.equal(error.status,429); assert.equal(error.retry_after_ms,3000);
  assert.equal(error.message.includes('SECRET'),false);
});

test('400 exposes the rejected parameter while removing credential and URL values', async () => {
  const response = new Response(JSON.stringify({error: {code: 'unsupported_parameter', param: 'input[0].role',
    message: 'Rejected ACCESS-SECRET REFRESH-SECRET Bearer leaked-token https://callback.test/?code=secret'}}),
  {status: 400, headers: {'content-type': 'application/json'}});
  const error = await httpError(response, 'Responses 推論', ['ACCESS-SECRET', 'REFRESH-SECRET']);
  assert.match(error.message, /Responses 推論 HTTP 400/);
  assert.match(error.message, /unsupported_parameter/);
  assert.match(error.message, /input\[0\]\.role/);
  for (const value of ['ACCESS-SECRET', 'REFRESH-SECRET', 'leaked-token', 'code=secret']) {
    assert.equal(error.message.includes(value), false);
  }
});

test('HTML and oversized error responses never surface raw content', async () => {
  const html = await httpError(new Response('sensitive html', {status: 400}), '交換授權 token');
  assert.equal(html.message, 'ChatGPT 交換授權 token HTTP 400');
  const huge = await httpError(new Response(JSON.stringify({error: {message: 'secret'.repeat(4000)}}),
    {status: 400, headers: {'content-type': 'application/json'}}), '模型查詢');
  assert.equal(huge.message, 'ChatGPT 模型查詢 HTTP 400');
});

test('direct-route detail works without a JSON content-type and preserves request id', async () => {
  const response = new Response(JSON.stringify({detail: 'Unsupported parameter: tools'}),
    {status: 400, headers: {'content-type': 'text/plain', 'x-request-id': 'req_test123'}});
  const error = await httpError(response, 'Responses 推論');
  assert.match(error.message, /Unsupported parameter: tools/);
  assert.match(error.message, /request_id=req_test123/);
});

test('validation arrays show location and message without echoing input data', async () => {
  const response = new Response(JSON.stringify({detail: [{loc: ['body', 'input', 0],
    msg: 'Invalid role', input: {secret: 'DO-NOT-ECHO'}}]}), {status: 400});
  const error = await httpError(response, 'Responses 推論');
  assert.match(error.message, /body.input.0: Invalid role/);
  assert.equal(error.message.includes('DO-NOT-ECHO'), false);
});
