import {loadComponent} from './wasm-tool-view.js';
import {connectCanvasPlugin} from './canvas-plugin.js';

const output=document.querySelector('output');
const form=document.querySelector('form');
const file=document.querySelector('input[type=file]');
try {
  const moduleUrl='./canvas-math.js';
  const component=await loadComponent(moduleUrl);
  const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d');
  function render({sum:result}) {
    ctx.fillStyle='#161b22';
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.fillStyle='#fff';
    ctx.font='24px system-ui';
    ctx.fillText(String(result),18,57);
    output.textContent=String(result);
  }
  function sum({a,b}) {
    if(!Number.isFinite(a)||!Number.isFinite(b))throw Error('Supply two numbers.');
    const result=JSON.parse(component.invoke('sum',JSON.stringify({a,b})).val).sum;
    render({sum:result});
  }
  form.querySelector('button').addEventListener('click',event=>{
    event.preventDefault();
    try{sum({a:form.elements.a.valueAsNumber,b:form.elements.b.valueAsNumber});}
    catch(error){output.textContent=error.message;}
  });
  file.addEventListener('change',async ()=>{
    const source=file.files[0];
    if(!source)return;
    try{
      if(source.size>2048)throw Error('The file is too large.');
      const values=JSON.parse(await source.text());
      if(!Array.isArray(values)||values.length!==2||!values.every(Number.isFinite))throw Error('Supply two numbers.');
      form.elements.a.value=values[0];
      form.elements.b.value=values[1];
      sum({a:values[0],b:values[1]});
    }catch(error){output.textContent=error.message;}
  });
  canvas.addEventListener('click',()=>{output.textContent='Canvas clicked';});
  canvas.addEventListener('pointermove',event=>{if(event.buttons===1)output.textContent='Canvas drag';});
  canvas.addEventListener('wheel',event=>{output.textContent='Canvas scroll '+event.deltaY;});
  const view=connectCanvasPlugin({name:'Canvas Math',version:'1.0.0',canvas:()=>canvas,
    componentUrl:'./browser-ui.js',toolsComponent:component,tools:['sum'],onResult:(name,result)=>{if(name==='sum')render(result);},
  });
  await view.ready;
  sum({a:19,b:23});
}catch(error){output.textContent=error.message;}
