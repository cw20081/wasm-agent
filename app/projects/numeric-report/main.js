import { designReport, reportPage } from './logic.mjs';
import { get, present, run, setup, tr, resumeForm } from '../shared.js';
const t = setup('report');
const form = document.querySelector('form');
resumeForm(form);
get('submit').onclick = async (event) => {
  event.preventDefault();
  if (!form.reportValidity()) return;
  const { task, sample } = Object.fromEntries(new FormData(form));
  get('error').textContent = '';
  get('submit').disabled = true;
  try {
    const schema = await designReport(task.trim(), sample.trim(), (input, index) => {
      get('submit').textContent = t(index ? 'retry' : 'working') + ' · ' + (index + 1) + '/3';
      return run('design', input);
    });
    present(reportPage(schema, tr));
  } catch (error) {
    get('error').textContent =
      error.message === 'ui.report.invalid' ? t('invalid') : tr('ui.docs.failed');
  } finally {
    get('submit').disabled = false;
    get('submit').textContent = t('build');
  }
};
