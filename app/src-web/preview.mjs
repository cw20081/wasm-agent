// HTML preview security boundary. The previewed file is untrusted content
// (user- or agent-authored workspace HTML), so it runs with scripts only:
// no allow-same-origin (opaque origin: no parent DOM, no localStorage or
// cookies for this site), no popups/forms/modals/top-navigation/downloads.
// The injected CSP blocks resource loads and connections. A separate inert
// parent wrapper enforces frame-src none on guest self-navigation; a CSP in
// the guest itself cannot stop HTTP navigation of that guest browsing context.
// The meta is inserted before any other markup (right after the doctype)
// so no element in the file can load or run before the policy applies,
// and only projects with declared actions receive the application bridge.
export const PREVIEW_SANDBOX = 'allow-scripts';
export const PREVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
// Only explicit host-side false opts into trusted same-origin execution.
// The outer site CSP and browser permission policy still apply.
export const PREVIEW_ALLOW = "camera 'none'; microphone 'none'; geolocation 'none'; payment 'none'";
export function appFramePolicy(sandboxEnabled = true) {
  return sandboxEnabled === false
    ? { sandbox: undefined, allow: undefined }
    : { sandbox: PREVIEW_SANDBOX, allow: PREVIEW_ALLOW };
}
// A frame-src restriction belongs to the parent browsing context. The wrapper
// has no executable user content: the already-built guest document is escaped
// into a single iframe attribute. The actual guest retains its opaque sandbox.
export function previewWrapper(document, title = '') {
  const escape = value => String(value).replaceAll('&','&amp;').replaceAll('"','&quot;')
    .replaceAll('<','&lt;').replaceAll('>','&gt;');
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
    "frame-src 'none'" + '"><style>html,body{width:100%;height:100%;margin:0}iframe{display:block;width:100%;height:100%;border:0}</style>' +
    '<iframe data-preview-guest sandbox="' + PREVIEW_SANDBOX + '" allow="' + PREVIEW_ALLOW +
    '" referrerpolicy="no-referrer" title="' + escape(title) + '" srcdoc="' + escape(document) + '"></iframe>';
}

export function previewGuestWindow(frame, sandboxEnabled = true) {
  if (!frame) return null;
  if (sandboxEnabled === false) return frame.contentWindow;
  return frame.contentDocument?.querySelector('iframe[data-preview-guest]')?.contentWindow || null;
}

export function appFrameMessage(event, frame, sandboxEnabled = true, hostOrigin = location.origin) {
  const guest = previewGuestWindow(frame, sandboxEnabled);
  return !!guest && event.source === guest &&
    event.origin === (sandboxEnabled === false ? hostOrigin : 'null');
}
export function previewDocument(source, bootstrap = '', sandboxEnabled = true) {
  const meta = (sandboxEnabled === false ? '' : '<meta http-equiv="Content-Security-Policy" content="' + PREVIEW_CSP + '">') + bootstrap;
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
