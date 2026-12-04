import {connectComponentView, loadComponent} from './wasm-tool-view.js';

const operations = ['canvas_snapshot', 'canvas_click', 'canvas_drag', 'canvas_scroll'];

export function connectCanvasPlugin({name, version, componentUrl, canvas, toolsComponent, tools = [], onResult}) {
  const canvasComponent = loadComponent(componentUrl);
  const component = toolsComponent ? Promise.all([canvasComponent,toolsComponent])
    .then(([fallback, semantic]) => ({
      invoke(name, args) {
        return (operations.includes(name) ? fallback : semantic).invoke(name, args);
      },
    })) : canvasComponent;
  return connectComponentView({
    name, version, component, operations:[...operations,...tools], onResult,
    actions:{
      'canvas-snapshot': (_, signal) => waitForSnapshot(canvas, signal),
      'canvas-click': point => click(canvas(), point),
      'canvas-drag': (motion, signal) => drag(canvas(), motion, signal),
      'canvas-scroll': delta => scroll(canvas(), delta),
    },
  });
}

async function waitForSnapshot(canvas, signal) {
  const deadline = performance.now() + 12000;
  for (;;) {
    signal.throwIfAborted();
    try {
      return snapshot(canvas());
    } catch (error) {
      if (error.message !== 'ui.tools.canvas_unavailable' || performance.now() >= deadline) throw error;
      await new Promise(resolve=>setTimeout(resolve,250));
    }
  }
}

function geometry(canvas) {
  if (!(canvas instanceof HTMLCanvasElement) || !canvas.isConnected) {
    throw Error('ui.tools.canvas_unavailable');
  }
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) throw Error('ui.tools.canvas_unavailable');
  return rect;
}

function viewportPoint(canvas, point) {
  const rect = geometry(canvas);
  const clientX = rect.left + Math.min(rect.width * point.x, rect.width - 0.01);
  const clientY = rect.top + Math.min(rect.height * point.y, rect.height - 0.01);
  if (document.elementFromPoint(clientX, clientY) !== canvas) {
    throw Error('ui.tools.canvas_unavailable');
  }
  return {clientX, clientY};
}

function snapshot(canvas) {
  const rect = geometry(canvas);
  if (!canvas.width || !canvas.height) throw Error('ui.tools.canvas_unavailable');
  const preview = document.createElement('canvas');
  const scale = Math.min(1, 640 / Math.max(rect.width, rect.height));
  preview.width = Math.max(1, Math.round(rect.width * scale));
  preview.height = Math.max(1, Math.round(rect.height * scale));
  const context = preview.getContext('2d');
  if (!context) throw Error('ui.tools.canvas_unavailable');
  context.drawImage(canvas, 0, 0, preview.width, preview.height);
  const pixels = context.getImageData(0,0,preview.width,preview.height).data;
  if (!pixels.some((channel,index) => index % 4 === 3 && channel > 0)) {
    throw Error('ui.tools.canvas_unavailable');
  }
  for (const quality of [0.8, 0.55, 0.3, 0.1]) {
    const dataUrl = preview.toDataURL('image/jpeg', quality);
    const base64 = dataUrl.slice('data:image/jpeg;base64,'.length);
    if (dataUrl.startsWith('data:image/jpeg;base64,') && base64.length <= 32000) {
      return {width:preview.width, height:preview.height, base64};
    }
  }
  throw Error('ui.tools.invalid_result');
}

function pointer(canvas, phase, point, buttons) {
  const options = {bubbles:true, cancelable:true, ...point, button:phase==='move'?-1:0, buttons};
  if (canvas.dispatchEvent(new PointerEvent('pointer'+phase, {
    ...options, pointerId:1, pointerType:'mouse', isPrimary:true,
  }))) {
    canvas.dispatchEvent(new MouseEvent('mouse'+phase, {...options, button:0}));
  }
}

function click(canvas, point) {
  const position = viewportPoint(canvas, point);
  canvas.focus({preventScroll:true});
  pointer(canvas, 'down', position, 1);
  pointer(canvas, 'up', position, 0);
  canvas.dispatchEvent(new MouseEvent('click', {bubbles:true, cancelable:true, ...position}));
  return {sent:true};
}

function drag(canvas, {start, end}, signal) {
  const first = viewportPoint(canvas, start);
  const last = viewportPoint(canvas, end);
  canvas.focus({preventScroll:true});
  let current = first;
  pointer(canvas, 'down', first, 1);
  try {
    for (let step=1; step<=8; step++) {
      signal.throwIfAborted();
      current = {
        clientX:first.clientX+(last.clientX-first.clientX)*step/8,
        clientY:first.clientY+(last.clientY-first.clientY)*step/8,
      };
      pointer(canvas, 'move', current, 1);
    }
  } finally {
    pointer(canvas, 'up', current, 0);
  }
  return {sent:true};
}

function scroll(canvas, {x, y}) {
  const position = viewportPoint(canvas, {x:0.5,y:0.5});
  canvas.dispatchEvent(new WheelEvent('wheel', {
    bubbles:true, cancelable:true, ...position,
    deltaX:Math.max(-1000, Math.min(1000, x)),
    deltaY:Math.max(-1000, Math.min(1000, y)),
  }));
  return {sent:true};
}
