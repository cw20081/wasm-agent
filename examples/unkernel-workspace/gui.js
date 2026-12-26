// Shared by the Guest HTTP and Tailscale plugins. The terminal and file tools
// remain usable while the guest owns /dev/fb0.
export function attachGuestDisplay(vm, domCodeToLinux) {
  const canvas = document.createElement('canvas');
  canvas.id = 'guest-display';
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', 'Linux display');
  canvas.style.cssText = 'align-self:center;max-width:100%;max-height:65%;width:auto;height:auto;touch-action:none';
  document.querySelector('#screen').before(canvas);
  const context = canvas.getContext('2d');
  const input = vm.evdev;
  let last;
  function paint() {
    const frame = vm.frame();
    canvas.hidden = !frame;
    if (frame) {
      if (canvas.width !== frame.width || canvas.height !== frame.height) {
        canvas.width = frame.width;
        canvas.height = frame.height;
      }
      context.putImageData(new ImageData(frame.data,frame.width,frame.height),0,0);
    } else if (last) {
      release();
    }
    requestAnimationFrame(paint);
  }
  function release() {
    last = null;
    input.releaseAll();
  }
  function move(event) {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = (event.clientX-rect.left)/rect.width;
    const y = (event.clientY-rect.top)/rect.height;
    if (input.tabletOpen) input.moveTo(x,y);
    else if (last) input.move((x-last.x)*canvas.width,(y-last.y)*canvas.height);
    last = {x,y};
  }
  function button(event) {
    const code = [272,274,273][event.button];
    if (!code) return;
    event.preventDefault();
    const down = event.type === 'pointerdown';
    if (down) {
      canvas.focus();
      if (event.isTrusted) canvas.setPointerCapture(event.pointerId);
    }
    move(event);
    if (input.tabletOpen) input.tabletButton(code,down);
    else input.button(code,down);
  }
  canvas.addEventListener('pointermove',move);
  canvas.addEventListener('pointerdown',button);
  canvas.addEventListener('pointerup',button);
  canvas.addEventListener('pointercancel',release);
  canvas.addEventListener('blur',release);
  window.addEventListener('blur',release);
  canvas.addEventListener('contextmenu',event=>event.preventDefault());
  canvas.addEventListener('wheel',event=>{
    event.preventDefault();
    const clicks = -Math.sign(event.deltaY);
    if (input.tabletOpen) input.tabletWheel(clicks);
    else input.wheel(clicks);
  },{passive:false});
  function keyboard(event) {
    if (!input.keyboardOpen) return;
    const code = domCodeToLinux(event.code || event.key);
    if (!code) return;
    event.preventDefault();
    // Host canvas_type emits modifier flags without physical modifier keys.
    const mods = event.isTrusted ? [] : ['Control','Shift','Alt','Meta']
      .filter(name=>event.getModifierState(name)).map(name=>domCodeToLinux(name+'Left')).filter(Boolean);
    const down = event.type === 'keydown';
    if (down) for (const mod of mods) input.key(mod,true);
    input.key(code,down);
    if (!down) for (const mod of mods.reverse()) input.key(mod,false);
  }
  canvas.addEventListener('keydown',keyboard);
  canvas.addEventListener('keyup',keyboard);
  paint();
}
