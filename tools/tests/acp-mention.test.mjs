import {test} from 'node:test';
import assert from 'node:assert/strict';
import {matchingDelegates, delegateAddress} from '../../app/src-web/acp-mention.mjs';

const servers = [{name:'Codex'}, {name:'Claude Code'}, {name:'代理 "A"'}];

test('complete leading ACP prefixes without changing the catalog', () => {
  assert.deepEqual(matchingDelegates('@', servers), servers);
  assert.deepEqual(matchingDelegates('@cLaUDe C', servers), [servers[1]]);
  assert.deepEqual(matchingDelegates('@代理', servers), [servers[2]]);
  assert.deepEqual(matchingDelegates('@', []), []);
});

test('never complete email addresses, quoted selections or task text', () => {
  for (const text of ['user@Codex', '@Codex\n', '@unknown', 'ask @Claude', '@"Codex" review']) {
    assert.deepEqual(matchingDelegates(text, servers), []);
  }
});

test('address round-trips the exact server name, even with delimiters', () => {
  for (const name of [...servers.map(s => s.name), 'A\\B']) {
    const address = delegateAddress(name);
    assert.equal(JSON.parse(address.slice(1)), name);
    assert.equal(address.at(-1), ' ');
    assert.deepEqual(matchingDelegates(address, servers), []);
  }
});
