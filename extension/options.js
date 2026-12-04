const api = globalThis.browser ?? globalThis.chrome;
document.documentElement.lang = api.i18n.getUILanguage();
for (const element of document.querySelectorAll('[data-i18n]')) element.textContent = api.i18n.getMessage(element.dataset.i18n);
const field = document.getElementById('origins');
const status = document.getElementById('status');
void api.storage.local.get('appOrigins').then(({appOrigins = []}) => { field.value = appOrigins.join('\n'); });
document.getElementById('save').addEventListener('click', async () => {
  try {
    const origins = [...new Set(field.value.split(/\s+/).filter(Boolean).map(text => {
      const url = new URL(text);
      if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error(api.i18n.getMessage('ext_invalid_origin'));
      return url.origin;
    }))];
    await api.storage.local.set({appOrigins: origins});
    field.value = origins.join('\n'); status.textContent = api.i18n.getMessage('ext_saved');
  } catch (error) { status.textContent = error.message; }
});
