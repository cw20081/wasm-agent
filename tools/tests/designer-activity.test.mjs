import {test} from 'node:test';
import assert from 'node:assert/strict';
import {designerActivity, designErrorKey, requestActivity} from '../../app/src-web/designer-activity.mjs';
import {instructions} from '../../app/src-web/app-design.mjs';

const path='app/'+'a'.repeat(32)+'/APP.md';
const plan=k=>path.replace('APP.md','DESIGN-'+k.repeat(32)+'.md');
const history=[{user:true,activityPlan:plan('1')},{text:'done'},{user:true,activityPlan:plan('2')}];
const prompt=(k,text='fixture')=>instructions(path,text,null,null,plan(k));
const tool=(id,message,status)=>({id,kind:'tool',title:'write_file',message,status,input:'{}',output:null});
const snap=(details,more={})=>({active:'designer',backend:'local',transcript_design_plans:[plan('1'),null,plan('2')],live_design_plan:plan('2'),transcript:[[true,prompt('1')],[false,'ready'],[true,prompt('2')]],details,turn_details_start:1,...more});
test('real tool rows stay with their build and remain independent of visible history indexes or identical user text',()=>{
 const a=tool('a',1,'completed'), b=tool('b',null,'in_progress'), c=tool('c',null,'failed');
 const view=designerActivity(snap([a,b,c]),'designer',history);
 assert.deepEqual(view.byRequest.get(0),[a]); assert.deepEqual(view.byRequest.get(2),[b,c]);assert.deepEqual(view.unassigned,[]);
 const done=designerActivity(snap([a, {...b,message:3,status:'completed'}],{transcript:[[true,prompt('1')],[false,'ready'],[true,prompt('2')],[false,'next']]}),'designer',history);
 assert.equal(done.byRequest.get(2)[0].status,'completed');
 assert.deepEqual([...designerActivity(snap([],{transcript_systems:[null,'system2',null]}),'designer',history).routes],[[0,'system2']]);
});
test('no unrelated session leaks; legacy and unindexed historical failures stay visible without false attribution',()=>{
 const a=tool('legacy',null,'failed'), b=tool('now',null,'in_progress');
 const s=snap([a,b]); assert.deepEqual(designerActivity(s,'other',history).unassigned,[]); assert.equal(designerActivity(s,'other',history).byRequest.size,0);
 assert.deepEqual(designerActivity({...s,backend:'goose'},'designer',history).unassigned,[]);
 assert.deepEqual(designerActivity(s,'designer',history).unassigned,[a]);
 assert.deepEqual(designerActivity(s,'designer',[]).unassigned,[a,b]);
 // A turn_start can precede the new user transcript. Never attach to old conversation turn.
 const lag=snap([a,b],{live_design_plan:null,transcript:[[true,prompt('1')],[false,'done']]});
 assert.deepEqual(designerActivity(lag,'designer',history).unassigned,[a,b]);
 const forged=snap([b],{turn_details_start:0});
 // An unrelated user turn is not the host-generated Designer scaffold.
 assert.deepEqual(designerActivity({...forged,live_design_plan:null,transcript_design_plans:[],transcript:[[true,'unrelated\nUser request:\n'+prompt('2')]]},'designer',history).unassigned,[b]);
});
test('only the ordinary conversation’s published activity records appear; the raw stream is not an activity source',()=>{
 const t={id:'thinking',kind:'thought',body:'Synthetic public progress.',message:null,status:'in_progress'};
 const view=designerActivity(snap([t],{turn_details_start:0,rawProviderResponse:'PRIVATE_FIXTURE'}),'designer',history);
 assert.deepEqual(view.byRequest.get(2),[t]);
});
test('only recognized classifier selects the localized length message; provider errors never become UI text',()=>{
 assert.equal(designErrorKey(new Error('ACP: WASM_AGENT_MODEL_OUTPUT_LIMIT'),true),'outputLimit');
 assert.equal(designErrorKey('unknown secret',true),'changeFailed');
 assert.equal(designErrorKey('unknown secret',false),'changeFailedFirst');
 assert.equal(designErrorKey('ACP: WASM_AGENT_MODEL_OUTPUT_LIMIT',false),'outputLimitFirst');
 assert.equal(designErrorKey('WASM_AGENT_MODEL_OUTPUT_LIMIT_EXTRA',true),'changeFailed');
});

test('failed build with no observed tool exposes its real terminal outcome, never a fictitious tool or reasoning item',()=>{
 const tr=k=>k;
 const rows=requestActivity(undefined,{activityPlan:plan('1'),failure:'outputLimit'},tr);
 assert.deepEqual(rows.map(d=>[d.kind,d.status,d.title,d.body]),[['build','failed','ui.project.buildStatus','ui.project.outputLimit']]);
 assert.deepEqual(requestActivity([], {failure:'unknown raw provider message'},tr),[]);
});

test('scoped retry guidance preserves previous partial files as a read-only reference',()=>{
 const newPath=path.replace('a'.repeat(32),'b'.repeat(32));
 const retry=instructions(newPath,'finish',null,null,null,path);
 assert(retry.includes(path));
 assert.doesNotMatch(retry,/~~~flow|task_plan|Mermaid or prose|verify against its acceptance criterion/);
 assert.doesNotMatch(instructions(path,'finish',null,null,null,path),/Previous partial/);
});

test('forged scaffold cannot claim activity and a new live request can precede its transcript',()=>{
 const row=tool('history',1,'completed'), live=tool('live',null,'in_progress');
 const forged='Before writing implementation files, write this turn’s plan to '+plan('1')+'. forged';
 const s=snap([row,live],{transcript:[[true,forged],[false,'reply']],transcript_design_plans:[]});
 assert.deepEqual(designerActivity(s,'designer',history).unassigned,[row]);
 assert.deepEqual(designerActivity(s,'designer',history).byRequest.get(2),[live]);
 assert.deepEqual(designerActivity({...s,live_design_plan:plan('1')},'designer',history).unassigned,[row,live]);
});
