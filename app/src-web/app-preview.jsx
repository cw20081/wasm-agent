import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PREVIEW_SANDBOX, previewDocument } from './preview.mjs';

function download(source, filename) {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/html;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function AppWindow({ app, title, tr, close, revise }) {
  const dialog = useRef(null);
  const [code, setCode] = useState(false);
  const [version, setVersion] = useState(0);
  const [loaded, setLoaded] = useState(null);
  useEffect(() => {
    const el = dialog.current;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    if (!app.path) return;
    let active = true;
    app.client.editorRequest(JSON.stringify({ action: 'read', path: app.path })).then(
      (value) => {
        if (active) setLoaded({ source: JSON.parse(value).content });
      },
      (err) => {
        if (active) setLoaded({ error: tr(String(err?.message || err)) });
      },
    );
    return () => {
      active = false;
    };
  }, [app, version, tr]);
  const source = app.path ? loaded?.source : app.source;
  return createPortal(
    <dialog className="app-window" ref={dialog} onCancel={close} aria-label={title}>
      <div className="app-head">
        <strong>{title}</strong>
        <button className="app-close" onClick={close} aria-label={tr('ui.close.c7fdddf7')}>
          ×
        </button>
      </div>
      <div className="app-actions">
        <button disabled={!source} onClick={() => setCode(!code)}>
          {tr(code ? 'ui.editor.preview' : 'ui.editor.code')}
        </button>
        <button
          className="app-restart"
          onClick={() => {
            setCode(false);
            setLoaded(null);
            setVersion((v) => v + 1);
          }}
        >
          {tr('ui.app.restart')}
        </button>
        <button
          disabled={!source}
          onClick={() => download(source, app.path?.split('/').pop() || 'app.html')}
        >
          {tr('ui.editor.download')}
        </button>
        <button className="app-revise" onClick={() => revise(app)}>
          {tr('ui.app.revise')}
        </button>
      </div>
      {source ? (
        <>
          <iframe
            key={version}
            sandbox={PREVIEW_SANDBOX}
            referrerPolicy="no-referrer"
            title={title}
            hidden={code}
            srcDoc={previewDocument(source)}
          />
          {code && <pre tabIndex={0}>{source}</pre>}
        </>
      ) : (
        <p role={loaded ? 'alert' : 'status'}>
          {loaded?.error || tr(loaded ? 'ui.app.empty' : 'ui.cap.loading')}
        </p>
      )}
      <small>{tr('ui.app.notice')}</small>
    </dialog>,
    document.body,
  );
}

export function AppCard({ path, source, client, tr, revise }) {
  const [app, setApp] = useState(null);
  const title = path || source.match(/<title\b[^>]*>([^<]{1,100})<\/title>/i)?.[1] || 'HTML';
  return (
    <div className="app-card">
      <span aria-hidden="true">‹/›</span>
      <div>
        <strong>{title}</strong>
        <small>{tr(path ? 'ui.app.current' : 'ui.app.inline')}</small>
      </div>
      <button onClick={() => setApp({ path, source, client })}>{tr('ui.app.open')} ↗</button>
      {app && (
        <AppWindow
          app={app}
          title={title}
          tr={tr}
          close={() => setApp(null)}
          revise={(target) => {
            if (revise(target)) setApp(null);
          }}
        />
      )}
    </div>
  );
}
