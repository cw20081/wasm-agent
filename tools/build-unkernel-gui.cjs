const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const folder = path.join(__dirname, '../examples/unkernel-workspace');
const read = (name) => fs.readFileSync(path.join(folder, name), 'utf8');
for (const variant of [
  '',
  'base',
  'guest-http',
  'tailscale-base',
  'tailscale',
]) {
  const filename = 'manifest' + (variant ? '.' + variant : '') + '.json';
  const manifest = JSON.parse(read(filename));
  function embed(path, source) {
    const asset = {
      path,
      sha256: createHash('sha256').update(source).digest('hex'),
      base64: Buffer.from(source).toString('base64'),
    };
    const existing = manifest.workspaceAssets.find((a) => a.path === path);
    if (existing) Object.assign(existing, asset);
    else manifest.workspaceAssets.push(asset);
  }
  const gui = !['', 'base'].includes(variant);
  let view = read('terminal.html');
  if (gui) {
    const html = view
      .replace('const {createKernel,', 'const {domCodeToLinux,createKernel,')
      .replace(
        'activeVm=vm;',
        () => `activeVm=vm;
  const {attachGuestDisplay}=await import('./gui.mjs');
  if (!validating && options.display) attachGuestDisplay(vm,domCodeToLinux);`,
      );
    assert(
      html.includes('const {domCodeToLinux,createKernel,') &&
        html.includes('attachGuestDisplay(vm'),
    );
    view = html;
    embed('gui.mjs', read('gui.js'));
    Object.assign(manifest, { canvas: true, canvasSelector: '#guest-display' });
    manifest.workspaceLaunchDefaults.display = { width: 800, height: 600 };
  }
  embed(manifest.view, view);
  embed('jobs.mjs', read('jobs.js'));
  embed('workspace.mjs', read('workspace.js'));
  const trust = variant.startsWith('tailscale')
    ? ''
    : ' For clients with private CA stores on Debian MITM, use /etc/ssl/certs/ca-certificates.crt.';
  const exec = manifest.tools.find((t) => t.name === 'js_exec');
  // Match the limits enforced by both terminal.exec and jobs.start.
  exec.inputSchema.properties.command.maxLength = 16000;
  exec.inputSchema.properties.stdin.maxLength = 48000;
  exec.description =
    'Run a Linux shell (30s, 24000 byte buffer). For installs or verbose commands use js_start and js_job. Pass stdin (empty if unused). Exchange files at /mnt/exchange/<name>.' +
    trust;
  for (const [method, description, properties] of [
    [
      'start',
      'Start a Linux shell command in this mount. Pass stdin (empty if unused). Use js_job wait for completion or poll for progress. Up to four active jobs.' +
        trust,
      exec.inputSchema.properties,
    ],
    [
      'job',
      'Use action wait (up to 45s for installs/builds), poll (3s) or cancel with a js_start id. Returns the last 8000 characters per stream. Only exited with exitCode 0 indicates success. Cancellation signals the shell.',
      {
        id: { type: 'string' },
        action: { type: 'string', enum: ['poll', 'wait', 'cancel'] },
      },
    ],
  ]) {
    const name = 'js_' + method;
    const required = Object.keys(properties);
    manifest.workspaceMethods[name] = {
      path: ['terminal', method],
      arguments: required,
    };
    manifest.tools = manifest.tools.filter((t) => t.name !== name);
    manifest.tools.push({
      name,
      description,
      inputSchema: { type: 'object', properties, required },
      outputSchema: {
        type: 'object',
        properties: {
          ...exec.outputSchema.properties,
          id: { type: 'string' },
          state: { type: 'string' },
          truncated: { type: 'boolean' },
          inputClosed: { type: 'boolean' },
          error: { type: 'string' },
        },
        required: ['id', 'state', 'stdout', 'stderr', 'truncated'],
      },
    });
  }
  manifest.workspaceMethods.js_jobs = {
    path: ['terminal', 'jobs'],
    arguments: [],
  };
  manifest.tools = manifest.tools.filter((t) => t.name !== 'js_jobs');
  manifest.tools.push({
    name: 'js_jobs',
    description:
      'List recent js_start jobs in this mount, oldest first. Recover an id before retrying a command. Use js_job for output.',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: {
      type: 'array',
      maxItems: 16,
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          state: { type: 'string' },
          exitCode: { type: 'integer' },
        },
        required: ['id', 'state'],
      },
    },
  });
  const string = (maxLength) => ({ type: 'string', maxLength });
  const hash = string(64);
  const offset = { type: 'integer', minimum: 0 };
  const stream = {type: 'string', enum: ['stdout', 'stderr']};
  const object = (properties) => ({
    type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
  });
  for (const [name, method, description, properties, outputSchema] of [
    ['js_job_output', 'jobOutput', 'Read a 4000-character page of a retained job log by stream and offset.',
      { id: string(36), stream, offset },
      object({ text: string(4000), offset, nextOffset: offset, dropped: offset, eof: {type:'boolean'} })],
    ['js_job_export', 'exportJobOutput', 'Save a completed job’s retained output in the exchange mount. Use receive_file to keep it in the workspace.',
      { id: string(36), stream }, object({ name: string(255), bytes: offset, dropped: offset })],
    ['js_workspace_has', 'hasWorkspaceFile', 'Check if the exchange mount already holds a file matching this SHA-256 digest.',
      { hash }, { type:'boolean' }],
    ['js_workspace_restore', 'restoreWorkspace', 'Restore staged content-addressed files into a fresh verified Linux directory. Does not overwrite an existing checkout.',
      { files: {type:'array', maxItems:32, items: object({ path: string(512), hash })} },
      object({ directory: string(255), files: offset })],
    ['js_workspace_snapshot', 'snapshotWorkspaceFile', 'Prepare a verified copy of a changed regular file from a staged guest directory.',
      { directory: string(255), path: string(512), base:hash },
      {type:'object', properties:{state:string(16),hash,size:offset,name:string(255)},required:['state']}],
    ['js_workspace_apply', 'applyWorkspaceFile', 'Apply a staged file to an existing guest workspace if its baseline digest still matches.',
      { directory: string(255), path: string(512), base:hash, hash },
      object({state:string(16)})],
  ]) {
    manifest.workspaceMethods[name] = { path: ['terminal', method], arguments: Object.keys(properties) };
    manifest.tools = manifest.tools.filter(tool => tool.name !== name);
    manifest.tools.push({ name, description, inputSchema: object(properties), outputSchema });
  }
  const output = JSON.stringify(manifest, null, 2) + '\n';
  if (process.argv.includes('--check')) assert.equal(read(filename), output);
  else fs.writeFileSync(path.join(folder, filename), output);
}
