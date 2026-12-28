// Local LLM plugin: an ordinary HTTP request handler.
//
// The internal scheme binding (default llm:// -> http://) lives in this
// plugin's settings, not here: the broker matches non-http(s) requests
// against plugin settings, rewrites the scheme to http, and hands the
// plain HTTP request to this handler. This code never sees or parses the
// internal scheme; it answers http://local/v1/... with a wasm LLM
// (wllama = llama.cpp compiled to WebAssembly). Rename the scheme in
// settings and consumers use the new name; nothing here changes.
//
// The model ships as a SHA-256-pinned workspaceAsset in the manifest: the
// installer streams it to OPFS (the cache; no re-download on restart) and
// verifies the hash before the plugin ever runs. Runtime download from
// inside the frame is deliberately not used: the plugin network broker
// caps responses at 16 MiB and fails closed on redirects, so a GGUF
// cannot be fetched that way. Picking a different model means installing
// that model's manifest variant (same plugin id, replaces the package).
export const MODELS = [
  {
    id: 'smollm2-135m',
    name: 'SmolLM2-135M-Instruct Q4_K_M（預設；一般聊天模型，System 1 為模擬、非原生 decision）',
    kind: 'instruct',
    file: 'models/SmolLM2-135M-Instruct-Q4_K_M.gguf',
    url: 'https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/resolve/main/SmolLM2-135M-Instruct-Q4_K_M.gguf',
    sha256: '2e8040ceae7815abe0dcb3540b9995eaa1fa0d2ca9e797d0a635ae4433c68c2d',
    bytes: 105454432,
    nCtx: 4096,
    manifest: 'manifest.json',
  },
  {
    id: 'qwen2.5-1.5b',
    name: 'Qwen2.5-1.5B-Instruct Q4_K_M（一般聊天模型，System 1 為模擬、非原生 decision）',
    kind: 'instruct',
    file: 'models/Qwen2.5-1.5B-Instruct-Q4_K_M.gguf',
    url: 'https://huggingface.co/bartowski/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/Qwen2.5-1.5B-Instruct-Q4_K_M.gguf',
    sha256: '1adf0b11065d8ad2e8123ea110d1ec956dab4ab038eab665614adba04b6c3370',
    bytes: 986048768,
    nCtx: 16384,
    manifest: 'manifest-qwen2.5-1.5b.json',
  },
  {
    id: 'laya-q8',
    name: 'Laya Q8_0（decision 模型，原生 createSystemOne，不能聊天）',
    kind: 'decision',
    file: 'models/Laya-Q8_0.gguf',
    url: 'https://huggingface.co/ggml-org/Laya-GGUF/resolve/main/Laya-Q8_0.gguf',
    sha256: 'ac6a51fd7a7907bc9dd61e85f7e6b989f57a635e2232a8f0345f5c51ca6cb3ea',
    bytes: 449397728,
    nCtx: 4096,
    manifest: 'manifest-decision.json',
  },
];
// Pinned wllama 4.1.0 assets (SHA-256 in manifest workspaceAssets).
const WLLAMA_JS = './wllama/index.js';
const WLLAMA_WASM = './wllama/wllama.wasm';

export const formatBytes = bytes =>
  bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GiB`
    : `${(bytes / 1024 ** 2).toFixed(0)} MiB`;
// Honest download-time range at two reference speeds, not a promise.
export const downloadEstimate = bytes => {
  const at = mbps => {
    const seconds = bytes * 8 / (mbps * 1e6);
    return seconds < 90 ? `${Math.ceil(seconds)} 秒` : `${(seconds / 60).toFixed(1)} 分鐘`;
  };
  return `下載約 ${at(50)}（50 Mbps）～${at(10)}（10 Mbps）`;
};

// Plain-language error classification: every failure names its cause and
// what to do, never a bare code or a silent empty reply.
export function classifyError(error) {
  const raw = String(error?.message || error || 'unknown error');
  const rules = [
    [/quota/i, 'storage-quota', '瀏覽器儲存空間不足（配額已滿），模型存不下。清出空間或改裝較小的模型 manifest。'],
    [/sha-256|mismatch|size/i, 'model-integrity', '模型檔案完整性檢查失敗（大小或 SHA-256 不符），拒絕載入。重新安裝 plugin 讓安裝器重新下載驗證。'],
    [/not a decision model/i, 'not-decision', '目前載入的不是 decision 模型，不能走原生 createSystemOne；已改用 instruct 約束生成，或安裝 manifest-decision.json。'],
    [/context|too long|exceed/i, 'context-overflow', '輸入太長，超過模型 context 上限。縮短 state/prompt，或換 context 較大的模型。'],
    [/memory|\boom\b|out of memory|allocation|abort\(\)/i, 'out-of-memory', '瀏覽器分頁記憶體不足，模型載入或生成失敗。關掉其他分頁，或改用較小的模型。'],
    [/abort|cancel/i, 'cancelled', '請求已取消。'],
    [/webgpu|gpu/i, 'gpu-unavailable', 'WebGPU 不可用或初始化失敗；本 plugin 預設走 CPU，不受影響的部分照常運作。'],
  ];
  for (const [pattern, code, message] of rules)
    if (pattern.test(raw)) return { code, message, detail: raw };
  return { code: 'local-llm-error', message: `本機模型失敗：${raw}`, detail: raw };
}

let engine = null; // Promise<Wllama>
let state = 'idle'; // idle | loading | ready | error
let lastError = '';
let bundled = null; // catalog entry whose file is in this package
let probeDone = null;

const storedSelection = () => {
  try { return globalThis.localStorage?.getItem('local-llm-model') || null; }
  catch { return null; }
};
const selectedModel = () =>
  MODELS.find(model => model.id === storedSelection()) || bundled || MODELS[0];

async function probeBundled() {
  if (!probeDone) {
    probeDone = (async () => {
      for (const model of MODELS) {
        try {
          const res = await fetch(`./${model.file}`, { method: 'HEAD' });
          if (res.ok) { bundled = model; return model; }
        } catch { /* not in this package */ }
      }
      return null;
    })();
  }
  return probeDone;
}

function status() {
  const selected = selectedModel();
  return {
    state, error: lastError,
    model: bundled?.id || '', bundled: bundled?.id || '',
    selected: selected.id, kind: bundled?.kind || '',
    nCtx: bundled?.nCtx || 0,
  };
}
globalThis.localLlm = { status, models: () => MODELS };

async function ensureEngine(onPhase) {
  const model = await probeBundled();
  if (!model) {
    const failure = classifyError('model file missing from package');
    failure.message = '這個 plugin 套件裡沒有模型檔案。請用 examples/local-llm 的 manifest（或其變體）重新安裝，安裝器會下載並驗證模型。';
    throw Object.assign(Error(failure.message), { classified: failure });
  }
  const selected = selectedModel();
  if (selected.id !== model.id) {
    const failure = {
      code: 'model-mismatch',
      message: `你選了「${selected.name}」，但這個套件內建的是「${model.name}」。` +
        `要換模型請安裝 examples/local-llm/${selected.manifest}（同 plugin id，會取代目前套件，模型 ${formatBytes(selected.bytes)}，${downloadEstimate(selected.bytes)}），或把選擇改回內建模型。`,
    };
    throw Object.assign(Error(failure.message), { classified: failure });
  }
  if (!engine) {
    state = 'loading';
    lastError = '';
    engine = (async () => {
      onPhase?.(`載入 wllama wasm 引擎…`);
      const { Wllama } = await import(WLLAMA_JS);
      // The frame origin is opaque, so a relative wasm path is not a valid
      // URL for wllama; hand it a blob URL of the pinned package asset.
      const wasmRes = await fetch(WLLAMA_WASM);
      if (!wasmRes.ok) throw Error(`wllama wasm asset missing (HTTP ${wasmRes.status})`);
      const wasmUrl = URL.createObjectURL(await wasmRes.blob());
      const wllama = new Wllama({ default: wasmUrl });
      onPhase?.(`讀取模型 ${model.name}（${formatBytes(model.bytes)}，已快取在 OPFS）…`);
      const res = await fetch(`./${model.file}`);
      if (!res.ok) throw Error(`model file missing from package (HTTP ${res.status})`);
      const blob = await res.blob();
      if (blob.size !== model.bytes)
        throw Error(`model size mismatch: expected ${model.bytes}, got ${blob.size}`);
      // n_ctx is explicit: wllama defaults to 1024, which any real agent
      // prompt overflows. n_parallel 1 serializes chat/decision on the one
      // context. Decision models read the whole prompt in one batch, so
      // their batch must cover the context.
      onPhase?.(`初始化模型（n_ctx=${model.nCtx}，CPU）…`);
      await wllama.loadModel([blob], {
        n_ctx: model.nCtx,
        n_parallel: 1,
        n_threads: Math.max(1, Math.min(8, navigator.hardwareConcurrency || 2)),
        ...(model.kind === 'decision'
          ? { n_batch: model.nCtx, n_ubatch: model.nCtx }
          : { n_batch: 2048, n_ubatch: 2048 }),
      });
      state = 'ready';
      return wllama;
    })().catch(error => {
      state = 'error';
      lastError = (error.classified || classifyError(error)).message;
      engine = null;
      throw error;
    });
  }
  return engine;
}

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
async function chatCompletions(wllama, body, signal) {
  if (bundled?.kind === 'decision') {
    return errorJson(400, {
      code: 'decision-model-no-chat',
      message: '目前內建的是 decision 模型（只答 System 1 決策題，不能聊天）。聊天請安裝 manifest.json 或 manifest-qwen2.5-1.5b.json。',
    });
  }
  if (!Array.isArray(body.messages) || !body.messages.length)
    return errorJson(400, { code: 'invalid-request', message: 'chat 請求缺少 messages 陣列。' });
  const params = { abortSignal: signal };
  for (const field of CHAT_FIELDS) if (body[field] !== undefined) params[field] = body[field];
  let undisclosed = [];
  let fullCatalogue = null;
  if (params.tools) {
    fullCatalogue = compactCatalogue(params.tools);
    params.tools = compactTools(params.tools, body.messages, bundled?.nCtx || 0);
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
    if (!body.stream) return json(200, response);
    const message = response?.choices?.[0]?.message || {};
    const chunk = { ...response, choices: [{ index: 0,
      delta: { role: 'assistant', content: message.content || '',
        ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}) },
      finish_reason: response?.choices?.[0]?.finish_reason || 'stop' }] };
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  }
  const stream = await wllama.createChatCompletion({ ...params, stream: true });
  const encoder = new TextEncoder();
  const sse = new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await stream.next();
        if (done) {
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        } else {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
        }
      } catch (error) {
        controller.error(error);
      }
    },
    cancel() { stream.return?.(); },
  });
  return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
}

// SystemOne decision shape {state, questions} -> {answers}. Two paths:
// 1. Decision GGUF loaded: wllama.createSystemOne answers natively with
//    probabilities/confidence (verified: it rejects non-decision models
//    with "This model is not a decision model").
// 2. Plain instruct GGUF: one grammar-constrained (json_schema) chat call
//    per question; probabilities are synthesized from the chosen label, so
//    confidence is nominal, not calibrated. Prefer path 1 for routing.
async function systemOne(wllama, body, signal) {
  const names = Object.keys(body.questions || {});
  if (!names.length || body.state === undefined)
    return errorJson(400, { code: 'invalid-request', message: 'System 1 請求需要 state 與至少一題 questions。' });
  for (const name of names) {
    const q = body.questions[name];
    if (q?.type === 'choice' && Object.keys(q.criteria || {}).length < 2)
      return errorJson(400, { code: 'invalid-request', message: `choice 題「${name}」至少需要兩個選項。` });
  }
  if (bundled?.kind === 'decision') {
    const { state: decisionState, questions } = body;
    return json(200, await wllama.createSystemOne({ state: decisionState, questions }));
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
  return json(200, { model: bundled?.id || 'local-llm', simulated: true, native: false, answers, usage: { input_tokens: 0, output_tokens: 0 } });
}

async function handleRequest({ method, url, body, signal }) {
  const path = new URL(url).pathname;
  if (method === 'GET' && path.endsWith('/models')) {
    await probeBundled();
    return json(200, {
      object: 'list',
      data: bundled ? [{ id: bundled.id, object: 'model', owned_by: 'local-llm' }] : [],
    });
  }
  if (method === 'GET' && (path.endsWith('/health') || path === '/')) {
    await probeBundled();
    return json(200, status());
  }
  if (method !== 'POST')
    return errorJson(405, { code: 'method-not-allowed', message: `本機 LLM 只接受 POST（/v1/chat/completions、/systemone）與 GET /v1/models，收到 ${method}。` });
  let parsed;
  try { parsed = JSON.parse(new TextDecoder().decode(body || new Uint8Array())); }
  catch { return errorJson(400, { code: 'invalid-json', message: '請求 body 不是有效 JSON。' }); }
  let wllama;
  try { wllama = await ensureEngine(); }
  catch (error) {
    return errorJson(503, error.classified || classifyError(error));
  }
  try {
    if (path.endsWith('/chat/completions')) return await chatCompletions(wllama, parsed, signal);
    if (path.endsWith('/systemone')) return await systemOne(wllama, parsed, signal);
    if (path.endsWith('/embeddings'))
      return errorJson(501, {
        code: 'embeddings-not-enabled',
        message: '這個 plugin 以聊天/決策模式載入模型，embeddings 需要以 embeddings 模式另外載入，目前未啟用。',
      });
    return errorJson(404, {
      code: 'unknown-path',
      message: `本機 LLM 沒有 ${path} 這個路徑。可用：POST /v1/chat/completions、POST /systemone、GET /v1/models。`,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return errorJson(500, error.classified || classifyError(error));
  }
}

if (typeof globalThis.wasmAgentProxy !== 'undefined')
  globalThis.wasmAgentProxy.onFetch(handleRequest);

// --- plugin page UI -------------------------------------------------------
if (typeof document !== 'undefined' && document.getElementById('model-list')) {
  const $ = id => document.getElementById(id);
  const render = async () => {
    await probeBundled();
    const selected = selectedModel();
    $('model-list').innerHTML = MODELS.map(model => `
      <label style="display:block;margin:.4em 0">
        <input type="radio" name="model" value="${model.id}" ${model.id === selected.id ? 'checked' : ''}>
        <strong>${model.name}</strong><br>
        <small>${formatBytes(model.bytes)}・${downloadEstimate(model.bytes)}・n_ctx=${model.nCtx}・
        ${model.id === bundled?.id ? '✅ 本套件內建（已下載快取）' : `安裝 ${model.manifest} 切換`}</small>
      </label>`).join('');
    for (const radio of document.querySelectorAll('input[name=model]'))
      radio.addEventListener('change', () => {
        try { localStorage.setItem('local-llm-model', radio.value); } catch {}
        render();
      });
    $('status').textContent =
      `狀態：${state}${bundled ? `・內建模型 ${bundled.id}` : '・套件內無模型'}${lastError ? `・錯誤：${lastError}` : ''}`;
  };
  let chatAbort = null;
  $('load').addEventListener('click', async () => {
    $('error').textContent = '';
    try {
      await ensureEngine(phase => { $('status').textContent = phase; });
      $('status').textContent = `狀態：ready・${bundled.id} 已載入（n_ctx=${bundled.nCtx}）`;
    } catch (error) {
      $('error').textContent = (error.classified || classifyError(error)).message;
      render();
    }
  });
  $('chat-send').addEventListener('click', async () => {
    $('error').textContent = '';
    $('chat-output').textContent = '';
    chatAbort = new AbortController();
    try {
      const wllama = await ensureEngine(phase => { $('status').textContent = phase; });
      const stream = await wllama.createChatCompletion({
        messages: [{ role: 'user', content: $('chat-input').value }],
        max_tokens: 256, stream: true, abortSignal: chatAbort.signal,
      });
      for await (const chunk of stream)
        $('chat-output').textContent += chunk.choices?.[0]?.delta?.content || '';
      $('status').textContent = '狀態：ready・串流完成';
    } catch (error) {
      $('error').textContent = chatAbort.signal.aborted
        ? '已取消生成。' : (error.classified || classifyError(error)).message;
    }
  });
  $('chat-cancel').addEventListener('click', () => chatAbort?.abort());
  $('decision-test').addEventListener('click', async () => {
    $('error').textContent = '';
    $('decision-output').textContent = '決策中…';
    try {
      const wllama = await ensureEngine(phase => { $('status').textContent = phase; });
      const response = await systemOne(wllama, {
        state: 'The parcel is blue, and the fruit is a banana.',
        questions: {
          color: { type: 'choice', instructions: 'What color is the parcel?', criteria: { blue: 'The parcel is blue', red: 'The parcel is red' } },
          fruit: { type: 'choice', instructions: 'What fruit is mentioned?', criteria: { apple: 'The fruit is an apple', banana: 'The fruit is a banana' } },
        },
      });
      $('decision-output').textContent = await response.text();
    } catch (error) {
      $('decision-output').textContent = '';
      $('error').textContent = (error.classified || classifyError(error)).message;
    }
  });
  render();
}

export { handleRequest, systemOne, chatCompletions, probeBundled, status };
