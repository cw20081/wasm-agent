// Browser file selection adapter; WASM validates paths and writes the workspace.
window.wasmAgentPickFiles = directory => new Promise(resolve => {
  const input=document.createElement('input');input.type='file';input.multiple=true;
  if(directory)input.webkitdirectory=true;
  input.addEventListener('change',()=>{const files=Array.from(input.files||[]);input.remove();resolve(files);},{once:true});
  input.addEventListener('cancel',()=>{input.remove();resolve([]);},{once:true});
  input.click();
});
