import React from 'react';
import '@mantine/core/styles.css';
import {createRoot} from 'react-dom/client';
import {HtmlApp} from './html-app.jsx';

// Authentication, chat and settings have one UI and one credential-owning client.
// The editor and independently installed plugins share the panel protocol.
document.documentElement.dataset.ui='html';
globalThis.wasmAgentUi='html';
const root=document.getElementById('app');
async function start(){
 const [runtime,i18n]=await Promise.all([
  import(new URL('./runtime/browser_client.js',document.baseURI).href),
  import(new URL('./i18n.js',document.baseURI).href),
 ]);
 globalThis.wasmAgentTranslate=(...args)=>i18n.t(...args);
 await runtime.default();
 createRoot(root).render(<HtmlApp AcpClient={runtime.AcpClient} i18n={i18n}/>);
}
start().catch(error=>{
 console.error('Application startup failed',error);
 root.textContent=globalThis.wasmAgentTranslate?.('ui.startup.failed')||'ui.startup.failed';
 root.setAttribute('role','alert');
});
