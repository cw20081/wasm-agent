import React, { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from './icon.jsx';
import { AppWindow } from './app-preview.jsx';
import { compile, revisionOf } from './app-session.mjs';
import { readProject } from './app-project.mjs';
import { ProjectContext, projectScript } from './project-runtime.jsx';
import { Workflow } from './project-plan.jsx';
import { Architecture } from './project-diagrams.jsx';
import { draftPath, readDesignPlan } from './project-diagrams.mjs';
import { stateScript } from './app-shelf.mjs';
import { previewDocument, PREVIEW_SANDBOX } from './preview.mjs';

import { instructions, prepareDesign } from './app-design.mjs';

function visibleAnswer(answer, fallback) {
  const clean = answer
    .replace(/```[\s\S]*?(?:```|$)/g, '')
    .split('\n')
    .filter((line) => !/(?:\.(?:html?|js|css|md)\b|<\/?[a-z]|^\/skill|^~~~)/i.test(line))
    .join('\n')
    .trim();
  return clean || fallback;
}
export function AppDesigner({ client, tr, design, persist, config, launch, close, startRequested, consumeStart, sessionId, composer, composerReady, designerSubmit, message, setMessage, attachmentCount, sendDraft }) {
  const runtime = useContext(ProjectContext);
  const t = (key) => tr('ui.project.' + key);
  const [focus, setFocus] = useState(design.focus ?? null);
  const sendLock=useRef(false);
  const autoHandled=useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [testing, setTesting] = useState(null);
  const [tab, setTab] = useState('preview');
  const [project, setProject] = useState(null);
  const [planPath,setPlanPath]=useState(null);
  const [draftPlan,setDraftPlan]=useState(null);
  // Read only this turn's unique, non-executable plan. No previous design
  // can be mistaken for a new partial plan. Cancel polling on completion.
  useEffect(()=>{
    if(!busy||!planPath)return;
    let live=true,timer;
    const tick=async()=>{
      try {
        const value=await readDesignPlan(client,planPath);
        if(live)setDraftPlan(previous=>previous?.revision===value.revision?previous:value);
      } catch {
        // A missing or partially-written plan isn't a validated declaration.
        if(live)setDraftPlan(null);
      } finally {
        if(live)timer=setTimeout(tick,1000);
      }
    };
    tick();
    return ()=>{live=false;clearTimeout(timer)};
  },[busy,planPath,client]);
  const current = design.latest || design.source;
  const log = useRef(null);
  const edited = !!design.source || design.edited;
  const [launching, setLaunching] = useState(false);
  useEffect(() => {
    if (!composerReady || busy || launching || (message === (design.draft || '') && focus === (design.focus ?? null)))
      return;
    const timer = setTimeout(
      () => persist({ ...design, focus, draft: message }).catch(() => setError(tr('ui.shelf.failed'))),
      400,
    );
    return () => clearTimeout(timer);
  }, [design, message, focus, busy, launching, composerReady]);
  useEffect(() => {
    let live = true;
    if (current)
      compile(current.files)
        .then((value) => {
          if (live) setProject(value);
        })
        .catch(() => {
          if (live) setError(t('invalid'));
        });
    return () => {
      live = false;
    };
  }, [current]);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [design.history, busy]);
  async function send(draft, files=[]) {
    const original = draft.trim();
    const text = original || (files.length ? t('attachmentRequest') : '');
    if (!text || disabled || runtime.mode==='chat' || sendLock.current) return;
    sendLock.current=true;
    const selected = focus && project?.flow[focus - 1];
    const request = {
      user: true,
      text,
      step: selected ? { id: focus, label: selected.label } : undefined,
    };
    setBusy(true);
    setDraftPlan(null);
    setPlanPath(null);
    setTab('flow');
    setError('');
    setMessage('');
    try {
      const path = await prepareDesign(client, design);
      const pending = {
        ...design,
        path,
        published: false,
        focus: null,
        draft: '',
        history: [...design.history, request],
      };
      await persist(pending);
      setFocus(null);
      const plan=draftPath(path);
      setPlanPath(plan);
      const answer = await runtime.miniApp({stage:'build',sessionId,files,prompt:instructions(path,text,project,focus,plan)});
      let latest;
      try {
        const { files, plan } = await readProject(client, path);
        const title = plan.match(/^# (.{1,100})$/m)?.[1] || current?.title || t('new');
        if (current && (await revisionOf(current.files)) === (await revisionOf(files))) {
          setError(t('unchanged'));
        } else {
          latest = { title: tr(title), path, files };
        }
        setTab('preview');
      } catch {
        setError(t('unavailable'));
      }
      const updated = latest ? { ...pending, source: null, edited, latest, published: false } : pending;
      await persist({
        ...updated,
        history: [
          ...pending.history,
          { text: visibleAnswer(answer, t(latest ? 'updated' : 'unavailable')) },
        ],
      });
    } catch {
      setError(t('changeFailed'));
      setMessage(original);
    } finally {
      sendLock.current=false;
      setBusy(false);
    }
  }
  const disabled =
    !composerReady || busy || launching || !runtime.available || (!!current && project?.files !== current.files);
  // The general composer and its modal Run actions use this sole build
  // entrypoint. Register only the current Designer session, and remove
  // the handler if it unmounts or another conversation takes ownership.
  useLayoutEffect(()=>{
    const handler={id:sessionId,submit:send};
    designerSubmit.current=handler;
    return ()=>{if(designerSubmit.current===handler)designerSubmit.current=null;};
  });

  // User clicked Send in the source conversation. Run exactly once only
  // after this Designer is mounted, ready, and still owns the request.
  useEffect(()=>{
    if(!startRequested||autoHandled.current||disabled||runtime.mode==='chat'||!message.trim())return;
    autoHandled.current=true;
    consumeStart?.();
    sendDraft();
  },[startRequested,disabled,message]);
  async function openRun() {
    setLaunching(true);
    try {
      await persist({ ...design, focus, draft: message, published: true });
      await launch(design.latest, null, '');
    } catch {
      setError(tr('ui.shelf.failed'));
    } finally {
      setLaunching(false);
    }
  }

  const diagramProject=busy ? draftPlan : project?.files===current?.files ? project : null;
  const preview =
    project &&
    previewDocument(project.source, stateScript(null) + projectScript({ ...config, preview: true }));
  return (
    <section className="app-designer">
      <header>
        <button
          className="design-back"
          disabled={busy || launching || !runtime.available}
          onClick={async () => {
            try {
              if (message !== (design.draft || '') || focus !== (design.focus ?? null))
                await persist({ ...design, focus, draft: message });
              await close();
            } catch {
              setError(tr('ui.shelf.failed'));
            }
          }}
        >
          {t('back')}
        </button>
        <h1>
          {edited ? t('edit') : t('create')}
          {current ? ' · ' + current.title : ''}
        </h1>
        <button
          className="design-test"
          disabled={disabled || !project}
          onClick={() => setTesting({ test: true, project, origin: current?.path, client, config })}
        >
          {t('test')}
        </button>
        <button className="design-launch" disabled={disabled || !design.latest} onClick={openRun}>
          {t(edited ? 'branch' : 'run')} <Icon name="arrow" size={16} />
        </button>
      </header>
      <div className="design-body">
        <section className="design-discussion">
          <div className="design-log" ref={log} role="log">
            <h2>
              <Icon name="sparkle" />
              {t('conversation')}
            </h2>
            <p className="design-muted">{t(edited || design.published ? 'forkHint' : 'designHint')}</p>
            {design.history.map(({ user, text, step }, i) => (
              <div className={user ? 'design-request' : 'design-reply'} key={i}>
                {step && (
                  <small className="design-tag">
                    {step.id} · {tr(step.label)}
                  </small>
                )}
                {text}
              </div>
            ))}
            {busy && <p role="status">{t('discussing')}</p>}
            {error && <p role="alert">{error}</p>}
          </div>
          {runtime.mode==='chat' && <p className="design-muted" role="status">{t('chatOnly')}</p>}
          <div className="design-composer">
            {composer({
              designer:true,
              disabled,
              sendDisabled:disabled||runtime.mode==='chat'||(!message.trim()&&!attachmentCount),
              placeholder:t('requestChange'),
              leading:focus && project?.flow[focus - 1] ? (
                <button
                  type="button"
                  className="design-focus"
                  aria-label={t('focusClear')}
                  disabled={disabled}
                  onClick={()=>setFocus(null)}>
                  <span>{t('focus')} {focus} · {tr(project.flow[focus - 1].label)}</span>
                  <Icon name="close" size={15} />
                </button>
              ) : null,
            })}
          </div>
        </section>
        <section className="design-view">
          <nav>
            {['preview', 'flow', 'architecture'].map((key) => (
              <button
                key={key}
                className={'design-' + key}
                aria-pressed={tab === key}
                onClick={() => setTab(key)}
              >
                {t(key)}
              </button>
            ))}
            {tab === 'preview' && <small className="design-muted" title={t('sandboxOnHint')}>
              {t('sandboxOn')} · {t('sandboxTestHint')}
            </small>}
            {tab === 'preview' && project?.actions.size > 0 && (
              <small className="design-muted">{t('previewHint')}</small>
            )}
          </nav>
          <div className="design-canvas" hidden={tab !== 'preview'}>
            {preview ? (
              <iframe
                title={t('preview')}
                sandbox={PREVIEW_SANDBOX}
                allow="camera 'none'; microphone 'none'; geolocation 'none'; payment 'none'"
                referrerPolicy="no-referrer"
                srcDoc={preview}
              />
            ) : (
              <div className="design-empty">
                <Icon name="panel" size={44} />
                <p>{t('emptyPreview')}</p>
              </div>
            )}
          </div>
          <div hidden={tab !== 'flow'} className="design-map">
            {busy&&<p className="design-muted" role="status">{t(draftPlan?'diagramDraft':'diagramWaiting')}</p>}
            <Workflow
              project={diagramProject}
              tr={tr}
              focus={focus}
              select={busy ? undefined : (step) => {
                if (disabled) return;
                setFocus(step === focus ? null : step);
                document.querySelector('.design-composer #prompt')?.focus({ preventScroll: true });
              }}
            />
          </div>
          <div hidden={tab !== 'architecture'} className="design-map">
            {busy&&<p className="design-muted" role="status">{t(draftPlan?'diagramDraft':'diagramWaiting')}</p>}
            <Architecture project={diagramProject} tr={tr}/>
          </div>
        </section>
      </div>
      {testing && (
        <AppWindow app={testing} title={current.title} tr={tr} close={() => setTesting(null)} />
      )}
    </section>
  );
}
