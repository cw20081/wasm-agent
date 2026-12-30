// HTML preview security boundary. The previewed file is untrusted content
// (user- or agent-authored workspace HTML), so it runs with scripts only:
// no allow-same-origin (opaque origin: no parent DOM, no localStorage or
// cookies for this site), no popups/forms/modals/top-navigation/downloads.
// The injected CSP additionally blocks every network path (fetch, XHR,
// WebSocket, beacons, external scripts/styles/images) and nested frames.
// The meta is inserted before any other markup (right after the doctype)
// so no element in the file can load or run before the policy applies,
// and only projects with declared actions receive the application bridge.
export const PREVIEW_SANDBOX = 'allow-scripts';
export const PREVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
export function previewDocument(source, bootstrap = '') {
  const meta = '<meta http-equiv="Content-Security-Policy" content="' + PREVIEW_CSP + '">' + bootstrap;
  const doctype = /^\s*<!doctype[^>]*>/i.exec(source);
  return doctype
    ? source.slice(0, doctype[0].length) + meta + source.slice(doctype[0].length)
    : meta + source;
}

export function htmlDocument(text) {
  return /^\s*(?:<!doctype\s+html[^>]*>\s*)?<html\b/i.test(text) && /<\/html>\s*$/i.test(text);
}

// Limit chat shortcuts to the mini-app directory. Reads go through editorRequest
// only after a click, never while parsing a model response.
export function appPaths(events, activity) {
  const paths = new Set();
  const accept = (text) => {
    if (typeof text !== 'string') return;
    const path = text.replace(/^\/workspace\//, '');
    if (/^apps?\/[a-z0-9_-]+\/APP\.md$/i.test(path)) paths.add(path);
    if (/^apps?\/[\p{L}\p{N}_-][\p{L}\p{N}_. -]*\.html?$/iu.test(path) && path.length <= 500)
      paths.add(path);
  };
  let code = false;
  for (const [op, value] of events) {
    if (op === 'open' && value === 'pre') code = true;
    if (op === 'close') code = false;
    if (code) continue;
    if (op === 'code' || op === 'link') accept(value);
    if (op === 'text')
      for (const hit of value.matchAll(
        /(?:^|[\s（(：:])((?:\/workspace\/)?apps?\/(?:[a-z0-9_-]+\/APP\.md|[\p{L}\p{N}_.-]+?\.html?))(?=$|[\s。，,）).!])/giu,
      ))
        accept(hit[1]);
  }
  for (const item of activity) {
    if (
      item.kind !== 'tool' ||
      item.status !== 'completed' ||
      !['write_file', 'str_replace'].includes(item.title)
    )
      continue;
    try {
      accept(JSON.parse(item.input).path);
    } catch {
      /* non-JSON tool trace */
    }
  }
  return [...paths];
}

// While tokens are arriving, keep the full source out of the live region.
// Only the completed assistant message can offer an executable preview.
export function appStream(text) {
  return /^\s*(?:```html\s|<!doctype\s+html\b|<html\b)/i.test(text);
}
