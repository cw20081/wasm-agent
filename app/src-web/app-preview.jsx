import { materialize } from './app-session.mjs';
import { ProjectPlan, Workflow } from './project-plan.jsx';
import { Architecture } from './project-diagrams.jsx';
import { ProjectContext, ProjectActions, projectScript } from './project-runtime.jsx';
import { readProject, isProject, activeActionGrants } from './app-project.mjs';
import { Icon } from './icon.jsx';
import { stateScript, decodeState } from './app-shelf.mjs';
import { AppSpeech } from './app-voice.jsx';
import { appVoiceScript } from './app-voice.mjs';
import { SaveSheet } from './app-shelf.jsx';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { appFrameMessage, previewDocument, previewWrapper } from './preview.mjs';

import { startupProbe, startupResult } from './design-validation.mjs';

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

export function AppWindow({ app, title, tr, close, revise, edit, chat }) {
  const runtime = React.useContext(ProjectContext);
  const { run } = app;
  const [output, setOutput] = useState(run?.progress.output || '');
  const [status, setStatus] = useState('saved');
  const recovery = useRef(!!run?.progress.pending);
  const [blocked, setBlocked] = useState(recovery.current);
  const markInterrupted = React.useCallback(() => {
    // Gate postMessage synchronously, even before React paints the warning.
    recovery.current = true;
    setBlocked(true);
  }, []);
  const [working, setWorking] = useState(false);
  const actionWorking = useRef(false);
  const revoking = useRef(false);
  const setActionWorking = React.useCallback(value => {actionWorking.current=value;setWorking(value)},[]);
  const seq = useRef(0);
  const checkpoint = React.useCallback(
    async (patch) => {
      if (!run) return;
      const ticket = ++seq.current;
      setStatus('saving');
      try {
        await run.save(patch);
        if (ticket === seq.current) setStatus('saved');
      } catch (error) {
        setStatus(error?.message === 'ui.project.runConflict' ? 'conflict' : 'failed');
        throw error;
      }
    },
    [run],
  );
  const showOutput = (html) => {
    setOutput(html);
    checkpoint({ output: html, outputState: null }).catch(() => {});
  };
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
    if (!el) return;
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
  // Never inherit trust from guest state, imported versions, or another app.
  // Persisted opt-out belongs only to this verified pinned run revision.
  const [previewTrust, setPreviewTrust] = useState(null);
  const [runSandbox, setRunSandbox] = useState(run?.progress.sandboxEnabled !== false);
  const sandboxEnabled = !!output || (run ? runSandbox : !source || previewTrust !== source);
  const changeSandbox = async enabled => {
    if (!enabled && !confirm(tr('ui.project.sandboxConfirm'))) return;
    if (enabled) { setRunSandbox(true); setPreviewTrust(null); }
    if (run) {
      try {
        await checkpoint({sandboxEnabled:enabled});
        setRunSandbox(enabled);
      } catch { /* checkpoint displays failure; never grant trust on failed write */ }
    } else setPreviewTrust(enabled ? null : source);
  };
  // A mode change remounts the document with its current stored state.
  const seed = React.useMemo(
    () => (run ? run.progress[output ? 'outputState' : 'state'] : app.state),
    [run, version, output, app.state, sandboxEnabled],
  );
  // Give explicit Test and the pinned App its basic speech API, even when
  // it has no recipes. Generated output, inline previews, and chat cards
  // never receive this capability. Rotate its binding on document changes.
  const voiceEnabled = !!(app.client && !output && (run || app.test) && source);
  const voiceToken = React.useMemo(() => crypto.randomUUID(), [app.client, run?.id, run?.definition?.revision,
    source, version, sandboxEnabled, output]);
  const bootstrap = stateScript(seed, !!run, sandboxEnabled) +
    (voiceEnabled ? appVoiceScript(sandboxEnabled, voiceToken) : '') +
    (interactive ? projectScript(app.config || {}, sandboxEnabled) : '');
  const startup = React.useMemo(() => app.test && app.startup && source && sandboxEnabled && !output
    ? startupProbe(bootstrap) : null, [app, source, bootstrap, version, sandboxEnabled, output]);
  useLayoutEffect(() => {
    if (!app.startup) return;
    app.startup({kind:'pending'});
    if (!startup) return;
    let complete = false;
    const finish = value => {
      if (complete) return;
      complete = true;
      clearTimeout(timer);
      window.removeEventListener('message', receive);
      app.startup(value);
    };
    const receive = event => { const value = startupResult(event, frame.current, startup); if (value) finish(value); };
    const timer = setTimeout(() => finish({kind:'timeout'}), 15000);
    window.addEventListener('message', receive);
    return () => { clearTimeout(timer); window.removeEventListener('message', receive); };
  }, [startup, app]);
  useEffect(() => {
    if (!run || !source) return;
    const change = (event) => {
      if (
        !appFrameMessage(event, frame.current, sandboxEnabled) ||
        event.data?.type !== 'app-progress-v1'
      )
        return;
      try {
        const state = decodeState(event.data.state);
        checkpoint({ [output ? 'outputState' : 'state']: state }).catch(() => {});
      } catch {
        setStatus('failed');
      }
    };
    window.addEventListener('message', change);
    return () => window.removeEventListener('message', change);
  }, [run, source, output, version, sandboxEnabled, checkpoint]);
  const busy = working || !!runtime?.suspended || status === 'saving';
  const contents = (
    <>
      <div className="app-head">
        <strong>{title}</strong>
        {run?.definition.revision && (
          <span className="version-stamp" title={tr('ui.project.binding')}>
            {tr('ui.project.pinned')} · {run.definition.revision.slice(0, 7)}
          </span>
        )}
        {run && (
          <>
            {activeActionGrants(run,runtime?.approvalScope).length > 0 && (
              <button className="app-revoke-grants" disabled={busy}
                onClick={async () => {
                  if (actionWorking.current || revoking.current) return;
                  revoking.current=true;
                  try {await checkpoint({actionGrants:[]})} catch {} finally {revoking.current=false}
                }}>{tr('ui.project.revokeActionGrants')}</button>
            )}
            <button className="run-chat" disabled={busy} onClick={chat}>
              {tr('ui.project.chat')}
            </button>
            <button className="run-edit" disabled={busy} onClick={edit}>
              <Icon name="tool" />
              {tr(runtime.remote ? 'ui.project.editLocal' : 'ui.project.edit')}
            </button>
          </>
        )}
        <button
          className="app-close"
          disabled={busy}
          onClick={close}
          aria-label={tr('ui.close.c7fdddf7')}
        >
          <Icon name="close" />
        </button>
      </div>
      {app.test && <small>{tr('ui.project.testHint')}</small>}
      {blocked && (
        <div className="run-warning" role="alert">
          {tr('ui.project.pending')}
          <button
            onClick={async () => {
              try {
                await checkpoint({ pending: null });
                recovery.current = false;
                setBlocked(false);
              } catch {}
            }}
          >
            {tr('ui.project.checked')}
          </button>
        </div>
      )}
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
          hidden={app.test}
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
          disabled={busy}
          onClick={() => {
            if (!run || output) showOutput('');
            setPlan(false);
            setSaved(false);
            setCode(false);
            setLoaded(null);
            setVersion((v) => v + 1);
          }}
        >
          {tr(!run ? 'ui.app.restart' : output ? 'ui.project.finish' : 'ui.project.reload')}
        </button>
        <button
          hidden={app.test || (!!run && interactive)}
          disabled={!source || interactive}
          onClick={() =>
            download(source, project ? 'app.html' : app.path?.split('/').pop() || 'app.html')
          }
        >
          {tr('ui.editor.download')}
        </button>
        {app.client && !app.test && !interactive && (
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
        {revise && source && !output && (
          <button
            className="launch-run"
            disabled={busy || !runtime.available}
            onClick={async () => {
              try {
                setWorking(true);
                const definition = await materialize(app.client, {
                  title: app.path?.split('/')[1] || title,
                  files: project?.files,
                  path: app.path,
                  source,
                });
                await runtime.launch(definition, null, '');
              } catch {
                setStatus('failed');
              } finally {
                setWorking(false);
              }
            }}
          >
            {tr('ui.project.run')}
          </button>
        )}
        {revise && (
          <button className="app-revise" disabled={busy} onClick={() => revise(app)}>
            {tr('ui.app.revise')}
          </button>
        )}
      </div>
      {source && !output && <div className="app-security">
        <label title={tr(sandboxEnabled ? 'ui.project.sandboxOnHint' : 'ui.project.sandboxOffHint')}>
          <input type="checkbox" className="app-sandbox" checked={sandboxEnabled}
            disabled={busy || (blocked && sandboxEnabled)} onChange={e=>changeSandbox(e.currentTarget.checked)} />
          {tr('ui.project.sandbox')}
        </label>
        {!sandboxEnabled && <p role="note">{tr('ui.project.sandboxOffHint')}</p>}
      </div>}
      {source && output && <small>{tr('ui.project.sandboxOn')}</small>}
      {source ? (
        <>
          <iframe
            ref={frame}
            key={version + ':' + !!output + ':' + sandboxEnabled + ':' + (startup?.id || '')}
            referrerPolicy="no-referrer"
            title={title}
            hidden={code || plan}
            srcDoc={sandboxEnabled ? previewWrapper(previewDocument(source, startup?.script || bootstrap),title) : previewDocument(source, bootstrap, false)}
          />
          {voiceEnabled && (
            <AppSpeech frame={frame} client={app.client} token={voiceToken} tr={tr} sandboxEnabled={sandboxEnabled}
              enabled={!code && !plan && !blocked && !working && !runtime?.suspended}
              session={run?.id && run.definition?.revision ? JSON.stringify([run.id,run.definition.revision]) : null} />
          )}
          {interactive && (
            <ProjectActions
              frame={frame}
              sandboxEnabled={sandboxEnabled}
              project={project}
              app={app}
              present={showOutput}
              tr={tr}
              checkpoint={checkpoint}
              recovery={recovery}
              revoking={revoking}
              onInterrupted={markInterrupted}
              working={setActionWorking}
            />
          )}
          {plan && (
            <div className="project-outline">
              {project.flow.length ? <Workflow project={project} tr={tr} /> : <ProjectPlan source={project.plan} tr={tr} />}
              <Architecture project={project} tr={tr} />
            </div>
          )}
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
          sandboxEnabled={sandboxEnabled}
          title={title}
          tr={tr}
          close={(ok) => {
            setSaving(false);
            setSaved(ok);
          }}
        />
      )}
      <small
        role={status === 'failed' || status === 'conflict' ? 'alert' : 'status'}
        data-progress={status}
        title={run ? tr('ui.project.binding') : undefined}
      >
        {tr(
          status === 'conflict'
            ? 'ui.project.runConflict'
            : status === 'failed'
              ? 'ui.shelf.failed'
            : saved
              ? 'ui.shelf.saved'
              : run
                ? 'ui.project.' + status
                : interactive
                  ? 'ui.project.notice'
                  : 'ui.app.notice',
        )}
      </small>
    </>
  );
  if (run)
    return (
      <section className="app-window app-run" data-session={run.id} aria-label={title}>
        {contents}
      </section>
    );
  return createPortal(
    <dialog
      className="app-window"
      ref={dialog}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
      aria-label={title}
    >
      {contents}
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
