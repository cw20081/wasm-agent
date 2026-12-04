import {connectCanvasPlugin} from './canvas-plugin.js';

// Declarative options are embedded in the package HTML; this adapter is fixed.
const config=document.querySelector('script[data-wasm-agent-canvas]')?.dataset;
if (!config?.selector || !config.name || !config.version) throw Error('Missing canvas plugin configuration');
const view=connectCanvasPlugin({name:config.name,version:config.version,
  componentUrl:new URL('./browser-ui.js',import.meta.url),canvas:()=>document.querySelector(config.selector)});
view.ready.catch(error=>console.warn(error.message));
