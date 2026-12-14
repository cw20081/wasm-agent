import {connectComponentView, loadComponent} from './wasm-tool-view.js';

export const canvasOperations = ['canvas_snapshot', 'canvas_click', 'canvas_drag', 'canvas_scroll', 'canvas_type'];

// The browser-action handlers behind the canvas_* tools, shared by the
// standalone canvas plugin and by javascript-bridge plugins that also
// declare canvas access to their own interface.
export function canvasActions(canvas, {offscreen=false} = {}) {
  return {
    'canvas-snapshot': (_, signal) => waitForSnapshot(canvas, signal, offscreen),
    'canvas-click': point => click(canvas(), point, offscreen),
    'canvas-drag': (motion, signal) => drag(canvas(), motion, signal, offscreen),
    'canvas-scroll': delta => scroll(canvas(), delta, offscreen),
    'canvas-type': text => typeText(canvas(), text, offscreen),
  };
}

export function connectCanvasPlugin({name, version, componentUrl, canvas, toolsComponent, tools = [], onResult}) {
  const canvasComponent = loadComponent(componentUrl);
  const component = toolsComponent ? Promise.all([canvasComponent,toolsComponent])
    .then(([fallback, semantic]) => ({
      invoke(name, args) {
        return (canvasOperations.includes(name) ? fallback : semantic).invoke(name, args);
      },
    })) : canvasComponent;
  return connectComponentView({
    name, version, component, operations:[...canvasOperations,...tools], onResult,
    actions:canvasActions(canvas),
  });
}

async function waitForSnapshot(canvas, signal, offscreen) {
  const deadline = performance.now() + 12000;
  for (;;) {
    signal.throwIfAborted();
    try {
      return snapshot(canvas(), offscreen);
    } catch (error) {
      if (error.message !== 'ui.tools.canvas_unavailable' || performance.now() >= deadline) throw error;
      await new Promise(resolve=>setTimeout(resolve,250));
    }
  }
}

function geometry(canvas, offscreen) {
  if (!(canvas instanceof HTMLCanvasElement) || !canvas.isConnected) {
    throw Error('ui.tools.canvas_unavailable');
  }
  const rect = canvas.getBoundingClientRect();
  if (offscreen && (!rect.width || !rect.height) && canvas.width && canvas.height) {
    return {left:0,top:0,width:canvas.width,height:canvas.height};
  }
  if (!rect.width || !rect.height) throw Error('ui.tools.canvas_unavailable');
  return rect;
}

function viewportPoint(canvas, point, offscreen) {
  const rect = geometry(canvas, offscreen);
  const clientX = rect.left + Math.min(rect.width * point.x, rect.width - 0.01);
  const clientY = rect.top + Math.min(rect.height * point.y, rect.height - 0.01);
  const hit=document.elementFromPoint(clientX, clientY);
  if (hit !== canvas && !(offscreen && !hit)) {
    throw Error('ui.tools.canvas_unavailable');
  }
  return {clientX, clientY};
}

function snapshot(canvas, offscreen) {
  const rect = geometry(canvas, offscreen);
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

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// Pointer events are paced across frames: canvas UIs that sample input once
// per animation frame (egui and friends) coalesce a synchronous
// down/move/up burst into a single frame and can miss the gesture.
async function click(canvas, point, offscreen) {
  const position = viewportPoint(canvas, point, offscreen);
  canvas.focus({preventScroll:true});
  pointer(canvas, 'move', position, 0);
  await pause(50);
  pointer(canvas, 'down', position, 1);
  await pause(80);
  pointer(canvas, 'up', position, 0);
  canvas.dispatchEvent(new MouseEvent('click', {bubbles:true, cancelable:true, ...position}));
  return {sent:true};
}

async function drag(canvas, {start, end}, signal, offscreen) {
  const first = viewportPoint(canvas, start, offscreen);
  const last = viewportPoint(canvas, end, offscreen);
  canvas.focus({preventScroll:true});
  let current = first;
  pointer(canvas, 'move', first, 0);
  await pause(50);
  pointer(canvas, 'down', first, 1);
  try {
    for (let step=1; step<=16; step++) {
      signal.throwIfAborted();
      current = {
        clientX:first.clientX+(last.clientX-first.clientX)*step/16,
        clientY:first.clientY+(last.clientY-first.clientY)*step/16,
      };
      pointer(canvas, 'move', current, 1);
      await pause(40);
    }
  } finally {
    pointer(canvas, 'up', current, 0);
  }
  return {sent:true};
}

function scroll(canvas, {x, y}, offscreen) {
  const position = viewportPoint(canvas, {x:0.5,y:0.5}, offscreen);
  canvas.dispatchEvent(new WheelEvent('wheel', {
    bubbles:true, cancelable:true, ...position,
    deltaX:Math.max(-1000, Math.min(1000, x)),
    deltaY:Math.max(-1000, Math.min(1000, y)),
  }));
  return {sent:true};
}

// Keyboard input for canvas UIs: literal characters are typed one by one;
// {enter} {tab} {escape} {backspace} {delete} {space} and chords such as
// {ctrl+a} / {ctrl+shift+n} send named keys. Pointer-only operation cannot
// fill numeric fields (document size, filenames), so this is the keyboard
// half of operating a canvas interface by sight.
const namedKeys = {
  enter:'Enter', tab:'Tab', escape:'Escape', backspace:'Backspace',
  delete:'Delete', space:' ', arrowleft:'ArrowLeft', arrowright:'ArrowRight',
  arrowup:'ArrowUp', arrowdown:'ArrowDown', home:'Home', end:'End',
};
function keyCode(key) {
  if (/^[a-z]$/i.test(key)) return 'Key' + key.toUpperCase();
  if (/^[0-9]$/.test(key)) return 'Digit' + key;
  return {Enter:'Enter',Tab:'Tab',Escape:'Escape',Backspace:'Backspace',
    Delete:'Delete',' ':'Space','[':'BracketLeft',']':'BracketRight',
    '-':'Minus','=':'Equal','_':'Minus','+':'Equal','.':'Period',',':'Comma',
    '/':'Slash'}[key] ?? '';
}
function sendKey(target, key, modifiers = {}) {
  const options = {bubbles:true, cancelable:true, key, code:keyCode(key),
    ctrlKey:!!modifiers.ctrl, altKey:!!modifiers.alt,
    shiftKey:!!modifiers.shift || /^[A-Z]$/.test(key),
    metaKey:!!modifiers.meta};
  target.dispatchEvent(new KeyboardEvent('keydown', options));
  if (key.length === 1 && !options.ctrlKey && !options.altKey && !options.metaKey)
    target.dispatchEvent(new KeyboardEvent('keypress', {...options, charCode:key.charCodeAt(0)}));
  target.dispatchEvent(new KeyboardEvent('keyup', options));
}
async function typeText(canvas, text, offscreen) {
  geometry(canvas, offscreen);
  // Canvas UIs that edit text often park DOM focus in a hidden input (egui's
  // text agent). Stealing focus back to the canvas would blur it and the
  // keystrokes would be dropped, so type into whatever is focused; only
  // focus the canvas when nothing editable holds focus.
  const editable = el => el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ||
    el.isContentEditable);
  let target = document.activeElement;
  if (!editable(target)) {
    if (canvas.tabIndex < 0) canvas.tabIndex = -1;
    canvas.focus({preventScroll:true});
    target = canvas;
  }
  // Let the UI observe the focus change for a frame before keys arrive;
  // egui polls DOM focus per frame and drops keys while unfocused.
  await pause(200);
  if (editable(document.activeElement)) target = document.activeElement;
  const tokens = String(text).split(/(\{[a-z0-9+ ]+\})/i).filter(Boolean);
  for (const token of tokens) {
    const chord = /^\{([a-z0-9+ ]+)\}$/i.exec(token);
    if (chord) {
      const parts = chord[1].toLowerCase().split('+').map(part => part.trim());
      const name = parts.at(-1);
      const modifiers = Object.fromEntries(parts.slice(0, -1).map(part => [part, true]));
      sendKey(target, namedKeys[name] ?? name, modifiers);
    } else if (editable(target) && 'value' in target) {
      // Hidden-input text agents read text from input events, not keydown
      // (and would double-insert if both arrived): mirror each character
      // into the focused input only.
      for (const char of token) {
        const start = target.selectionStart ?? target.value.length;
        const end = target.selectionEnd ?? start;
        target.value = target.value.slice(0, start) + char + target.value.slice(end);
        try { target.setSelectionRange(start + 1, start + 1); } catch {}
        target.dispatchEvent(new InputEvent('input',
          {bubbles:true, inputType:'insertText', data:char}));
        await pause(40);
      }
    } else {
      for (const char of token) {
        if (char === '\n') sendKey(target, 'Enter');
        else if (char === '\t') sendKey(target, 'Tab');
        else sendKey(target, char);
        await pause(40);
      }
    }
    await pause(80);
  }
  return {sent:true};
}
