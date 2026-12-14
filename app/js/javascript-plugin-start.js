import {connectJavascriptPlugin} from './javascript-plugin.js';

const script = document.querySelector('script[data-wasm-agent-javascript]');
if (!script?.dataset.config) throw Error('Missing plugin configuration');
const response = await fetch(new URL(script.dataset.config, globalThis.wasmAgentWorkspaceBase || document.baseURI), {credentials:'omit'});
if (!response.ok) throw Error('Plugin configuration unavailable');
const config = await response.json();
connectJavascriptPlugin({...config, offscreen:script.hasAttribute('data-offscreen'),
  componentUrl:new URL('./browser-ui.js', import.meta.url)})
  .ready.catch(error => console.warn(error.message));
