const test = require('node:test');
const assert = require('node:assert/strict');
const newer = require('../firefox-sign-version.cjs');

test('only increased companion versions trigger AMO signing', () => {
  assert.equal(newer('0.7.11', '0.7.11'), false);
  assert.equal(newer('0.7.11', '0.7.12'), true);
  assert.equal(newer('0.7.9', '0.7.10'), true);
  assert.equal(newer('0.7.11', '0.8.0'), true);
  assert.equal(newer('0.7.11', '1.0.0'), true);
  assert.equal(newer('0.7.11', '0.6.99'), false);
  assert.throws(() => newer('0.7.11', 'invalid'));
});
