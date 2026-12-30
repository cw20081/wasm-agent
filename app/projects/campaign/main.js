import { campaignPage, prohibited, runCampaign, stages } from './logic.mjs';
import { get, present, run, setup, tr, resumeForm } from '../shared.js';
const t = setup('team');
const form = document.querySelector('form');
const saved = resumeForm(form);
const done = saved?.done || [];
let input = saved?.input;
const line = (parent, label, text) => {
  const section = document.createElement('section');
  const name = document.createElement('p'),
    body = document.createElement('p');
  name.textContent = t(label);
  body.textContent = text;
  section.dataset.role = label;
  section.append(name, body);
  get(parent).append(section);
};
for (const stage of stages) line('route', stage.id, stage.needs.map(t).join(' + ') || t('brief'));
get('progress').max = stages.length;
async function start() {
  const controller = new AbortController();
  get('pause').onclick = () => controller.abort();
  get('resume').hidden = true;
  get('pause').hidden = false;
  get('error').textContent = '';
  try {
    await runCampaign(
      input,
      done,
      (prompt) => run('assign', prompt),
      (step) => {
        get('status').textContent = t(step.id) + ' · ' + done.length + ' / ' + stages.length;
        if (!step.text) return;
        done.push(step);
        window.wasmAgentState.save({ input, done });
        draw(step);
        get('pause').scrollIntoView({ block: 'nearest' });
      },
      controller.signal,
    );
    finish();
  } catch {
    get('error').textContent = t(controller.signal.aborted ? 'paused' : 'failed');
    get('resume').hidden = false;
  } finally {
    get('pause').hidden = true;
  }
}
get('resume').onclick = start;
get('submit').onclick = (event) => {
  event.preventDefault();
  if (!form.reportValidity()) return;
  const values = Object.fromEntries(new FormData(form));
  input = {
    brief: values.brief.trim(),
    draft: values.draft.trim(),
    cta: values.cta.trim(),
    budget: Number(values.budget),
    terms: values.terms
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean),
  };
  if (!input.brief || !input.cta || prohibited(input.cta, input.terms).length) {
    get('error').textContent = t('invalid');
    return;
  }
  window.wasmAgentState.save({ input, done });
  showRun();
  start();
};
function draw(step) {
  get('progress').value = done.length;
  const money = step.id === 'media' && JSON.parse(step.text);
  line(
    'outputs',
    step.id,
    money ? t('search') + ' ' + money.search + ' · LinkedIn ' + money.linkedin : step.text,
  );
}
function finish() {
  get('status').textContent = t('internal') + ' · ' + done.length + ' / ' + stages.length;
  get('open').hidden = false;
  get('open').onclick = () => present(campaignPage(input, done, tr));
}
function showRun() {
  form.hidden = true;
  document.querySelector('.team-run').hidden = false;
  get('rejected').hidden = !prohibited(input.draft, input.terms).length;
}
if (input) {
  showRun();
  done.forEach(draw);
  get('pause').hidden = true;
  if (done.length === stages.length) finish();
  else {
    get('resume').hidden = false;
    get('status').textContent = t('paused') + ' · ' + done.length + ' / ' + stages.length;
  }
}
