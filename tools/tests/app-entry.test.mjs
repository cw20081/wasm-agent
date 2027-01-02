import test from 'node:test';
import assert from 'node:assert/strict';
import {miniAppRequest,miniAppCapability,dispatchMiniApp} from '../../app/src-web/app-entry.mjs';
test('exact explicit mini-app user command only',()=>{
 for(const s of ['/skill mini-app',' /skill mini-app   '])assert.deepEqual(miniAppRequest(s),{draft:''});
 assert.deepEqual(miniAppRequest('/skill mini-app\nCreate an app\nwith chapters'),{draft:'Create an app\nwith chapters'});
 for(const s of ['hello /skill mini-app','//skill mini-app','/skills mini-app','/skill mini-app-other','/skill MINI-APP','/skill mini-app --sha256 abc','/skill mini-app --sha256 '+'a'.repeat(64),'@"Agent" /skill mini-app','/skill document-qa'])assert.equal(miniAppRequest(s),null,s);
 assert(miniAppCapability({kind:'skill',name:'mini-app',builtin:true}));
 assert(!miniAppCapability({kind:'skill',name:'mini-app',builtin:false}));
});
test('entry and internal build stages cannot call one another',()=>{
 let calls=[];
 const handlers={entry:x=>calls.push(['entry',x.draft]),build:x=>calls.push(['build',x.prompt])};
 dispatchMiniApp({stage:'entry',draft:'request'},handlers);
 dispatchMiniApp({stage:'build',prompt:'/skill mini-app\nDesign conversation.'},handlers);
 assert.deepEqual(calls,[['entry','request'],['build','/skill mini-app\nDesign conversation.']]);
 assert.throws(()=>dispatchMiniApp({stage:'unknown'},handlers));
});

test('Designer accepts request-bound final reply after intermediate progress, not an old or cancelled reply',async()=>{
 const {completedDesignReply}=await import('../../app/src-web/app-entry.mjs');
 const transcript=[[true,'older'],[false,'old answer'],[true,'build'],[false,'writing files'],[false,'ready']];
 const result=(reply,stopReason='end_turn')=>({stopReason,_meta:{wasm_agent:{reply}}});
 assert.equal(completedDesignReply(result('ready'),transcript),'ready');
 for(const r of [result('old answer'),result(''),result('ready','cancelled'),{stopReason:'end_turn'}])
   assert.throws(()=>completedDesignReply(r,transcript));
});
