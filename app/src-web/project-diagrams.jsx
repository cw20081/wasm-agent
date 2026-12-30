import React, { useId } from 'react';
import { flowGraph, architectureGraph, layoutDiagram } from './project-diagrams.mjs';

const kindKey=kind=>'ui.project.kind.'+(kind==='sub-agent'?'subAgent':kind);
const name=(tr,kind)=>tr(kind==='bridge'?'ui.project.diagramHost':kind==='mcp'?'ui.project.diagramMcp':kindKey(kind));

// React + SVG, local-only; text is rendered as ordinary React text (never
// interpreted as HTML, Mermaid source, script, a label URL or an SVG ID).
// Dagre calculates branching/loop routing. The accompanying step list
// exposes every full label/branch, including labels too long for graph cards.
function Diagram({graph,tr,vertical=false,sequence=false,select,focus}) {
  const marker='diagram-arrow-'+useId().replace(/[^a-zA-Z0-9_-]/g,'');
  const {nodes,edges,width,height,truncated}=React.useMemo(()=>layoutDiagram(graph,vertical),[graph,vertical]);
  const viewport=React.useRef(null);
  const [available,setAvailable]=React.useState(0);
  React.useEffect(()=>{
    const element=viewport.current;
    if(!element)return;
    const observer=new ResizeObserver(()=>setAvailable(element.clientWidth));
    observer.observe(element);
    return ()=>observer.disconnect();
  },[]);
  const scale=available&&width?Math.max(.65,Math.min(1,available/width)):1;
  const translate=text=>text?.startsWith('ui.project.')?tr(text):text;
  return <>
    <div ref={viewport} className="project-diagram-scroll" tabIndex={0}>
      <div style={{width:width*scale,height:height*scale,position:"relative"}}>
      <div className="project-diagram" role="group" aria-label={tr('ui.project.diagramLabel')} style={{width,height,position:"absolute",transform:"scale("+scale+")",transformOrigin:"top left"}}>
        <svg aria-hidden="true" width={width} height={height}>
          <defs><marker id={marker} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor"/></marker></defs>
          {edges.map((edge,i)=>{
            const d=edge.points.map((p,j)=>(j?'L ':'M ')+p.x+' '+p.y).join(' ');
            return <g key={i}><path d={d} fill="none" stroke="currentColor" strokeWidth="1.6" markerEnd={'url(#'+marker+')'}/>{edge.label&&Number.isFinite(edge.x)&&<text textAnchor="middle" x={edge.x} y={edge.y+3} fontSize="10" fill="currentColor">{translate(edge.label).slice(0,16)}<title>{translate(edge.label)}</title></text>}</g>;
          })}
        </svg>
        {nodes.map(node=>{
          const Tag=select?'button':'div';
          const label=(sequence?node.id+' · ':'')+translate(node.label);
          return <Tag key={node.id} {...(select?{type:'button',onClick:()=>select(Number(node.id)), 'aria-pressed':focus===Number(node.id)}:{})}
            className="project-diagram-node" data-kind={node.kind} style={{left:node.x-node.width/2,top:node.y-node.height/2,width:node.width,height:node.height}} title={[label,node.detail].filter(Boolean).join('\n')}>
            <small>{name(tr,node.kind)}</small><strong>{label}</strong>{node.detail&&<span>{node.detail}</span>}
          </Tag>;
        })}
      </div>
      </div>
    </div>
    {truncated&&<p className="design-muted">{tr('ui.project.diagramTruncated')}</p>}
  </>;
}

export function ProjectFlowDiagram({project,...props}) {
  const graph=React.useMemo(()=>flowGraph(project.flow),[project.flow]);
  return <Diagram graph={graph} vertical sequence {...props}/>;
}
export function Architecture({project,tr}) {
  const graph=React.useMemo(()=>project&&architectureGraph(project),[project]);
  return <div className="workflow-map">
    <h3>{tr('ui.project.architecture')}</h3>
    <p className="design-muted">{tr('ui.project.diagramDeclared')}</p>
    {!project?<p>{tr('ui.project.emptyFlow')}</p>:<>
      <Diagram graph={graph} tr={tr} vertical/>
      {!project.actions.size&&<p>{tr('ui.project.diagramNoActions')}</p>}
      {graph.nodes.filter(n=>n.kind!=='ui'&&n.kind!=='bridge').map(n=><p key={n.id}>{name(tr,n.kind)} · {n.label}{n.detail?' · '+n.detail:''}</p>)}
      <p className="design-muted">{tr('ui.project.diagramUnlinked')}</p>
    </>}
  </div>;
}
