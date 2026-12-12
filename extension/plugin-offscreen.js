// Chrome MV3 offscreen document: service workers cannot spawn Workers,
// so ticket-scoped headless WASM plugins run here in the same sandboxed
// binary-plugin worker the foreground and Firefox event page use. Only
// the extension's own background script can message this document; the
// ticket scope check already happened custodian-side.
import {custodianPluginCall} from './plugin-host.js';
import {custodianJavascriptCall} from './custodian.js';

const api = globalThis.browser ?? globalThis.chrome;
api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'wasm-agent-plugin-run-v1') return;
  if (sender.id !== api.runtime.id || sender.tab) return;
  custodianPluginCall({bundle: message.bundle, tool: message.tool, args: message.args, ticketId: message.ticketId})
    .then(result => sendResponse({result}))
    .catch(error => sendResponse({error: String(error?.message ?? error).slice(0, 300)}));
  return true;
});
api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'wasm-agent-js-run-v1') return;
  if (sender.id !== api.runtime.id || sender.tab) return;
  custodianJavascriptCall(message.request)
    .then(result => sendResponse({result}))
    .catch(error => sendResponse({error: String(error?.message ?? error).slice(0, 300)}));
  return true;
});
