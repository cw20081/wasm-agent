(() => {
  const selector=document.currentScript?.dataset.selector;
  if (!selector) throw Error('Missing canvas selector');
  const original=HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext=function(type,options) {
    if ((type==='webgl' || type==='webgl2' || type==='experimental-webgl') && this.matches(selector))
      return original.call(this,type,{...options,preserveDrawingBuffer:true});
    return original.apply(this,arguments);
  };
})();
