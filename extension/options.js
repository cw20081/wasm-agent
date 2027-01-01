import {normalizeAppOrigin} from './origins.js';
import './browser-page.js';

const api = globalThis.browser ?? globalThis.chrome;
// The browser's general i18n fallback may treat other Chinese regions as zh-TW.
// Load only our explicitly selected, packaged catalog.
const locale = (api.i18n.getUILanguage() || '').toLowerCase() === 'zh-tw' ? 'zh_TW' : 'en';
const response = await fetch(api.runtime.getURL(`_locales/${locale}/messages.json`));
if (!response.ok) throw new Error('Unable to load extension locale');
const catalog = await response.json();
const message = key => catalog[key]?.message ?? key;
const toggle = document.getElementById('control-toggle');
const controlStatus = document.getElementById('control-status');
function showControl(state) {
  const paused = state?.paused === true;
  toggle.dataset.paused = String(paused);
  toggle.textContent = message(paused ? 'ext_control_resume' : 'ext_control_pause');
  controlStatus.textContent = message(paused ? 'ext_control_paused' : 'ext_control_active');
  toggle.disabled = false;
}
api.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.browserControl) showControl(changes.browserControl.newValue);
});
void api.storage.local.get('browserControl').then(({browserControl}) => showControl(browserControl));
toggle.addEventListener('click', async () => {
  toggle.disabled = true;
  try {
    const paused = toggle.dataset.paused !== 'true';
    await api.storage.local.set({browserControl:{paused, epoch:crypto.randomUUID()}});
  } catch (error) {
    controlStatus.textContent = error.message;
    toggle.disabled = false;
  }
});
document.documentElement.lang = locale === 'zh_TW' ? 'zh-Hant' : 'en';
for (const element of document.querySelectorAll('[data-i18n]')) element.textContent = message(element.dataset.i18n);
const field = document.getElementById('origins');
const status = document.getElementById('status');
void api.storage.local.get('appOrigins').then(({appOrigins = []}) => { field.value = appOrigins.join('\n'); });
document.getElementById('save').addEventListener('click', async () => {
  try {
    const origins = [...new Set(field.value.split(/\s+/).filter(Boolean).map(text => {
      const origin = normalizeAppOrigin(text);
      if (!origin) throw new Error(message('ext_invalid_origin'));
      return origin;
    }))];
    await api.storage.local.set({appOrigins: origins});
    field.value = origins.join('\n'); status.textContent = message('ext_saved');
  } catch (error) { status.textContent = error.message; }
});
const riskEnabled = document.getElementById('risk-enabled');
const riskStatus = document.getElementById('risk-status');
const riskFields = Object.fromEntries(['personal','transaction','transactionExact','search'].map(key => [key, document.getElementById('risk-' + key)]));
const showRisk = policy => {
  riskEnabled.checked = policy?.enabled !== false;
  for (const [key, field] of Object.entries(riskFields)) field.value = policy?.[key] ?? globalThis.wasmAgentBrowserRiskDefaults[key];
};
void api.storage.local.get('browserRiskPolicy').then(({browserRiskPolicy}) => showRisk(browserRiskPolicy));
document.getElementById('risk-save').addEventListener('click', async () => {
  try {
    const policy = {enabled:riskEnabled.checked};
    for (const [key, field] of Object.entries(riskFields)) {
      if (!field.value.trim() || field.value.length > 4096) throw Error(message('ext_risk_invalid'));
      new RegExp(field.value, 'i');
      policy[key] = field.value;
    }
    await api.storage.local.set({browserRiskPolicy:policy});
    riskStatus.textContent = message('ext_saved');
  } catch { riskStatus.textContent = message('ext_risk_invalid'); }
});
document.getElementById('risk-reset').addEventListener('click', () => { showRisk(); riskStatus.textContent = ''; });
