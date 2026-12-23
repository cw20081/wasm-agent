// Local LLM connection-proxy plugin (interface shape, verified 2026-12-23).
//
// Claims llm:// in the manifest. The host rewrites llm://local/v1/... to
// http://local/v1/... and hands the plain HTTP request here; this handler
// answers it with a wasm LLM (wllama = llama.cpp compiled to WebAssembly)
// instead of a network connection. Every HTTP consumer can then use the
// local model with no new host interface:
//   - LLM provider Base URL:  llm://local/v1        (OpenAI chat shape)
//   - System 1 endpoint:      llm://local/systemone (decision shape)
//   - other plugins / guest:  fetch('llm://local/v1/chat/completions')
//
// Model loading, download and caching are the plugin's own business, the
// same way login/tunnel are a proxy plugin's own business. Configure the
// GGUF URL + expected SHA-256 in MODEL below; the download goes through
// the host network broker (origin authorization applies) and the bytes are
// hash-checked before load. OPFS caching is wllama's loadModelFromUrl
// default; note small storage quotas can reject large models there, in
// which case fetch + loadModel([blob]) is the fallback used by the probe.
const MODEL = {
  // SmolLM2-135M-Instruct Q4_K_M, 105,454,432 bytes. Proof-of-interface
  // size only; use a 1-3B instruct GGUF for real System 1 quality, or a
  // decision GGUF (LFM3-D1 / CLEF family) for native createSystemOne.
  url: 'https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/resolve/main/SmolLM2-135M-Instruct-Q4_K_M.gguf',
  sha256: '2e8040ceae7815abe0dcb3540b9995eaa1fa0d2ca9e797d0a635ae4433c68c2d',
  nCtx: 4096,
};
// Pinned wllama 4.1.0 assets (SHA-256 in manifest workspaceAssets).
const WLLAMA_JS = './wllama/index.js';
const WLLAMA_WASM = './wllama/wllama.wasm';

let engine = null; // Promise<Wllama>
let state = 'idle'; // idle | loading | ready | error
let lastError = '';

async function sha256Hex(buf) {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function ensureEngine() {
  if (!engine) {
    state = 'loading';
    engine = (async () => {
      const { Wllama } = await import(WLLAMA_JS);
      const wllama = new Wllama({ default: WLLAMA_WASM });
      const res = await fetch(MODEL.url);
      if (!res.ok) throw new Error(`model download HTTP ${res.status}`);
      const bytes = await res.arrayBuffer();
      if ((await sha256Hex(bytes)) !== MODEL.sha256) {
        throw new Error('model SHA-256 mismatch; refusing to load');
      }
      await wllama.loadModel([new Blob([bytes])], { n_ctx: MODEL.nCtx });
      state = 'ready';
      return wllama;
    })().catch((e) => {
      state = 'error';
      lastError = String(e && e.message || e);
      engine = null;
      throw e;
    });
  }
  return engine;
}

globalThis.localLlm = {
  status() { return { state, scheme: 'llm', error: lastError }; },
};

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status, headers: { 'content-type': 'application/json' },
  });
}

// OpenAI chat completions, streaming as SSE when stream:true. The host
// proxy transport pulls the Response body with backpressure and forwards
// cancellation to `signal`; abortSignal stops generation in wllama.
async function chatCompletions(wllama, body, signal) {
  const params = { ...body, abortSignal: signal };
  if (!body.stream) {
    return json(200, await wllama.createChatCompletion(params));
  }
  const stream = await wllama.createChatCompletion({ ...params, stream: true });
  const encoder = new TextEncoder();
  const sse = new ReadableStream({
    async pull(controller) {
      const { value, done } = await stream.next();
      if (done) {
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      } else {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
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
//    per request; probabilities are synthesized from the chosen label, so
//    confidence is nominal, not calibrated. Prefer path 1 for routing.
async function systemOne(wllama, body, signal) {
  try {
    return json(200, await wllama.createSystemOne(body));
  } catch (e) {
    if (!/not a decision model/i.test(String(e))) throw e;
  }
  const names = Object.keys(body.questions || {});
  const properties = {};
  for (const name of names) {
    const q = body.questions[name];
    properties[name] = q.type === 'choice'
      ? { type: 'string', enum: Object.keys(q.criteria || {}) }
      : { type: 'number' };
  }
  const prompt = [
    `State: ${typeof body.state === 'string' ? body.state : JSON.stringify(body.state)}`,
    ...names.map((n) => {
      const q = body.questions[n];
      const options = q.type === 'choice' ? ` Options: ${Object.keys(q.criteria || {}).join(', ')}.` : '';
      return `Question "${n}": ${q.instructions}.${options}`;
    }),
    'Reply with only the JSON object.',
  ].join('\n');
  const res = await wllama.createChatCompletion({
    messages: [{ role: 'user', content: prompt }],
    max_tokens: 128, temperature: 0, abortSignal: signal,
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'systemone', strict: true,
        schema: { type: 'object', properties, required: names },
      },
    },
  });
  const picked = JSON.parse(res.choices[0].message.content);
  const answers = {};
  for (const name of names) {
    const q = body.questions[name];
    if (q.type === 'choice') {
      const probabilities = {};
      for (const k of Object.keys(q.criteria || {})) probabilities[k] = k === picked[name] ? 1 : 0;
      answers[name] = { type: 'choice', choice: picked[name], probabilities, confidence: 1 };
    } else {
      answers[name] = { type: q.type, score: Number(picked[name]), legend: {}, probabilities: {}, confidence: 1 };
    }
  }
  return json(200, { model: 'local-llm', answers, usage: { input_tokens: 0, output_tokens: 0 } });
}

wasmAgentProxy.onFetch(async ({ method, url, body, signal }) => {
  const path = new URL(url).pathname;
  if (method !== 'POST') return json(405, { error: 'POST only' });
  let parsed;
  try { parsed = JSON.parse(new TextDecoder().decode(body || new Uint8Array())); }
  catch { return json(400, { error: 'invalid JSON body' }); }
  let wllama;
  try { wllama = await ensureEngine(); }
  catch (e) { return json(503, { error: `local model not ready: ${lastError || e}` }); }
  try {
    if (path.endsWith('/chat/completions')) return await chatCompletions(wllama, parsed, signal);
    if (path.endsWith('/systemone')) return await systemOne(wllama, parsed, signal);
    if (path.endsWith('/embeddings')) return json(200, await wllama.createEmbedding(parsed));
    return json(404, { error: `unknown local-llm path ${path}` });
  } catch (e) {
    if (signal && signal.aborted) throw e;
    return json(500, { error: String(e && e.message || e) });
  }
});
