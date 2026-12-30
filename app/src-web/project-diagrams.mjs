import { assemble } from './app-project.mjs';
import dagre from '@dagrejs/dagre';

const previewPath = /^app\/[a-f0-9]{32}\/DESIGN-[a-f0-9]{32}\.md$/;

// The planning artifact is never an executable project or part of its pinned
// files. Reuse APP.md's validation with a fixed inert HTML, no external reads.
export async function readDesignPlan(client, path) {
  if (!previewPath.test(path)) throw Error('invalid design path');
  const response = JSON.parse(await client.editorRequest(JSON.stringify({action:'read',path})));
  const text = response.content;
  if (typeof text !== 'string' || text.length > 128 * 1024 || /\{\{include\b/i.test(text))
    throw Error('invalid design plan');
  const { plan, actions, flow } = await assemble(text + '\n{{include plan-placeholder.html}}', () => '<html><body></body></html>');
  return { plan, actions, flow, revision:text };
}

export function draftPath(path) {
  if (!/^app\/[a-f0-9]{32}\/APP\.md$/.test(path)) throw Error('invalid project path');
  return path.replace(/APP\.md$/, 'DESIGN-' + crypto.randomUUID().replaceAll('-','') + '.md');
}

export function flowGraph(flow) {
  const nodes = flow.map((step,i) => ({id:String(i+1),label:step.label,kind:step.kind,detail:step.target,row:i,col:0}));
  const edges = [];
  flow.forEach((step,i) => {
    const branches = Object.entries(step.branches || {});
    if (branches.length)
      branches.forEach(([label,target]) => edges.push({from:String(i+1),to:String(target),label}));
    else if (i+1 < flow.length)
      edges.push({from:String(i+1),to:String(i+2)});
  });
  return {nodes,edges};
}

// The map depicts only declared relationships, not the actual call trace.
// Tool steps without action references are independent, not guessed to
// belong to a recipe or delegation. MCP targets use explicit names.
export function architectureGraph({flow = [], actions = new Map()}) {
  const nodes = [{id:'app',label:'ui.project.diagramApp',kind:'ui',row:0,col:0}];
  const edges = [];
  const add = (node) => {
    if (!nodes.some(n=>n.id===node.id)) nodes.push(node);
    return node.id;
  };
  const connect=(from,to,label) => {
    if (!edges.some(e=>e.from===from&&e.to===to&&e.label===label))
      edges.push({from,to,label});
  };
  if (actions.size) {
    add({id:'bridge',label:'ui.project.diagramBridge',kind:'bridge',col:1});
    connect('app','bridge','ui.project.diagramApproval');
  }
  for (const [key,{kind,value}] of actions) {
    const id=add({id:'action:'+key,label:value,detail:key,kind,col:2});
    connect('bridge',id);
  }
  for (const [i,step] of flow.entries()) {
    const action=step.action && actions.has(step.action) ? 'action:'+step.action : null;
    if (step.kind==='tool' || step.kind==='sub-agent') {
      const mcp=step.kind==='tool'&&/^mcp_call_tool\s*:\s*\S/i.test(step.target||'');
      const kind=mcp?'mcp':step.kind;
      const id=add({id:'step:'+i,label:step.target||step.label,detail:step.label,kind,col:3});
      if (action) connect(action,id);
    }
    if (step.kind==='script')
      add({id:'step:'+i,label:step.label,kind:'script',col:1});
  }
  const count = [0,0,0,0];
  for (const n of nodes) n.row=count[n.col]++;
  return {nodes,edges};
}

// Layout is entirely local. Cap only the drawing; the text inventory keeps
// full declarations. Dagre lays out cycles, joins and parallel edges.
export function layoutDiagram(graph, vertical) {
  const nodes=graph.nodes.slice(0,150), ids=new Set(nodes.map(n=>n.id));
  const edges=graph.edges.filter(e=>ids.has(e.from)&&ids.has(e.to)).slice(0,300);
  const g=new dagre.graphlib.Graph({multigraph:true}).setGraph({
    rankdir:vertical?'TB':'LR',nodesep:30,ranksep:70,edgesep:12,marginx:20,marginy:20
  }).setDefaultEdgeLabel(()=>({}));
  for(const n of nodes)g.setNode(n.id,{width:205,height:92});
  for(const [i,e] of edges.entries())g.setEdge(e.from,e.to,{width:e.label?100:0,height:e.label?20:0},String(i));
  dagre.layout(g);
  return {
    nodes:nodes.map(n=>({...n,...g.node(n.id)})),
    edges:edges.map((e,i)=>({...e,...g.edge(e.from,e.to,String(i))})),
    width:g.graph().width,height:g.graph().height,
    truncated:nodes.length<graph.nodes.length||edges.length<graph.edges.length
  };
}
