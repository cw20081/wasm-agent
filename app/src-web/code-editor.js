import {EditorView, keymap} from '@codemirror/view';
import {EditorState} from '@codemirror/state';
import {basicSetup} from 'codemirror';
import {indentWithTab} from '@codemirror/commands';
import {javascript} from '@codemirror/lang-javascript';
import {python} from '@codemirror/lang-python';
import {markdown} from '@codemirror/lang-markdown';
import {json} from '@codemirror/lang-json';
import {html} from '@codemirror/lang-html';
import {css} from '@codemirror/lang-css';
import {rust} from '@codemirror/lang-rust';
import {yaml} from '@codemirror/lang-yaml';

// HTML preview security boundary. The previewed file is untrusted content
// (user- or agent-authored workspace HTML), so it runs with scripts only:
// no allow-same-origin (opaque origin: no parent DOM, no localStorage or
// cookies for this site), no popups/forms/modals/top-navigation/downloads.
// The injected CSP additionally blocks every network path (fetch, XHR,
// WebSocket, beacons, external scripts/styles/images) and nested frames.
// The meta is inserted before any other markup (right after the doctype)
// so no element in the file can load or run before the policy applies,
// and the parent installs no message listener for the preview frame.
export const PREVIEW_SANDBOX='allow-scripts';
export const PREVIEW_CSP="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
export function previewDocument(source) {
  const meta='<meta http-equiv="Content-Security-Policy" content="'+PREVIEW_CSP+'">';
  const doctype=/^\s*<!doctype[^>]*>/i.exec(source);
  return doctype?source.slice(0,doctype[0].length)+meta+source.slice(doctype[0].length):meta+source;
}

export async function startCodeEditor({view,tr,editorReady}) {
  const root=document.createElement('div');root.className='code-workspace';
  root.innerHTML='<div class="code-bar"><span></span><button type="button"></button><button type="button"></button><button type="button" aria-pressed="false"></button></div><div class="code-body"><nav><div><button type="button">/</button><button type="button">..</button><button type="button">↻</button></div><div class="code-files"></div></nav><div class="code-input"></div><iframe class="code-preview" hidden sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe></div><div class="code-status" role="status"></div>';
  document.body.append(root);
  const title=root.querySelector('.code-bar span'),saveButton=root.querySelectorAll('.code-bar button')[0],downloadButton=root.querySelectorAll('.code-bar button')[1],previewButton=root.querySelectorAll('.code-bar button')[2],files=root.querySelector('.code-files'),status=root.querySelector('.code-status'),input=root.querySelector('.code-input'),preview=root.querySelector('.code-preview');
  saveButton.textContent=tr('ui.editor.save');
  downloadButton.textContent=tr('ui.editor.download');
  previewButton.textContent=tr('ui.editor.preview');
  preview.title=tr('ui.editor.preview');
  let editor,path='',binaryPath='',directory='',original='',version='',context='',readOnly=true,busy=false,endings=[],previewing=false;
  const call=(action,params={})=>view.request('wasm-agent/editor/workspace',{action,...params});
  const notice=e=>{status.textContent=tr(e?.message||e||'');};
  const dirty=()=>!!editor&&editor.state.doc.toString()!==original;
  const isHtml=()=>/\.html?$/i.test(path);
  const setPreview=on=>{
    previewing=!!on&&isHtml()&&!!editor;
    preview.hidden=!previewing;input.hidden=previewing;root.classList.toggle('previewing',previewing);
    previewButton.textContent=tr(previewing?'ui.editor.code':'ui.editor.preview');
    previewButton.setAttribute('aria-pressed',String(previewing));
    if(previewing){preview.setAttribute('sandbox',PREVIEW_SANDBOX);preview.srcdoc=previewDocument(editor.state.doc.toString());}
    else preview.removeAttribute('srcdoc');
  };
  const update=()=>{title.textContent=(binaryPath||path||tr('ui.editor.title'))+(dirty()?' *':'');saveButton.disabled=!dirty()||readOnly||busy;downloadButton.disabled=busy||!(binaryPath||(path&&editor));previewButton.disabled=busy||!isHtml()||!editor;globalThis.wasmAgentEditorDirty(dirty());};
  previewButton.onclick=()=>setPreview(!previewing);
  const langs={js:javascript,jsx:javascript,ts:()=>javascript({typescript:true}),tsx:()=>javascript({typescript:true,jsx:true}),py:python,md:markdown,markdown, json,html,css,rs:rust,yaml,yml:yaml};
  const theme=EditorView.theme({'&':{height:'100%',backgroundColor:'#161b22',color:'#dde6ef'},'.cm-scroller':{overflow:'auto',fontFamily:'monospace'},'.cm-gutters':{backgroundColor:'#161b22',color:'#8090a0',borderColor:'#39424f'}} ,{dark:true});
  async function list(dir='') {const result=await call('list',{path:dir});directory=dir;files.replaceChildren();for(const [name,isDir] of [...result.entries].sort((a,b)=>Number(b[1])-Number(a[1])||a[0].localeCompare(b[0]))){const button=document.createElement('button');button.textContent=(isDir?'▸ ':'')+name;button.addEventListener('click',()=>{const next=dir?dir+'/'+name:name;(isDir?list(next):open(next)).catch(notice);});files.append(button);}}
  async function open(next) {if(busy)throw Error('ui.tools.editor_busy');if(dirty()&&!confirm(tr('ui.editor.discard')))throw Error('ui.tools.cancelled');busy=true;update();try {const result=await call('read',{path:next}).catch(error=>{if(!['ui.editor.not_text','ui.editor.too_large'].includes(error?.message))throw error;return null;});if(!result){binaryPath=next;path='';editor?.destroy();editor=undefined;setPreview(false);title.textContent=next;notice('ui.editor.not_text');return;}binaryPath='';path=next;version=result.version;context=result.context;readOnly=result.readOnly;endings=result.content.match(/\r\n|\r|\n/g)||[];original=result.content.replace(/\r\n|\r/g,'\n');editor?.destroy();const extension=next.split('.').pop().toLowerCase();editor=new EditorView({state:EditorState.create({doc:original,extensions:[basicSetup,keymap.of([indentWithTab]),EditorState.readOnly.of(readOnly),EditorView.editable.of(!readOnly),theme,...(langs[extension]?[langs[extension]()]:[]),EditorView.updateListener.of(update)]}),parent:input});setPreview(false);notice('');}finally{busy=false;update();}}
  async function save(){if(!dirty()||busy||readOnly)return;busy=true;update();const text=editor.state.doc.toString(),parts=text.split('\n');const content=parts.map((line,i)=>line+(i<parts.length-1?(endings[i]||endings[0]||'\n'):'')).join('');try{const result=await call('save',{path,content,version,context});version=result.version;original=text;notice(tr('ui.editor.saved'));}finally{busy=false;update();}}
  saveButton.onclick=()=>save().catch(notice);
  const download=async()=>{if(busy)return;if(binaryPath){busy=true;update();try{const result=await call('download',{path:binaryPath});const bytes=Uint8Array.from(atob(result.base64),c=>c.charCodeAt(0));const url=URL.createObjectURL(new Blob([bytes],{type:result.mime||'application/octet-stream'}));const link=document.createElement('a');link.href=url;link.download=binaryPath.split('/').pop()||'file';document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);}finally{busy=false;update();}return;}if(!path||!editor)return;const text=editor.state.doc.toString(),parts=text.split('\n');const content=parts.map((line,i)=>line+(i<parts.length-1?(endings[i]||endings[0]||'\n'):'')).join('');const url=URL.createObjectURL(new Blob([content],{type:'text/plain;charset=utf-8'}));const link=document.createElement('a');link.href=url;link.download=path.split('/').pop()||'file.txt';document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);};
  downloadButton.onclick=()=>{download().catch(notice);};
  root.querySelectorAll('nav button').forEach((button,index)=>button.onclick=()=>list(index===0?'':index===1?directory.split('/').slice(0,-1).join('/'):directory).catch(notice));
  root.addEventListener('keydown',event=>{if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s'){event.preventDefault();save().catch(notice);}});
  editorReady(open);await list();update();
}
