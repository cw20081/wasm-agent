import { EnginePool, ModelError, inferenceError } from './runtime.js';
function json(statusCode, obj) {
  return new Response(JSON.stringify(obj), {
    status: statusCode, headers: { 'content-type': 'application/json' },
  });
}
const errorJson = (statusCode, classified) => json(statusCode, {
  error: { message: classified.message, type: classified.code, code: classified.code },
});

// OpenAI chat completions, streaming as SSE when stream:true. The host
// proxy transport pulls the Response body with backpressure and forwards
// cancellation to `signal`; abortSignal stops generation in wllama.
const CHAT_FIELDS = ['messages', 'max_tokens', 'temperature', 'top_p', 'top_k',
  'repeat_penalty', 'seed', 'stop', 'response_format', 'tools', 'tool_choice'];

// Tool-definition compaction + progressive disclosure for small local
// models. A full agent tool catalogue alone can overflow a 4,096-context
// model and dominates CPU prefill on a 16,384 one (real catalogue
// re-measured in tools/tests/local-llm-compact.test.mjs via
// `cargo run -p agent --example tool_catalog`). Compaction keeps every
// tool name, required field, type and enum, and preserves safety
// sentences (never/must/approval/denied/…) verbatim; it only shortens
// other prose and drops schema annotations that do not change call
// shape. When even the compacted catalogue exceeds ~35% of the model
// context, disclose progressively: core tools plus tools whose
// name/group recent messages mention, capped at 12. Undisclosed tools
// are not silently lost: their names are listed to the model, and a
// `NEED_TOOL: <name>` reply (or a call to an undisclosed tool) triggers
// one in-plugin re-run with that tool supplied. Larger contexts always
// receive the full compacted catalogue.
const CORE_TOOLS = new Set(['delegate', 'read_file', 'write_file', 'list_dir',
  'run_javascript', 'todo_write', 'todo_read', 'str_replace', 'grep']);
const TOOL_GROUPS = [
  [/browser|web|website|page|tab|瀏覽|網頁|網站/, /^browser_/],
  [/memory|remember|recall|記憶|偏好/, /^(remember|retrieve|forget|propose_memory|chatrecall)$/],
  [/knowledge|fact|decision|知識|事實/, /^knowledge_/],
  [/schedule|remind|排程|提醒/, /^manage_schedule$/],
  [/mcp|server|伺服器/, /^mcp_/],
  [/skill|recipe|技能|配方/, /^(list_skills|load_skill)$/],
  [/settings|config|設定/, /^goose_/],
  [/document|export|excel|pdf|文件|匯出/, /^export_document$/],
  [/plan|task|計畫|任務/, /^task_plan$/],
  [/delete|remove|刪除/, /^delete_file$/],
];
const SAFETY_SENTENCE =
  /\b(never|must|only|approval|approve|denied|deny|do not|don't|required|exactly|unchanged|untrusted|secrets?|credentials?)\b|不得|必須|禁止|授權|拒絕|不可|只能|未授權/i;
export function compactDescription(description) {
  const sentences = String(description || '')
    .split(/(?<=[.!?。])\s+/).map(s => s.trim()).filter(Boolean);
  if (!sentences.length) return '';
  const kept = [sentences[0]];
  // Safety sentences survive compaction verbatim: dropping "a denied
  // call must not be retried" to save tokens changes behaviour.
  for (const sentence of sentences.slice(1))
    if (SAFETY_SENTENCE.test(sentence) && !kept.includes(sentence))
      kept.push(sentence);
  let short = kept.join(' ');
  if (short.length > 240) {
    // Keep the first sentence plus as many whole safety sentences as fit.
    short = kept[0].length > 120 ? `${kept[0].slice(0, 120)}…` : kept[0];
    for (const sentence of kept.slice(1))
      if (short.length + sentence.length + 1 <= 240) short += ` ${sentence}`;
  }
  return short;
}
export function compactSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(compactSchema);
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (['examples', 'example', 'default', 'title', '$schema'].includes(key)) continue;
    if (key === 'description') {
      // Schema descriptions that carry a safety constraint are kept
      // (shortened); purely explanatory ones are dropped.
      if (typeof value === 'string' && SAFETY_SENTENCE.test(value))
        out.description = compactDescription(value);
      continue;
    }
    out[key] = compactSchema(value);
  }
  return out;
}
const toolName = tool => (tool?.function || tool)?.name || '';
export function compactCatalogue(tools) {
  return (tools || []).map(tool => {
    const fn = tool?.function || tool;
    const compactFn = { name: fn?.name,
      description: compactDescription(fn?.description),
      parameters: compactSchema(fn?.parameters || { type: 'object', properties: {} }) };
    return tool?.function ? { type: 'function', function: compactFn } : compactFn;
  });
}
export function compactTools(tools, messages = [], nCtx = 0) {
  if (!Array.isArray(tools) || !tools.length) return tools;
  const compacted = compactCatalogue(tools);
  const estimate = Math.ceil(JSON.stringify(compacted).length / 4);
  if (!nCtx || estimate <= nCtx * 0.35) return compacted;
  // Scan recent messages of every role: a tool result or the model's
  // own previous turn naming a tool is as good a disclosure signal as
  // the latest user message.
  const text = messages.slice(-6).map(m => typeof m?.content === 'string'
    ? m.content : JSON.stringify(m?.content || '')).join('\n').toLowerCase();
  const disclosed = compacted.filter(tool => {
    const name = toolName(tool);
    return CORE_TOOLS.has(name) || text.includes(name)
      || TOOL_GROUPS.some(([pattern, names]) => pattern.test(text) && names.test(name));
  });
  return disclosed.slice(0, 12);
}
// Names withheld by progressive disclosure, for the supply note.
export function undisclosedTools(tools, disclosed) {
  const shown = new Set((disclosed || []).map(toolName));
  return (tools || []).map(toolName).filter(name => name && !shown.has(name));
}
// A reply asking for (or calling) an undisclosed tool: supply it and
// re-run once instead of returning a dead end to the agent.
export function requestedUndisclosedTool(response, undisclosed) {
  if (!undisclosed?.length) return null;
  const message = response?.choices?.[0]?.message || {};
  for (const call of message.tool_calls || []) {
    const name = call?.function?.name || call?.name;
    if (undisclosed.includes(name)) return name;
  }
  const match = String(message.content || '').match(/NEED_TOOL:\s*([a-z][a-z0-9_]*)/);
  return match && undisclosed.includes(match[1]) ? match[1] : null;
}
export const estimateTokens = value =>
  Math.ceil(JSON.stringify(value ?? null).length / 4);

// When the latest user message explicitly names one disclosed tool to
// call ("Call the delegate tool exactly once"), force that tool_choice:
// a 135M model otherwise rambles prose instead of emitting the call.
// Only an exact tool name in an imperative call context qualifies, and
// any negation ("do not call delegate", 不要呼叫 delegate) disqualifies
// it outright: forcing a tool the user just forbade is the worst case.
const TOOL_NEGATION =
  /\b(do not|don't|dont|never|no need to|without|avoid|stop|not)\b[^.!?。]{0,40}\b(call|use|invoke|using|calling)\b|\b(call|use|invoke)\b[^.!?。]{0,20}\b(not|never)\b|不要|別|勿|禁止|不用|無需|不准|不得/;
export function explicitToolChoice(tools, messages = []) {
  const lastUser = [...messages].reverse().find(m => m?.role === 'user');
  const text = (typeof lastUser?.content === 'string'
    ? lastUser.content : JSON.stringify(lastUser?.content || '')).toLowerCase();
  if (!/\b(call|use|invoke)\b|呼叫|使用/.test(text)) return null;
  if (TOOL_NEGATION.test(text)) return null;
  const named = (tools || []).map(toolName)
    .filter(name => name && text.includes(name));
  return named.length === 1
    ? { type: 'function', function: { name: named[0] } } : null;
}

// Generation defaults are conditional, not blanket: a 1024-token cap
// stops a 135M model looping on a forced tool call or a JSON verdict,
// but truncates a legitimate long report. Cap only structured/forced
// replies; leave open-ended generation to the caller's own limit.
export function applyGenerationDefaults(params) {
  const structured = params.response_format?.type === 'json_schema'
    || params.response_format?.type === 'json_object';
  const forcedTool = params.tool_choice && params.tool_choice !== 'auto'
    && params.tool_choice !== 'none';
  if (params.max_tokens === undefined && (structured || forcedTool))
    params.max_tokens = 1024;
  if (params.repeat_penalty === undefined && (structured || forcedTool))
    params.repeat_penalty = 1.1;
  return params;
}
async function chatCompletions(wllama, body, signal, model, emit) {
  if (!Array.isArray(body.messages) || !body.messages.length)
    return errorJson(400, { code: 'invalid-request', message: 'chat 請求缺少 messages 陣列。' });
  const params = { abortSignal: signal };
  for (const field of CHAT_FIELDS) if (body[field] !== undefined) params[field] = body[field];
  let undisclosed = [];
  let fullCatalogue = null;
  if (params.tools) {
    fullCatalogue = compactCatalogue(params.tools);
    params.tools = compactTools(params.tools, body.messages, Math.floor(model.nCtx/model.nParallel));
    undisclosed = undisclosedTools(fullCatalogue, params.tools);
    if (undisclosed.length) {
      // Progressive disclosure must not silently remove capability:
      // name the withheld tools and give the model a supply channel.
      params.messages = [...body.messages, { role: 'system', content:
        `Additional tools exist but are not loaded this turn: ${undisclosed.join(', ')}. `
        + 'If the task needs one, reply with exactly NEED_TOOL: <name> and nothing else; '
        + 'it will be supplied and the turn re-run.' }];
    }
    if (!params.tool_choice)
      params.tool_choice = explicitToolChoice(params.tools, body.messages) || undefined;
  }
  applyGenerationDefaults(params);
  // Withheld tools require a supply check on the finished reply, so
  // that case runs non-streaming internally and re-emits as SSE below.
  if (!body.stream || undisclosed.length) {
    let response = await wllama.createChatCompletion(params);
    const needed = requestedUndisclosedTool(response, undisclosed);
    if (needed) {
      // Supply the requested tool (plus the disclosed set) and re-run
      // once; a second NEED_TOOL is returned as-is, not looped.
      const supplied = fullCatalogue.filter(tool =>
        params.tools.some(t => toolName(t) === toolName(tool)) || toolName(tool) === needed);
      response = await wllama.createChatCompletion(
        applyGenerationDefaults({ ...params, tools: supplied, tool_choice: undefined,
          messages: body.messages }));
    }
    if (!body.stream) return json(200, {...response,model:model.id});
    const message = response?.choices?.[0]?.message || {};
    const chunk = { ...response, model:model.id, choices: [{ index: 0,
      delta: { role: 'assistant', content: message.content || '',
        ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}) },
      finish_reason: response?.choices?.[0]?.finish_reason || 'stop' }] };
    emit(chunk); return;
  }
  await wllama.createChatCompletion({...params,stream:true,onData:chunk=>emit({...chunk,model:model.id})});
}
// SystemOne decision shape {state, questions} -> {answers}. Two paths:
// 1. Decision GGUF loaded: wllama.createSystemOne answers natively with
//    probabilities/confidence (verified: it rejects non-decision models
//    with "This model is not a decision model").
// 2. Plain instruct GGUF: one grammar-constrained (json_schema) chat call
//    per question; probabilities are synthesized from the chosen label, so
//    confidence is nominal, not calibrated. Prefer path 1 for routing.
async function systemOne(wllama, body, signal, model) {
  const names = Object.keys(body.questions || {});
  if (!names.length || body.state === undefined)
    return errorJson(400, { code: 'invalid-request', message: 'System 1 請求需要 state 與至少一題 questions。' });
  for (const name of names) {
    const q = body.questions[name];
    if (q?.type === 'choice' && Object.keys(q.criteria || {}).length < 2)
      return errorJson(400, { code: 'invalid-request', message: `choice 題「${name}」至少需要兩個選項。` });
  }
  if (model.mode === 'decision') {
    const { state: decisionState, questions } = body;
    return json(200, {...await wllama.createSystemOne({state:decisionState, questions}),model:model.id,native:true,simulated:false});
  }
  const stateText = typeof body.state === 'string' ? body.state : JSON.stringify(body.state);
  const answers = {};
  for (const name of names) {
    const q = body.questions[name];
    const options = q.type === 'choice' ? Object.keys(q.criteria || {}) : null;
    const prompt = [
      'Answer the question about the state. Reply with only the JSON object.',
      `State: ${stateText}`,
      `Question: ${q.instructions}`,
      ...(options ? [`Options: ${options.join(', ')}. Pick exactly one option.`] : []),
    ].join('\n');
    const schema = {
      type: 'object',
      properties: {
        answer: options ? { type: 'string', enum: options } : { type: 'number' },
      },
      required: ['answer'],
    };
    const res = await wllama.createChatCompletion({
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 64, temperature: 0, abortSignal: signal,
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'systemone', strict: true, schema },
      },
    });
    let picked;
    try { picked = JSON.parse(res.choices[0].message.content).answer; }
    catch { throw Error(`decision reply was not valid JSON for question ${name}`); }
    if (options) {
      if (!options.includes(picked)) throw Error(`decision reply picked unknown option ${picked}`);
      const probabilities = {};
      for (const key of options) probabilities[key] = key === picked ? 1 : 0;
      answers[name] = { type: 'choice', choice: picked, probabilities, confidence: 0, simulated: true, native: false };
    } else if (q.type === 'noul') {
      const p = Math.min(1, Math.max(0, Number(picked) || 0));
      answers[name] = {
        type: 'noul', noul: p, score: p,
        probabilities: { true: p, false: 1 - p }, confidence: 0, simulated: true, native: false,
      };
    } else {
      answers[name] = {
        type: q.type || 'score', score: Number(picked) || 0,
        legend: {}, probabilities: {}, confidence: 0, simulated: true, native: false,
      };
    }
  }
  return json(200, { model: model.id, simulated: true, native: false, answers, usage: { input_tokens: 0, output_tokens: 0 } });
}

export function createHandler(config,factory) {
  const pool=new EnginePool(config,factory);
  const handle=async({method,url,body,signal})=>{
    try{
      const path=new URL(url).pathname.replace(/\/$/,'');
      if(method==='GET' && path==='/v1/models')return json(200,{object:'list',
        data:[...pool.config.models.values()].map(p=>({id:p.id,object:'model',owned_by:'local-llm',mode:p.mode}))});
      if(method==='GET' && ['','/health','/v1/health'].includes(path))return json(200,pool.status());
      const action=new Map([['/v1/chat/completions','chat'],['/v1/embeddings','embedding'],['/systemone','decision'],['/v1/systemone','decision']]).get(path);
      if(!action)return errorJson(404,{code:'unknown-path',message:'不支援的本機 LLM 路徑。'});
      if(method!=='POST')return errorJson(405,{code:'method-not-allowed',message:'需要 POST。'});
      let data;try{data=JSON.parse(new TextDecoder().decode(body));}catch{throw new ModelError(400,'invalid-json','不是有效 JSON。');}
      const model=pool.profile(data?.model);
      if(model.mode!==action && !(action==='decision'&&model.mode==='chat'))
        throw new ModelError(400,'unsupported-mode','模型 '+model.id+' ('+model.mode+') 不支援 '+action+'。');
      if(action==='chat' && (!Array.isArray(data.messages)||!data.messages.length))throw new ModelError(400,'invalid-request','需要 messages。');
      if(action==='embedding' && !(typeof data.input==='string'||Array.isArray(data.input)&&data.input.length&&data.input.every(x=>typeof x==='string')))
        throw new ModelError(400,'invalid-input','需要文字或文字陣列。');
      if(action==='chat'&&data.stream)return await streamChat(pool,model,data,signal);
      return await pool.run(model,signal,async (w,owned)=>{
        if(action==='chat')return chatCompletions(w,data,owned,model);
        if(action==='decision')return systemOne(w,data,owned,model);
        return json(200,{...await w.createEmbedding({input:data.input,abortSignal:owned}),model:model.id});
      });
    }catch(error){if(signal?.aborted)throw error;const e=inferenceError(error); return errorJson(e.status,e);}
  };
  return {pool,handle};
}
// Keep each slot until the producer really stops. Cancelling a consumer aborts
// one request ID only; queued/in-flight siblings never lose their worker.
async function streamChat(pool,model,data,signal){
  const ac=new AbortController(),stop=()=>ac.abort(signal.reason);
  signal?.throwIfAborted();signal?.addEventListener('abort',stop,{once:true});
  let start,fail;const response=new Promise((resolve,reject)=>{start=resolve;fail=reject;});
  const enc=new TextEncoder();
  pool.run(model,ac.signal,async (w,owned)=>{
    let c;const stream=new ReadableStream({start(controller){c=controller;},cancel(reason){ac.abort(reason);}},
      {highWaterMark:1024*1024,size:chunk=>chunk.byteLength});
    start(new Response(stream,{headers:{'content-type':'text/event-stream'}}));
    try{
      await chatCompletions(w,data,owned,model,chunk=>{
        if(owned.aborted)return;
        if(c.desiredSize<=0){ac.abort(new Error('Stream consumer too slow'));return;}
        c.enqueue(enc.encode('data: '+JSON.stringify(chunk)+'\n\n'));
      });
      owned.throwIfAborted();c.enqueue(enc.encode('data: [DONE]\n\n'));c.close();
    }catch(err){c.error(err);throw err;}
  }).catch(fail).finally(()=>signal?.removeEventListener('abort',stop));
  return response;
}
let service;
const current=()=>service??=createHandler(globalThis.wasmAgentLaunchConfig??{});
function status(){try{return current().pool.status();}catch(err){return {state:'error',message:err.message};}}
export async function handleRequest(r){try{return await current().handle(r);}catch(err){
  if(r.signal?.aborted)throw err;return errorJson(err.status||500,{code:err.code||'local-llm-error',message:err.message});}}
globalThis.localLlm={status};globalThis.wasmAgentProxy?.onFetch(handleRequest);
globalThis.addEventListener?.('pagehide',()=>service?.pool.dispose(),{once:true});
if(typeof document!=='undefined'&&document.getElementById('model-list')){
  const $=id=>document.getElementById(id),state=status();
  $('status').textContent=state.message||(state.models?.length?'已讀取設定，模型將在使用時載入。':'請設定啟動參數並授權模型檔案。');
  for(const model of state.models||[]){const o=document.createElement('option');o.value=model.id;o.textContent=model.id+' ('+model.mode+')';$('model-list').append(o);}
  let active=null;
  const test=async decision=>{
    if(active)return;const ac=active=new AbortController();$('error').textContent='';
    const id=$('model-list').value,out=$(decision?'decision-output':'chat-output');out.textContent='載入模型並推論中…';
    try{
      const args=decision?{state:'The parcel is blue.',questions:{color:{type:'choice',instructions:'What color is the parcel?',criteria:{blue:'blue',red:'red'}}}}:
        {messages:[{role:'user',content:$('chat-input').value}],max_tokens:64,stream:true};
      const r=await handleRequest({method:'POST',url:'http://local/'+(decision?'systemone':'v1/chat/completions'),signal:ac.signal,
        body:new TextEncoder().encode(JSON.stringify({model:id,...args}))});
      if(!r.ok)throw Error((await r.json()).error.message);
      if(decision){out.textContent=JSON.stringify(await r.json(),null,2);}
      else{
        out.textContent='';const reader=r.body.getReader(),decoder=new TextDecoder();let pending='';
        while(true){
          const {done,value}=await reader.read();if(done)break;
          pending+=decoder.decode(value,{stream:true});const blocks=pending.split('\n\n');pending=blocks.pop();
          for(const block of blocks){const line=block.slice(6);if(line!=='[DONE]')out.textContent+=JSON.parse(line).choices?.[0]?.delta?.content||'';}
        }
      }
      $('status').textContent='模型 '+id+'：完成。';
    }catch(err){out.textContent='';$('error').textContent=ac.signal.aborted?'已取消。':err.message;}finally{active=null;}
  };
  $('load').onclick=async()=>{
    if(active)return;const ac=active=new AbortController();
    try{const {pool}=current(),m=pool.profile($('model-list').value);$('status').textContent='載入中：'+m.id;
      await pool.run(m,ac.signal,()=>undefined);$('status').textContent='已載入：'+m.id;$('error').textContent='';
    }catch(e){$('error').textContent=inferenceError(e).message;}finally{active=null;}
  };
  $('chat-send').onclick=()=>test(false);$('decision-test').onclick=()=>test(true);$('chat-cancel').onclick=()=>active?.abort();
}
