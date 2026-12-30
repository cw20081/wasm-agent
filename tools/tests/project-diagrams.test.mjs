import test from 'node:test';
import assert from 'node:assert/strict';
import { readDesignPlan, draftPath, flowGraph, architectureGraph, layoutDiagram } from '../../app/src-web/project-diagrams.mjs';

const path='app/'+ 'a'.repeat(32)+'/APP.md';
const plan='# Lesson\n- [ ] Verify flow\n~~~actions\n{"coach":{"recipe":"coach.yaml"},"delegate":{"skill":"delegation"},"external":{"acp":"Review server"}}\n~~~\n~~~flow\n'+JSON.stringify([
  {kind:'ui',label:'Listen'},
  {kind:'condition',label:'Passed?',branches:{retry:1,yes:3}},
  {kind:'recipe',label:'Coach',action:'coach'},
  {kind:'tool',label:'Lookup',action:'coach',target:'mcp_call_tool: dictionary/lookup'},
  {kind:'skill',label:'Delegation',action:'delegate'},
  {kind:'sub-agent',label:'Review',action:'delegate'},
  {kind:'acp',label:'External',action:'external'},
  {kind:'tool',label:'Independent',target:'read_file'},
  {kind:'result',label:'Done'}
])+'\n~~~';
const client=text=>({editorRequest:async raw=>{
  const x=JSON.parse(raw);assert.equal(x.action,'read');assert.match(x.path,/DESIGN-/);
  return JSON.stringify({content:text});
}});
test('each turn has its own bounded non-executable plan and no include reads',async()=>{
  const a=draftPath(path),b=draftPath(path);
  assert.notEqual(a,b);
  const p=await readDesignPlan(client(plan),a);
  assert.equal(p.flow.length,9);
  assert.equal(p.actions.size,3);
  assert(!('source' in p));
  await assert.rejects(readDesignPlan(client(plan+'\n{{include index.html}}'),a));
  await assert.rejects(readDesignPlan(client('x'.repeat(128*1024+1)),a));
  await assert.rejects(readDesignPlan(client(plan.replace('retry":1','retry":999')),a));
  await assert.rejects(readDesignPlan(client(plan),path));
});
test('branch graph has retries and no fabricated sequential edge; layout finite',async()=>{
  const p=await readDesignPlan(client(plan),draftPath(path));
  const g=flowGraph(p.flow);
  assert(g.edges.some(e=>e.from==='2'&&e.to==='1'&&e.label==='retry'));
  assert(g.edges.some(e=>e.from==='2'&&e.to==='3'&&e.label==='yes'));
  assert.equal(g.edges.filter(e=>e.from==='2').length,2);
  const l=layoutDiagram(g,true);
  assert(l.nodes.every(n=>Number.isFinite(n.x)&&Number.isFinite(n.y)));
  assert(l.edges.every(e=>e.points.length>1&&e.points.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y))));
});
test('architecture distinguishes recipe, skill, delegation, ACP, tool and MCP without inferring dependency',async()=>{
  const p=await readDesignPlan(client(plan),draftPath(path));
  const g=architectureGraph(p);
  for (const kind of ['recipe','skill','sub-agent','acp','tool','mcp'])
    assert(g.nodes.some(n=>n.kind===kind),kind);
  assert(g.edges.some(e=>e.from==='action:coach'&&e.to==='step:3'));
  assert(!g.edges.some(e=>e.to==='step:7'));
  assert(layoutDiagram(g,false).width>0);
  assert.deepEqual(architectureGraph({flow:[],actions:new Map()}).edges,[]);
});
