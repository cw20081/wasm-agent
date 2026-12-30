import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allocation,
  prohibited,
  stages,
  campaignPage,
  runCampaign,
} from '../../app/projects/campaign/logic.mjs';

const input = {
  brief: 'Accepted',
  draft: '100% secure',
  terms: ['100% secure'],
  cta: 'Contact us',
  budget: 101,
};
const record = (done) => (step) => {
  if (step.text) done.push(step);
};
const respond = (request) => {
  const { assignment } = JSON.parse(request);
  const { id } = stages.find((s) => s.assignment === assignment);
  if (id === 'media') return '43%';
  return id === 'strategy' ? '1' : 'Accepted ' + id;
};
test('budget preserves whole units and rejects invalid weights', () => {
  assert.deepEqual(allocation(101, 43), { search: 43, linkedin: 58 });
  for (const n of [5, 99, 38.8, NaN]) assert.throws(() => allocation(101, n));
  assert.deepEqual(prohibited('１００％ SECURE', input.terms), input.terms);
});
test('failed handoff blocks downstream delivery and resumes without rerunning accepted work', async () => {
  const done = [];
  let count = 0;
  await assert.rejects(
    runCampaign(
      input,
      done,
      async (req) => (++count === 4 ? Promise.reject(Error('offline')) : respond(req)),
      record(done),
      new AbortController().signal,
    ),
    /offline/,
  );
  assert.deepEqual(
    done.map((s) => s.id),
    ['account', 'research', 'strategy'],
  );
  await runCampaign(
    input,
    done,
    async (req) => {
      count++;
      return respond(req);
    },
    record(done),
    new AbortController().signal,
  );
  assert.equal(count, stages.length + 1);
  assert.deepEqual(
    done.map((s) => s.id),
    stages.map((s) => s.id),
  );
});
test('copywriter receives compliance notes and only corrected text reaches channels', async () => {
  const done = [];
  const ask = async (req) => {
    const { assignment, source, handoffs, correction } = JSON.parse(req);
    const stage = stages.find((s) => s.assignment === assignment);
    assert.deepEqual(Object.keys(handoffs), stage.needs);
    if (stage.id === 'review') return 'Remove 100% secure';
    if (stage.id === 'copy') {
      assert.equal(handoffs.review, 'Remove 100% secure');
      assert(!source);
      return correction ? 'Test a local deployment' : '100% secure';
    }
    if (stage.needs.includes('copy')) assert.equal(handoffs.copy, 'Test a local deployment');
    assert(!source);
    return respond(req);
  };
  await runCampaign(input, done, ask, record(done), new AbortController().signal);
  assert.equal(done.find((s) => s.id === 'copy').attempt, 2);
  const html = campaignPage(input, done, (k) => k);
  assert(!html.includes(input.draft));
  assert(html.includes('Test a local deployment'));
});
test('invalid answers cannot advance and abort prevents further inference', async () => {
  const calls = [];
  const ask = async (r) => {
    calls.push(r);
    return input.draft;
  };
  await assert.rejects(
    runCampaign(input, [], ask, () => {}, new AbortController().signal),
    /ui.team.failed/,
  );
  assert.equal(calls.length, 3);
  const ctrl = new AbortController();
  const done = [];
  await assert.rejects(
    runCampaign(
      input,
      done,
      async (r) => {
        ctrl.abort();
        return respond(r);
      },
      record(done),
      ctrl.signal,
    ),
    /abort/i,
  );
  assert.deepEqual(
    done.map((s) => s.id),
    ['account'],
  );
});

test('only reviewers and writers see clean drafts and exported text is escaped', async () => {
  const clean = { ...input, draft: 'Ask one question', cta: 'Learn & explore <pilot>' };
  const done = [];
  await runCampaign(
    clean,
    done,
    async (req) => {
      const { assignment, source, correction } = JSON.parse(req);
      const { id } = stages.find((s) => s.assignment === assignment);
      if (['review', 'copy'].includes(id)) assert.equal(source.draft, clean.draft);
      else assert(!source);
      if (id === 'seo' && !correction) return 'A'.repeat(151);
      if (id === 'social' && !correction) return '<script>alert(1)</script>';
      if (id === 'media' && !correction) return '30 + 80';
      return respond(req);
    },
    record(done),
    new AbortController().signal,
  );
  assert.deepEqual(
    done.filter((s) => s.attempt === 2).map((s) => s.id),
    ['seo', 'social', 'media'],
  );
  const html = campaignPage(clean, done, (k) => k);
  assert(!html.includes('<script'));
  assert(html.includes('Learn &amp; explore &lt;pilot&gt;'));
});

test('unsupported positioning claims never reach creative or PR', async () => {
  const done = [];
  const ask = async (req) => {
    const { assignment, handoffs, correction } = JSON.parse(req);
    const { id } = stages.find((s) => s.assignment === assignment);
    if (id === 'strategy') {
      return correction ? '1' : 'Accepted enterprise pilot ensuring security and compliance.';
    }
    if (handoffs.strategy) assert.equal(handoffs.strategy, input.brief);
    return respond(req);
  };
  await runCampaign(input, done, ask, record(done), new AbortController().signal);
  assert.equal(done.find((s) => s.id === 'strategy').attempt, 2);
});

test('channel teams must replace duplicate or embedded landing page copy', async () => {
  const done = [];
  const copy = 'Ask a question using a document you select.';
  await runCampaign(
    input,
    done,
    async (req) => {
      const { assignment, correction } = JSON.parse(req);
      const { id } = stages.find((s) => s.assignment === assignment);
      if (id === 'copy') return copy;
      if (!correction && id === 'social') return 'News! ' + copy;
      if (!correction && id === 'seo') return copy.toUpperCase();
      return respond(req);
    },
    record(done),
    new AbortController().signal,
  );
  assert.deepEqual(
    done.filter((s) => s.attempt === 2).map((s) => s.id),
    ['seo', 'social'],
  );
});

test('search snippet cannot be a copy of the campaign headline', async () => {
  const done = [];
  await runCampaign(
    input,
    done,
    async (req) => {
      const { assignment, correction } = JSON.parse(req);
      if (assignment.startsWith('SEO') && !correction) return 'Accepted creative';
      return respond(req);
    },
    record(done),
    new AbortController().signal,
  );
  assert.equal(done.find((s) => s.id === 'seo').attempt, 2);
});
