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

import { verifyRecipe, workspaceProjects } from '../../app/src-web/app-project.mjs';
import { revisionOf, validateRevision } from '../../app/src-web/app-session.mjs';

test('flow resolves declared actions and keeps decision targets in range', async () => {
  const actions = {
    review: { skill: 'delegation' },
    calc: { recipe: 'math.yaml' },
    remote: { acp: 'Code' },
  };
  const steps = [
    { kind: 'ui' },
    { kind: 'script' },
    { kind: 'condition', branches: { pass: 4, fail: 1 } },
    { kind: 'recipe', action: 'calc' },
    { kind: 'tool', target: 'read_file' },
    { kind: 'skill', action: 'review' },
    { kind: 'sub-agent', action: 'review' },
    { kind: 'acp', action: 'remote' },
    { kind: 'result' },
  ].map((step, i) => ({ ...step, label: 'step ' + i }));
  const project = (steps) =>
    assemble(
      [
        '~~~flow',
        JSON.stringify(steps),
        '~~~',
        '~~~actions',
        JSON.stringify(actions),
        '~~~',
        '{{include index.html}}',
      ].join('\n'),
      () => '<html></html>',
    );
  const { flow } = await project(steps);
  assert.equal(flow.length, 9);
  assert.deepEqual(flow[2].branches, { pass: 4, fail: 1 });
  assert.deepEqual(
    flow.slice(3, 8).map((step) => step.target),
    ['math.yaml', 'read_file', 'delegation', 'delegation', 'Code'],
  );
  for (const invalid of [
    { kind: 'acp', action: 'calc' },
    { kind: 'script', action: 'missing' },
    { kind: 'condition', branches: { retry: 0 } },
    { kind: 'condition', branches: { yes: 2 } },
    { kind: 'tool' },
    { kind: 'sub-agent' },
    { kind: 'shell' },
  ]) {
    await assert.rejects(project([{ ...invalid, label: 'test' }]));
  }
  await assert.rejects(project([]));
});

test('sessions pin all assets, reject mismatched checkpoints and keep legacy snapshots readable', async () => {
  const files = { 'APP.md': '# Notes', 'main.js': 'render()', 'check.yaml': 'v1' };
  const revision = await revisionOf(files);
  assert.equal(revision, await revisionOf(Object.fromEntries(Object.entries(files).reverse())));
  await validateRevision({ files, revision }, { revision });
  await validateRevision({ files }, {});
  await assert.rejects(validateRevision({ files, revision }, {}), /mismatch/);
  await assert.rejects(validateRevision({ files, revision }, { revision: 'other' }), /mismatch/);
  for (const name of Object.keys(files))
    await assert.rejects(
      validateRevision({ files: { ...files, [name]: 'v2' }, revision }, { revision }),
      /mismatch/,
    );
});

test('bundled recipe changes stop dispatch for a pinned run', async () => {
  const path = 'app/calc/APP.md',
    action = { kind: 'recipe', value: 'math.yaml' };
  const files = {
    'APP.md': '~~~actions\n{"calc":{"recipe":"math.yaml"}}\n~~~\n{{include index.html}}',
    'index.html': '<html></html>',
    'math.yaml': 'version one',
  };
  const client = {
    editorRequest: async (raw) => {
      const file = JSON.parse(raw).path.slice('app/calc/'.length);
      return JSON.stringify({ context: 'vault', content: files[file] });
    },
  };
  const snapshot = await readProject(client, path);
  const definition = { files: snapshot.files, path };
  await verifyRecipe(client, definition, action);
  files['math.yaml'] = 'version two';
  await assert.rejects(verifyRecipe(client, definition, action));
  await assert.rejects(verifyRecipe(client, { files: {}, path }, action));
  delete files['math.yaml'];
  await assert.rejects(verifyRecipe(client, definition, action));
});

test('workspace shelf finds both folder layouts and skips unrelated directories', async () => {
  const client = {
    editorRequest: async (raw) => {
      const { action, path } = JSON.parse(raw);
      if (path.includes('other')) throw Error('missing entry');
      return JSON.stringify(
        action === 'list'
          ? {
              entries: path
                ? [
                    ['other', true],
                    ['notes', true],
                  ]
                : [
                    ['apps', true],
                    ['app', true],
                  ],
            }
          : { content: '# Notes' },
      );
    },
  };
  const rows = await workspaceProjects(client);
  assert.deepEqual(
    rows.map((row) => row.path),
    ['apps/notes/APP.md', 'app/notes/APP.md'],
  );
  assert.deepEqual(
    appPaths(
      rows.map((row) => ['code', row.path]),
      [],
    ),
    rows.map((row) => row.path),
  );
});

test('the campaign flow names every role in the order the template calls them', async () => {
  const { readFile } = await import('node:fs/promises');
  const { stages } = await import('../../app/projects/campaign/logic.mjs');
  const entry = new URL('../../app/projects/campaign/APP.md', import.meta.url);
  const { flow } = await assemble(await readFile(entry, 'utf8'), async (name) =>
    name === 'index.html' ? '<html></html>' : '',
  );
  assert.deepEqual(
    flow.filter((step) => step.kind === 'skill').map((step) => step.label),
    stages.map(({ id }) => 'ui.team.' + id),
  );
});

import { designIndex, instructions, prepareDesign } from '../../app/src-web/app-design.mjs';
import { compile } from '../../app/src-web/app-session.mjs';

test('step selection sends a compact local neighborhood including both branch directions and action IDs', async () => {
  const steps = [
    { kind: 'ui', label: 'Open' },
    { kind: 'script', label: 'Calculate' },
    { kind: 'condition', label: 'Review', branches: { approve: 4, deny: 6 } },
    { kind: 'acp', label: 'Review', action: 'legal' },
    { kind: 'skill', label: 'Review', action: 'copy' },
    { kind: 'result', label: 'Done' },
  ];
  const files = {
    'APP.md': [
      '~~~flow',
      JSON.stringify(steps),
      '~~~',
      '~~~actions',
      '{"legal":{"acp":"QA"},"copy":{"skill":"editor"}}',
      '~~~',
      '{{include index.html}}',
    ].join('\n'),
    'index.html': '<html>PRIVATE_SOURCE' + 'x'.repeat(100000) + '</html>',
  };
  const app = await compile(files);
  const index = designIndex(app, 3);
  assert.deepEqual(
    index.steps.map((s) => s.id),
    [2, 3, 4, 6],
  );
  assert.deepEqual(index.actions, { legal: { kind: 'acp', value: 'QA' } });
  assert.equal(index.steps[2].action, 'legal');
  assert.deepEqual(index.steps[1].branches, steps[2].branches);
  assert.throws(() => designIndex(app, 7), /mismatch/);
  const prompt = instructions('app/edit/APP.md', '調整門檻', app, 3);
  assert(prompt.length < 1600);
  assert(!prompt.includes('PRIVATE_SOURCE'));
  assert(prompt.endsWith('調整門檻'));
  const huge = {
    ...app,
    flow: Array(100).fill({ label: '新'.repeat(160), kind: 'condition', branches: { yes: 1 } }),
  };
  assert.deepEqual(designIndex(huge, 1), { focus: 1, stepCount: 100, read: 'APP.md' });
});

test('two editors use distinct working copies, skip run state and isolate a later workspace rewrite', async () => {
  const files = { 'APP.md': '{{include index.html}}', 'index.html': '<html>old</html>' };
  const source = { files, path: 'app/original/APP.md', state: { secret: 'hidden' } };
  const writes = [];
  let changed = false;
  const client = {
    editorRequest: async (raw) => {
      const req = JSON.parse(raw);
      if (req.action === 'read') {
        const name = req.path.split('/').at(-1);
        return JSON.stringify({
          context: 'same',
          content: changed && name === 'index.html' ? '<html>new</html>' : files[name],
        });
      }
      assert.equal(req.action, 'forkApp');
      assert.deepEqual(req.files, files);
      assert(!raw.includes('hidden'));
      writes.push(req.path);
    },
  };
  const [a, b] = await Promise.all([
    prepareDesign(client, { source }),
    prepareDesign(client, { source }),
  ]);
  assert.notEqual(a, b);
  assert.notEqual(a, source.path);
  assert.equal(await prepareDesign(client, { path: a, latest: source }), a);
  changed = true;
  assert.notEqual(await prepareDesign(client, { path: a, latest: source }), a);
  assert.equal(new Set(writes).size, 3);
});

import { actionGrantKey, activeActionGrants, autoAppAction, recipeFileParameters, resolveActionPin, sourceDigest } from '../../app/src-web/app-project.mjs';

test('session grants are target and source bound, not argument bound or cross-app', async () => {
  const path='app/english/APP.md', revision='a'.repeat(64), recipe='title: Tutor\nparameters: []';
  const app={origin:path,run:{id:'run-a',definition:{path,revision,files:{'tutor.yaml':recipe}},progress:{}}};
  const runtime={approvalScope:'epoch-A',mode:'smart',remote:false,workspace:async()=>({})};
  const action={kind:'recipe',value:'tutor.yaml'};
  const digest=await sourceDigest(recipe), key=actionGrantKey(app,runtime,action,digest);
  assert.ok(key);
  assert.equal(actionGrantKey(app,runtime,action,digest),key);
  assert.notEqual(actionGrantKey(app,runtime,action,await sourceDigest(recipe+' changed')),key);
  assert.equal(actionGrantKey({...app,origin:'app/other/APP.md'},runtime,action,digest),null);
  assert.equal(actionGrantKey(app,{...runtime,remote:true},action,digest),null);
  assert.equal(actionGrantKey(app,runtime,{kind:'acp',value:'remote'},digest),null);
  app.run.progress.actionGrants=[key,'invalid'];
  assert.deepEqual(activeActionGrants(app.run,'epoch-A'),[key]);
  assert.deepEqual(activeActionGrants(app.run,'epoch-B'),[]);
  assert.deepEqual(activeActionGrants({...app.run,id:'run-b'},'epoch-A'),[]);
  assert.deepEqual(activeActionGrants({...app.run,definition:{...app.run.definition,revision:'b'.repeat(64)}},'epoch-A'),[]);
  assert.match(actionCommand(path,action,{answer:'one'},[],{digest}),new RegExp('--sha256 '+digest));
  assert.match(actionCommand(path,action,{answer:'two'},[],{digest,allowFileParameters:true}),/--allow-file-parameters/);
  assert.throws(()=>actionCommand(path,action,{},[],{digest:'invalid'}));
  assert.match(actionCommand(path,{kind:'skill',value:'translate'},'different',[],{digest}),/\/skill translate --sha256 [a-f0-9]{64}\ndifferent/);
});

test('local recipe pin verifies bytes, distinguishes file parameters and limits mode takeover', async () => {
  const path='app/english/APP.md', source='title: Tutor\nparameters:\n- key: answer\n  input_type: string\n';
  let current=source;
  const app={origin:path, client:{editorRequest:async()=>JSON.stringify({content:current})},run:{id:'run-a',definition:{path,revision:'a'.repeat(64),files:{'tutor.yaml':source}},progress:{}}};
  const runtime={approvalScope:'epoch-A',mode:'review',remote:false,workspace:async()=>({})};
  const action={kind:'recipe',value:'tutor.yaml'};
  const pin=await resolveActionPin(app,runtime,action);
  assert.equal(pin.own,true);
  assert.equal(pin.fileParameters,false);
  assert.equal(autoAppAction(runtime,action,pin),true);
  assert.equal(autoAppAction({...runtime,mode:'auto'},action,pin),true);
  assert.equal(autoAppAction({...runtime,mode:'smart'},action,pin),false);
  assert.equal(autoAppAction(runtime,action,{...pin,own:false}),false);
  assert.equal(autoAppAction(runtime,action,{...pin,fileParameters:true}),false);
  assert.equal(autoAppAction(runtime,{kind:'acp',value:'external'},pin),false);
  assert.equal(recipeFileParameters('parameters: [{key: path, input_type: file}]'),true);
  assert.equal(recipeFileParameters('base: &p [{key: path, input_type: file}]\nparameters: *p'),null);
  assert.equal(recipeFileParameters('<<: {parameters: [{input_type: file}]}'),null);
  assert.equal(recipeFileParameters('parameters: [{key: answer, input_type: string}]'),false);
  current=source+'# changed';
  await assert.rejects(resolveActionPin(app,runtime,action));
});

test('workspace skill identity is resolved from catalog and pinned, unknown/ACP are never reused', async () => {
  const path='app/english/APP.md', app={origin:path,run:{id:'r',definition:{path,revision:'a'.repeat(64)},progress:{}}};
  const content='---\nname: review\n---\nReview safely.';
  const runtime={approvalScope:'x',mode:'review',remote:false,workspace:async q=>
    q.action==='capabilities'?{rows:[{kind:'skill',name:'review',path:'.agents/skills/review/SKILL.md',builtin:false}]}:q.action==='read'?{content}:{}};
  const pin=await resolveActionPin(app,runtime,{kind:'skill',value:'review'});
  assert.equal(pin.digest,await sourceDigest(content));
  assert.equal(pin.builtin,false);
  assert.ok(pin.key);
  assert.equal(autoAppAction(runtime,{kind:'skill',value:'review'},pin),false);
  assert.equal(await resolveActionPin(app,runtime,{kind:'skill',value:'unknown'}),null);
  assert.equal(await resolveActionPin(app,runtime,{kind:'acp',value:'review'}),null);
});

test('Designer diagnoses actual missing files, invalid manifest, and unreadability without writes or leaking errors',async()=>{
 const base='app/'+'a'.repeat(32)+'/', project=base+'APP.md';
 const good='# Demo\n~~~flow\n[{"kind":"ui","label":"Learn"},{"kind":"result","label":"Done"}]\n~~~\n{{include index.html}}\n{{include main.js}}';
 const expected=async(data,key,file,opts={})=>{
   const writes=[];
   const client={editorRequest:async raw=>{
     const {action,path}=JSON.parse(raw);
     if(action==='list' && !opts.noList) return JSON.stringify({context:opts.other?'other':'context',entries:Object.keys(data).map(n=>[n,false])});
     if(action==='read' && Object.hasOwn(data,path.slice(base.length))) return JSON.stringify({context:'context',content:data[path.slice(base.length)]});
     if(!['list','read'].includes(action))writes.push(action);
     throw Error('SECRET_RAW_FILESYSTEM_ERROR');
   }};
   await assert.rejects(readProject(client,project,true),e=>e.key===key && (!file||e.file===file) && !e.message.includes('SECRET'));
   assert.deepEqual(writes,[]);
 };
 await expected({'index.html':'partial','design.md':'plan'},'manifestMissing','APP.md');
 await expected({'APP.md':good,'index.html':'<html><body>hi</body></html>'},'includeMissing','main.js');
 await expected({'APP.md':'# Demo\n~~~mermaid\nflowchart LR\n~~~','index.html':'partial'},'manifestInvalid');
 await expected({'index.html':'partial'},'outputUnreadable',null,{noList:true});
 await expected({'APP.md':good,'index.html':'<html><body>hi</body></html>'},'outputUnreadable',null,{other:true});
});
