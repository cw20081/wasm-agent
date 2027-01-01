// The built-in tool joins the same panel transport as independently installed views.
import {connectComponentView,loadComponent} from './wasm-tool-view.js';

const status=document.getElementById('editor-status');
const requestedLocale=new URL(location.href).searchParams.get('locale');
const locale=['en','zh-Hant'].includes(requestedLocale)?requestedLocale:
  (navigator.language || '').toLowerCase()==='zh-tw'?'zh-Hant':'en';
document.documentElement.lang=locale;
const catalog=await fetch(`runtime/locales/${locale}.json`).then(r=>r.json());
const tr=id=>catalog[id]||id;
let dirty=false;
const editorReady=new Promise(resolve=>{globalThis.wasmAgentEditorOnOpen=resolve;});

const view=connectComponentView({name:'Workspace editor',version:'2.0.0',expectedParentOrigin:location.origin,
  component:loadComponent('./runtime/ui-plugin/browser-ui.js'), operations:['open'],
  actions:{async 'open-workspace-file'(path,signal){
    await started;
    const openFile=await editorReady;
    // The editor loads the directory on start and may still be completing that request.
    for(let attempt=0;attempt<40;attempt++){
      signal.throwIfAborted();
      try {await openFile(path);return {path};}
      catch(error){
        if((error?.message ?? error)!=='ui.tools.editor_busy')throw error;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
    }
    throw Error('ui.tools.editor_busy');
  }},
});

globalThis.wasmAgentEditorRequest=async source=>JSON.stringify(await view.request('wasm-agent/editor/workspace',JSON.parse(source)));
globalThis.wasmAgentEditorDirty=value=>{
  dirty=value===true;
  view.notify('wasm-agent/editor/dirty',{dirty});
};
globalThis.wasmAgentEditorConfirm=()=>confirm(tr('ui.editor.discard'));
addEventListener('beforeunload',event=>{if(dirty){event.preventDefault();event.returnValue='';}});

const started=(async()=>{
  status.textContent=tr('ui.editor.loading');
  await view.ready;
  const {startCodeEditor}=await import('./code-editor.js');
  await startCodeEditor({view,tr,editorReady:globalThis.wasmAgentEditorOnOpen});
  status.textContent='';
})();
started.catch(error=>{status.textContent=tr(error.message)||tr('ui.editor.failed');});
