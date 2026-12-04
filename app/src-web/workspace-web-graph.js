import {init,parse} from 'es-module-lexer';

// CSP can prevent the lexer from decoding names. Plain literals still have
// source ranges, including expression-free template literals in import().
export function moduleSpecifier(source,item) {
  if(item.n!==undefined) return item.n;
  const raw=source.slice(item.s,item.e);
  if(item.d===-1 && !raw.includes('\\')) return raw;
  const delimiter=raw[0], contents=raw.slice(1,-1);
  if(item.d>=0 && ['"', "'", String.fromCharCode(96)].includes(delimiter) &&
     raw.at(-1)===delimiter && !contents.includes(delimiter) && !contents.includes('\\') &&
     !(delimiter===String.fromCharCode(96) && contents.includes('${'))) return contents;
}

// Resolve browser paths within the package, never outside the selected root.
export function packagePath(base, reference) {
  if (typeof reference !== 'string' || !reference || reference.includes('\\')) throw Error('Invalid package reference');
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(reference)) return null;
  const raw = reference.split(/[?#]/,1)[0];
  if (!raw) return null;
  let decoded;
  try { decoded = decodeURIComponent(raw); } catch { throw Error('Invalid package reference'); }
  if (/[\\\0]/.test(decoded)) throw Error('Invalid package reference');
  const parts = decoded.startsWith('/') ? [] : base.split('/').slice(0,-1);
  for (const part of decoded.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { if (!parts.length) throw Error('Package reference escapes its directory'); parts.pop(); }
    else parts.push(part);
  }
  return parts.join('/');
}

// Static evidence only: imports constructed at runtime and references in
// arbitrary JS cannot be reliably discovered without executing the package.
export async function inspectWebGraph(files) {
  await init;
  const byPath = new Map(files.map(({path,file})=>[path,file]));
  const entries = [...byPath.keys()].filter(path=>/(^|\/)index\.html?$/i.test(path)).sort();
  const missing = new Set(), external = new Set(), dynamic = new Set(), invalid = new Set(), warnings = new Set();
  let modules = 0;
  const visited = new Set(), styles = new Set();
  async function reference(base,value,kind='asset') {
    if (!value) return;
    let target;
    try { target=packagePath(base,value); } catch { invalid.add(`${base}: ${value}`); return; }
    if (target === null) { if (!value.startsWith('#')) external.add(value); return; }
    if (!byPath.has(target)) { missing.add(target); return; }
    if (kind === 'module') await module(target);
    if (kind === 'style') await style(target);
  }
  async function module(path, source) {
    if (visited.has(path)) return;
    visited.add(path); modules++;
    let imports;
    try {
      source ??= await byPath.get(path).text();
      [imports] = parse(source);
    }
    catch { invalid.add(`${path}: invalid JavaScript module`); return; }
    for (const item of imports) {
      if (item.d === -2) continue; // import.meta
      const specifier=moduleSpecifier(source,item);
      if (specifier === undefined) { if (item.d >= 0) dynamic.add(path); continue; }
      if (!specifier.startsWith('.') && !specifier.startsWith('/') && !/^[a-z][a-z\d+.-]*:/i.test(specifier)) {
        invalid.add(`${path}: bare module specifier ${specifier} needs an import map`);
        continue;
      }
      await reference(path,specifier,'module');
    }
  }
  // CSS is inspected conservatively: escaped or computed references require
  // manual review, rather than claiming a complete dependency graph.
  async function css(path, text) {
    const cleaned = text.replace(/\/\*[\s\S]*?\*\//g, '');
    if (cleaned.includes('\\')) warnings.add(`${path}: CSS escapes require manual review`);
    const pattern = /@import\s+(?:url\(\s*)?(?:"([^"\\]*)"|'([^'\\]*)'|([^\s;)'"\\]+))\s*\)?|url\(\s*(?:"([^"\\]*)"|'([^'\\]*)'|([^\s)'"\\]+))\s*\)/gi;
    for (const match of cleaned.matchAll(pattern)) {
      const value = match.slice(1).find(part => part !== undefined);
      await reference(path,value,match[0].toLowerCase().startsWith('@import') ? 'style' : 'asset');
    }
  }
  async function style(path) {
    if (styles.has(path)) return;
    styles.add(path);
    await css(path,await byPath.get(path).text());
  }
  for (const entry of entries) {
    const doc = new DOMParser().parseFromString(await byPath.get(entry).text(),'text/html');
    for (const el of doc.querySelectorAll('script[src],link[href],img[src],source[src]')) {
      const attr=el.hasAttribute('src')?'src':'href';
      const isModule=el.tagName==='SCRIPT' && el.getAttribute('type')?.toLowerCase()==='module';
      const isStyle=el.tagName==='LINK' && (el.getAttribute('rel') || '').toLowerCase().split(/\s+/).includes('stylesheet');
      if (el.tagName==='SCRIPT' && !isModule) warnings.add(`${entry}: classic scripts may load additional resources at runtime`);
      await reference(entry,el.getAttribute(attr),isModule?'module':isStyle?'style':'asset');
    }
    for (const [index,el] of [...doc.querySelectorAll('script:not([src])[type="module"]')].entries())
      await module(`${entry}#inline-module-${index+1}`,el.textContent || '');
    for (const el of doc.querySelectorAll('style')) await css(entry,el.textContent || '');
  }
  return {entries,modules,missing:[...missing].sort().slice(0,100),external:[...external].sort().slice(0,100),
    dynamicImports:[...dynamic].sort().slice(0,100),invalid:[...invalid].sort().slice(0,100),warnings:[...warnings].sort().slice(0,100)};
}
