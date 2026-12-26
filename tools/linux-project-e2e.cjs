// Exercises the production tool bridge. The oracle runs outside the guest.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

module.exports = async function project({ invoke, job, seed, file, manifest }) {
  let steps = 0;
  const run = async (command, expected = 0, stdin = '') => {
    const result = await invoke('js_exec', { command, stdin });
    console.log('step', ++steps, command.slice(0, 48), result.exitCode);
    assert.equal(result.exitCode, expected, result.stderr.slice(-500));
    return result.stdout.trim();
  };
  const transfer = (method, name, path = name) =>
    invoke('wasm_ui_plugin__' + method, { id: manifest.id, name, path });
  const modern = !!manifest.workspaceMethods.js_jobs;
  const start = async (command) =>
    (await invoke('js_start', { command, stdin: '' })).id;
  const finish = async (id) => {
    let count = 0,
      bytes = 0,
      r;
    do {
      assert(++count <= 60);
      r = await invoke('js_job', { id, action: modern ? 'wait' : 'poll' });
      bytes += Buffer.byteLength(JSON.stringify(r));
    } while (r.state === 'running');
    assert.equal(r.exitCode, 0, r.stderr.slice(-500));
    console.log('completed', r.stdout.slice(-16).trim(), { count, bytes });
    return r;
  };
  const id = await start('yes line | head -2000; sleep 16; echo done');
  if (modern) assert((await invoke('js_jobs')).some((x) => x.id === id));
  assert.match((await finish(id)).stdout, /done\n$/);
  console.log('PASS wait', modern);
  const git = await job(
    'git --version || (sudo -n apt-get -o Acquire::Retries=2 update && sudo -n apt-get -y --no-install-recommends install git)',
  );
  assert.equal(git.exitCode, 0, git.stderr.slice(-500));
  await run(
    'set -e; mkdir /tmp/project; cd /tmp/project; git init -q -b main; git config user.name Test; git config user.email test@example.invalid; git --version',
  );
  const sh = (cmd, ...args) => run('cd /tmp/project && ' + cmd, ...args);
  await sh(
    'cat >spec.md',
    0,
    'Deduplicate by transaction ID, use signed cents, report totals per customer.\n',
  );
  await sh(
    'cat >test.sh',
    0,
    `set -eu
out=$(printf '1 B 5\\n2 A 8\\n1 B 5\\n3 B -3\\n' | sh totals.sh)
test "$out" = "$(printf 'A 8\\nB 2')"
`,
  );
  await sh("echo 'cat' >totals.sh && git add . && git commit -qm spec");
  await sh('sh test.sh', 1);
  await sh(
    'git worktree add -q -b feature ../feature && git worktree add -q -b docs ../docs',
  );
  await run(
    'cat >/tmp/feature/totals.sh',
    0,
    `awk 'NF==3 && !seen[$1]++ {s[$2]+=$3} END {for(k in s)print k,s[k]}' | sort\n`,
  );
  const builds = [];
  for (const cmd of [
    'cd /tmp/feature && sh test.sh && git commit -qam implement',
    'cd /tmp/docs && echo "Run sh test.sh" >README && git add README && git commit -qm instructions',
  ])
    builds.push(await start(cmd));
  for (const build of builds) await finish(build);
  await sh(
    'git merge -q --no-edit feature && git merge -q --no-edit docs && sh test.sh',
  );
  assert.equal(await sh('git status --porcelain'), '');
  assert.equal(await sh('git rev-list --count HEAD'), '4');
  console.log('PASS git worktrees, red-green, merge');
  const rows = [],
    totals = new Map();
  for (let i = 1; i <= 20000; i++) {
    const key = 'C' + (i % 41),
      n = (i % 233) - 57;
    totals.set(key, (totals.get(key) || 0) + n);
    rows.push([i, key, n].join(' '));
    if (i % 7 === 0) rows.push(rows.at(-1));
  }
  const input = Buffer.from(rows.join('\n') + '\n');
  await seed('input.txt', input);
  await transfer('send_file', 'input.txt');
  assert.equal(
    (await run('sha256sum /mnt/exchange/input.txt')).split(' ')[0],
    hash(input),
  );
  await sh('sh totals.sh </mnt/exchange/input.txt >/mnt/exchange/report.txt');
  await transfer('receive_file', 'report.txt');
  assert.equal(
    (await file('report.txt')).toString(),
    [...totals]
      .map((x) => x.join(' '))
      .sort()
      .join('\n') + '\n',
  );
  console.log('PASS reconciliation', rows.length, totals.size);
  await sh(
    'git bundle create /mnt/exchange/project.bundle --all && git bundle verify /mnt/exchange/project.bundle',
  );
  await transfer('receive_file', 'project.bundle');
  const digest = hash(await file('project.bundle'));
  await transfer('send_file', 'restored.bundle', 'project.bundle');
  assert.equal(
    (await run('sha256sum /mnt/exchange/restored.bundle')).split(' ')[0],
    digest,
  );
  await run(
    'git clone -q /mnt/exchange/restored.bundle /tmp/restored && cd /tmp/restored && sh test.sh',
  );
  assert.equal(
    await run('cd /tmp/restored && git rev-parse HEAD'),
    await sh('git rev-parse HEAD'),
  );
  console.log('PASS Git bundle restore and clean retest', steps);
};
