// The document collection lives entirely in the dedicated worker. Only ranked
// snippets are copied to the page and the worker dies with the dialog.
const textFile =
  /\.(txt|md|markdown|rst|csv|tsv|log|rs|py|js|ts|jsx|tsx|go|java|sql|toml|yaml|yml|json|c|cpp|h|sh)$/i;
const privatePath = /(?:^|\/)(?:\.|node_modules\/|target\/|vendor\/|dist\/|credentials\b|secrets?\b)/i;

function* paragraphs(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let start = 1,
    block = '';
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (block && (!line.trim() || block.length + line.length >= 800)) {
      yield { line: start, text: block };
      block = '';
    }
    while (line.length > 800) {
      const end = /[\uD800-\uDBFF]/.test(line[799]) ? 799 : 800;
      yield { line: i + 1, text: line.slice(0, end) };
      line = line.slice(end);
    }
    if (!line.trim()) continue;
    if (!block) start = i + 1;
    block += (block ? '\n' : '') + line;
  }
  if (block) yield { line: start, text: block };
}

export async function collect(files) {
  const accepted = files.filter(
    (f) => textFile.test(f.name) && !privatePath.test(f.webkitRelativePath || f.name),
  );
  if (accepted.length > 200 || accepted.reduce((n, f) => n + f.size, 0) > 8 * 1024 * 1024)
    throw Error('ui.docs.limit');
  const chunks = [];
  let count = 0;
  for (const file of accepted) {
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    } catch {
      continue;
    }
    if (!text.trim() || text.includes('\0')) continue;
    const name = file.webkitRelativePath || file.name;
    for (const part of paragraphs(text)) {
      if (chunks.length >= 30000) throw Error('ui.docs.limit');
      chunks.push({ name, ...part });
    }
    count++;
  }
  return { chunks, count, skipped: files.length - count };
}

function* terms(text) {
  const normalized = text.normalize('NFKC').toLowerCase();
  // Keep identifiers separate from adjacent Han text, e.g. "VPN連線逾時".
  for (const [word] of normalized.matchAll(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}_])+/gu)) {
    if (!/^\p{Script=Han}/u.test(word) || word.length === 1) {
      yield word;
      continue;
    }
    const chars = [...word];
    for (let i = 1; i < chars.length; i++) yield chars[i - 1] + chars[i];
  }
}

// BM25 with a query-local vocabulary keeps memory bounded for code and logs.
export function rank(chunks, question) {
  const frequency = new Map([...terms(question)].map((t) => [t, 0]));
  const matches = [];
  let length = 0;
  for (const chunk of chunks) {
    const counts = new Map();
    let size = 0;
    for (const token of terms(chunk.text)) {
      size++;
      if (frequency.has(token)) counts.set(token, (counts.get(token) || 0) + 1);
    }
    length += size;
    if (!counts.size) continue;
    for (const token of counts.keys()) frequency.set(token, frequency.get(token) + 1);
    matches.push({ chunk, counts, size });
  }
  const average = length / chunks.length;
  for (const hit of matches) {
    hit.score = 0;
    for (const [token, n] of hit.counts) {
      const rarity = Math.log((chunks.length + 1) / (frequency.get(token) + 0.5));
      hit.score += (rarity * n * 2.2) / (n + 1.2 * (0.25 + (0.75 * hit.size) / average));
    }
  }
  return matches
    .sort((a, b) => b.score - a.score)
    .slice(0, 12)
    .map((hit) => hit.chunk);
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  let collection = [];
  self.onmessage = async ({ data }) => {
    if (data.files) {
      collection = [];
      try {
        const { chunks, count, skipped } = await collect(data.files);
        collection = chunks;
        self.postMessage({ count, skipped });
      } catch {
        self.postMessage({ error: 'ui.docs.limit' });
      }
    } else self.postMessage({ results: rank(collection, data.question) });
  };
}
