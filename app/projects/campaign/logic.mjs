// Only the listed dependencies cross role boundaries. The original draft is
// visible to compliance. Rejected drafts are withheld from copywriters.
export const stages = [
  [
    'account',
    [],
    'Account manager: state the business objective and conversion action in one sentence.',
  ],
  [
    'research',
    ['account'],
    'Audience researcher: identify one specific buyer objection as a hypothesis. One sentence.',
  ],
  [
    'strategy',
    ['account', 'research'],
    'Strategist: choose the workflow fact from evidence that best addresses the buyer objection. Return only its integer key.',
  ],
  [
    'creative',
    ['strategy'],
    'Creative director: write one concrete headline naming the product and use case. No quotation marks or claims of quality.',
  ],
  [
    'review',
    ['creative'],
    'Compliance editor: the listed violations are rejected. Recommend one verifiable workflow detail from the brief to use instead. No slogans, no quotes.',
  ],
  [
    'copy',
    ['creative', 'review', 'strategy'],
    'Copywriter: use the review to write original copy from the verified facts in the brief. Deliver two short sentences of concrete landing page copy. No headline, link or CTA.',
  ],
  [
    'art',
    ['creative', 'copy'],
    'Art director: Describe the scene for a photographer. Name the main subject, background and placement. No text or slogans.',
  ],
  [
    'seo',
    ['strategy'],
    'SEO editor: describe what users do with the product in one short search snippet. Mention the product name. Under 120 characters. No links.',
  ],
  [
    'social',
    ['strategy', 'art'],
    'Social editor: ask the reader which task they would try first and invite them to take the requested action. Two short LinkedIn sentences. No comparisons or performance claims. No links.',
  ],
  [
    'crm',
    ['creative', 'strategy'],
    'CRM editor: write an email subject on the first line, then a personal invitation to the recipient on the next line. No links.',
  ],
  [
    'pr',
    ['research', 'strategy'],
    'PR lead: suggest one specific reporting angle to a trade journalist about the buyer concern. No invented news or partners.',
  ],
  [
    'media',
    ['strategy', 'social', 'seo'],
    'Paid media planner: choose the percentage of paid budget for search, with the remainder for LinkedIn. Reply with a single whole number between 10 and 90.',
  ],
  [
    'analytics',
    ['account', 'media'],
    'Analytics lead: specify a conversion event and its rate formula. One sentence. No projected numbers.',
  ],
  [
    'producer',
    ['art', 'seo', 'social', 'crm', 'pr', 'analytics'],
    'Project manager: give three specific pre-launch checks, including a release blocker. Do not say the campaign has launched.',
  ],
].map(([id, needs, assignment]) => ({ id, needs, assignment }));

export function allocation(budget, percent) {
  if (
    !Number.isSafeInteger(budget) ||
    budget < 1 ||
    budget > 1000000000 ||
    !Number.isInteger(percent) ||
    percent < 10 ||
    percent > 90
  )
    throw Error('ui.team.invalid');
  const search = Math.round((budget * percent) / 100);
  return { search, linkedin: budget - search };
}

export function prohibited(text, terms) {
  const normalize = (s) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  return terms.filter((t) => normalize(t) && normalize(text).includes(normalize(t)));
}

// Keep the positioning evidence grounded even when a small model adds
// plausible-sounding conclusions to an otherwise accurate quotation.
function validate(id, text, terms, evidence) {
  if (!text || text.length > 500 || /[<>]/.test(text))
    return 'Return only a concise plain text deliverable, no markup.';
  if (id === 'strategy' && !Object.values(evidence).includes(text))
    return 'Reply with the number of one evidence item only, no explanations.';
  if (id === 'media' && !/^(?:[1-8]\d|90)%?$/.test(text))
    return 'Reply ONLY with an integer from 10 to 90.';
  if (id === 'seo' && text.length > 150) return 'Shorten to 150 characters or fewer.';
  if (id !== 'review' && prohibited(text, terms).length)
    return 'Remove the banned wording and all absolute claims.';
  return '';
}

const channels = ['copy', 'seo', 'social', 'crm', 'pr'];
function duplicateCopy(id, text, outputs) {
  if (!channels.includes(id)) return '';
  const normalize = (s) =>
    s
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\s\p{P}]+/gu, '');
  const candidate = normalize(text);
  if (id === 'seo' && candidate === normalize(outputs.get('creative')))
    return 'Describe the user workflow in a sentence, do not repeat the headline.';
  const duplicate = channels.some((key) => {
    if (!outputs.has(key)) return false;
    const prior = normalize(outputs.get(key));
    return prior && (prior === candidate || (prior.length >= 30 && candidate.includes(prior)));
  });
  return duplicate
    ? 'Write fresh wording tailored to your channel. Do not repeat the previous text: ' + text
    : '';
}

export async function runCampaign(input, done, ask, onProgress, signal) {
  const { brief, draft, budget, terms, cta } = input;
  allocation(budget, 50);
  const violations = prohibited(draft, terms);
  const outputs = new Map(done.map((step) => [step.id, step.text]));
  for (const { id, needs, assignment } of stages) {
    if (outputs.has(id)) continue;
    const handoffs = Object.fromEntries(needs.map((key) => [key, outputs.get(key)]));
    const request = { brief, cta, handoffs, assignment };
    if (id === 'strategy') {
      const sentences = brief
        .split(/(?<=[.!?])\s+|(?<=[。！？])|[\r\n]+/u)
        .map((s) => s.trim())
        .filter(Boolean);
      request.evidence = Object.fromEntries(sentences.map((s, i) => [i + 1, s]));
    }
    if (id === 'review') request.source = { draft, violations };
    if (id === 'copy' && draft && !violations.length) request.source = { draft };
    for (let attempt = 1; attempt <= 3; attempt++) {
      signal.throwIfAborted();
      onProgress({ id, attempt });
      const answer = (await ask(JSON.stringify(request))).trim();
      let text = ['creative', 'strategy'].includes(id)
        ? answer.replace(/^["“](.*)["”]$/u, '$1').trim()
        : answer;
      if (id === 'strategy' && Object.hasOwn(request.evidence, text)) text = request.evidence[text];
      // Pause takes effect before the next request. Keep the result just paid for.
      const correction =
        validate(id, text, terms, request.evidence) || duplicateCopy(id, text, outputs);
      if (correction) {
        request.correction = correction;
        if (id !== 'review') request.avoid = terms;
        if (attempt === 3) throw Error('ui.team.failed');
        continue;
      }
      const value = id === 'media' ? JSON.stringify(allocation(budget, parseInt(text, 10))) : text;
      outputs.set(id, value);
      onProgress({ id, attempt, text: value });
      break;
    }
  }
}

export function campaignPage(input, done, tr) {
  const t = (key) => tr('ui.team.' + key);
  const escape = (text) =>
    text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const output = Object.fromEntries(done.map(({ id, text }) => [id, text]));
  const money = JSON.parse(output.media);
  const title = escape(output.creative);
  const cta = escape(input.cta);
  const card = ({ id }) => {
    const text =
      id === 'media'
        ? `${t('budget')} ${input.budget} · ${t('search')} ${money.search} · LinkedIn ${money.linkedin}`
        : output[id];
    return `<section><small>${escape(t(id))}</small><p>${escape(text)}</p>${['crm', 'social'].includes(id) ? '<b>' + cta + '</b>' : ''}</section>`;
  };
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
 <style>*{box-sizing:border-box}body{font:17px/1.5 system-ui;color:#153144;background:#eff3f2;margin:0 auto;max-width:1150px;padding:3vw;overflow-wrap:anywhere}header,section{border-radius:18px;padding:clamp(18px,3vw,38px);break-inside:avoid}header{background:#123449;color:white}h1{font-size:clamp(26px,4vw,56px);line-height:1.1;letter-spacing:-.03em}b,small{font-weight:700;color:#08665e}header b,header small{color:#8cf5d7}main{display:grid;gap:14px;margin-top:14px;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr))}section{background:white}p{white-space:pre-wrap}</style></head><body>
 <header><small>${escape(t('internal'))}</small><h1>${title}</h1><p>${escape(output.copy)}</p><b>${cta}</b></header>
 <main>${stages
   .filter((s) => !['creative', 'copy', 'review'].includes(s.id))
   .map(card)
   .join('')}</main></body></html>`;
}
