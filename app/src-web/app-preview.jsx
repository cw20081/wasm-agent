import { ProjectPlan } from './project-plan.jsx';
import { ProjectContext, ProjectActions, projectScript } from './project-runtime.jsx';
import { readProject, isProject } from './app-project.mjs';
import { Icon } from './icon.jsx';
import { stateScript } from './app-shelf.mjs';
import { SaveSheet, AppShelf } from './app-shelf.jsx';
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

export function AppWindow({ app, title, tr, close, revise }) {
  const runtime = React.useContext(ProjectContext);
  const [output, setOutput] = useState('');
  const [plan, setPlan] = useState(false);
  const dialog = useRef(null);
  const frame = useRef(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 3500);
    return () => clearTimeout(timer);
  }, [saved]);
  const [code, setCode] = useState(false);
  const [version, setVersion] = useState(0);
  const [loaded, setLoaded] = useState(null);
  useEffect(() => {
    const el = dialog.current;
    if (!runtime?.suspended) el.showModal();
    return () => el.close();
  }, [runtime?.suspended]);
  useEffect(() => {
    if (!app.path) return;
    let active = true;
    const load = isProject(app.path)
      ? readProject(app.client, app.path)
      : app.client
          .editorRequest(JSON.stringify({ action: 'read', path: app.path }))
          .then((raw) => ({ source: JSON.parse(raw).content }));
    load.then(
      (value) => {
        if (active) setLoaded(value);
      },
      (err) => {
        if (active)
          setLoaded({
            error: tr(isProject(app.path) ? 'ui.project.invalid' : String(err?.message || err)),
          });
      },
    );
    return () => {
      active = false;
    };
  }, [app, version, tr]);
  const project = app.project || (isProject(app.path) ? loaded : null);
  const source = output || project?.source || (app.path ? loaded?.source : app.source);
  const interactive = project?.actions?.size > 0 && !output;
  const bootstrap = stateScript(app.state) + (interactive ? projectScript(app.config || {}) : '');
  return createPortal(
    <dialog className="app-window" ref={dialog} onCancel={close} aria-label={title}>
      <div className="app-head">
        <strong>{title}</strong>
        <button className="app-close" onClick={close} aria-label={tr('ui.close.c7fdddf7')}>
          <Icon name="close" />
        </button>
      </div>
      <div className="app-actions">
        {project && (
          <button
            className="project-plan"
            onClick={() => {
              setPlan(!plan);
              setCode(false);
            }}
          >
            {tr(plan ? 'ui.editor.preview' : 'ui.project.plan')}
          </button>
        )}
        <button
          disabled={!source}
          onClick={() => {
            setCode(!code);
            setPlan(false);
          }}
        >
          {tr(code ? 'ui.editor.preview' : 'ui.editor.code')}
        </button>
        <button
          className="app-restart"
          onClick={() => {
            setOutput('');
            setPlan(false);
            setSaved(false);
            setCode(false);
            setLoaded(null);
            setVersion((v) => v + 1);
          }}
        >
          {tr('ui.app.restart')}
        </button>
        <button
          disabled={!source || interactive}
          onClick={() =>
            download(source, project ? 'app.html' : app.path?.split('/').pop() || 'app.html')
          }
        >
          {tr('ui.editor.download')}
        </button>
        {app.client && !interactive && (
          <button
            className="app-save"
            disabled={!source}
            onClick={() => {
              setSaved(false);
              setSaving(true);
            }}
          >
            {tr('ui.shelf.save')}
          </button>
        )}
        {revise && (
          <button className="app-revise" onClick={() => revise(app)}>
            {tr('ui.app.revise')}
          </button>
        )}
      </div>
      {source ? (
        <>
          <iframe
            ref={frame}
            key={version + ':' + !!output}
            sandbox={PREVIEW_SANDBOX}
            referrerPolicy="no-referrer"
            title={title}
            hidden={code || plan}
            srcDoc={previewDocument(source, bootstrap)}
          />
          {interactive && (
            <ProjectActions frame={frame} project={project} app={app} present={setOutput} tr={tr} />
          )}
          {plan && <ProjectPlan source={project.plan} tr={tr} />}
          {code && <pre tabIndex={0}>{source}</pre>}
        </>
      ) : (
        <p role={loaded ? 'alert' : 'status'}>
          {loaded?.error || tr(loaded ? 'ui.app.empty' : 'ui.cap.loading')}
        </p>
      )}
      {saving && (
        <SaveSheet
          app={app}
          source={source}
          frame={frame}
          title={title}
          tr={tr}
          close={(ok) => {
            setSaving(false);
            setSaved(ok);
          }}
        />
      )}
      <small role="status">
        {tr(saved ? 'ui.shelf.saved' : interactive ? 'ui.project.notice' : 'ui.app.notice')}
      </small>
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

export function SavedApps({ client, tr, close, ...props }) {
  return (
    <AppShelf
      {...props}
      client={client}
      tr={tr}
      close={close}
      renderApp={(app, dismiss) => <AppWindow app={app} title={app.title} tr={tr} close={dismiss} />}
    />
  );
}
