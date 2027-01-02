import {debugLog} from './debug-log.mjs';
import React, { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MessageActivity } from './conversation.jsx';
import { designerActivity, designErrorKey, requestActivity, isBuildFailureKey, designFailureText, validationReason } from './designer-activity.mjs';
import { Icon } from './icon.jsx';
import { AppWindow } from './app-preview.jsx';
import { compile, revisionOf } from './app-session.mjs';
import { DesignOutputError, readProject } from './app-project.mjs';
import { ProjectContext, projectScript } from './project-runtime.jsx';
import { Workflow } from './project-plan.jsx';
import { Architecture } from './project-diagrams.jsx';
import { draftPath, readDesignPlan } from './project-diagrams.mjs';
import { stateScript } from './app-shelf.mjs';
import { previewDocument, previewWrapper } from './preview.mjs';

import { startupProbe, startupResult, startupLaunchAllowed } from './design-validation.mjs';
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
export function AppDesigner({ client, tr, design, persist, config, launch, close, startRequested, consumeStart, sessionId, snapshot, activityLabels, composer, composerReady, designerSubmit, message, setMessage, attachmentCount, sendDraft }) {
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
  const previewFrame = useRef(null);
  const [check, setCheck] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const bootstrap = stateScript(null, false, true) + projectScript({ ...config, preview: true }, true);
  const probe = React.useMemo(() => project && startupProbe(bootstrap, true), [project, bootstrap, attempt]);
  const result = probe && check?.probe === probe ? check : null;
  const [testCheck, setTestCheck] = useState(null);
  const [ack, setAck] = useState(null);
  const revisionTest = testCheck?.files === project?.files ? testCheck : null;
  const currentTest = revisionTest && { kind: revisionTest.probe === probe ? revisionTest.kind : null, failed: revisionTest.failed };
  const issue = result && result.kind !== 'ready' ? result : null;
  useLayoutEffect(() => {
    if (!probe) return;
    const finish = value => {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
      debugLog.event('designer',value.kind,value.kind==='ready'?'debug':value.kind==='syntax'?'error':'warn',sessionId);
      setCheck({ probe, ...value });
    };
    const receive = event => {
      const value = startupResult(event, previewFrame.current, probe);
      if (value) finish(value);
    };
    const timer = setTimeout(() => finish({ kind: 'timeout' }), 15000);
    window.addEventListener('message', receive);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
    };
  }, [probe]);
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
  const activity = React.useMemo(() => designerActivity(snapshot, sessionId, design.history), [snapshot, sessionId, design.history]);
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
  }, [design.history, busy, issue]);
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
    let savedRequest;
    try {
      const path = await prepareDesign(client, design);
      const plan = draftPath(path);
      const pending = {
        ...design,
        path,
        published: false,
        focus: null,
        draft: '',
        history: [...design.history, { ...request, activityPlan:plan }],
      };
      await persist(pending);
      savedRequest=pending;
      setFocus(null);
      setPlanPath(plan);
      const answer = await runtime.miniApp({stage:'build',sessionId,files,designRequest:{destination:path,plan},prompt:instructions(path,text,project,focus,plan,design.history.at(-1)?.failure ? design.path : undefined)});
      let latest;
      const { files:builtFiles, plan:manifest } = await readProject(client,path,true);
      debugLog.event('designer','completed','debug',sessionId,null,'validate');
      const title = manifest.match(/^# (.{1,100})$/m)?.[1] || current?.title || t('new');
      if (current && (await revisionOf(current.files)) === (await revisionOf(builtFiles))) {
        setError(t('unchanged'));
      } else {
        latest = { title: tr(title), path, files:builtFiles };
      }
      setTab('preview');
      const updated = latest ? { ...pending, source: null, edited, latest, published: false } : pending;
      await persist({
        ...updated,
        history: [
          ...pending.history,
          { text: visibleAnswer(answer, t(latest ? 'updated' : 'unavailable')) },
        ],
      });
    } catch (cause) {
      const diagnosed=cause instanceof DesignOutputError;
      const failure={failure:diagnosed ? cause.key : designErrorKey(cause, !!current),failurePath:savedRequest?.path};
      if (diagnosed) failure.failureFile=cause.file;
      else if (savedRequest) {
        // Provider failure and observed workspace state are separate facts.
        try { await readProject(client,savedRequest.path,true); }
        catch (issue) {
          if (issue instanceof DesignOutputError && issue.partial) {
            failure.outputIssue=issue.key; failure.failureFile=issue.file;
          }
        }
      }
      const reason=validationReason(diagnosed ? cause.key : failure.outputIssue);
      if (reason) debugLog.event('designer','failed','error',sessionId,null,'validate',reason);
      setError(designFailureText(failure,tr));
      setMessage(original);
      setTab(current ? 'preview' : tab);
      if (savedRequest) {
        // Keep a failed build visible after the next attempt or reopening.
        // Store only an allowlisted key, never an upstream error or response.
        const history=savedRequest.history.map((item,i,all)=>i===all.length-1 ? {...item,...failure} : item);
        await persist({...savedRequest, draft:original, history}).catch(()=>{});
      }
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
  const canLaunch = !disabled && !!design.latest && startupLaunchAllowed(result, currentTest, ack === probe);
  async function openRun() {
    if (!canLaunch) return;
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
    previewWrapper(previewDocument(project.source, probe.script),t('preview'));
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
          onClick={() => {
            setTestCheck(previous => ({ files: project.files, probe, kind: null,
              failed: previous?.files === project.files && previous.failed }));
            setTesting({ test: true, project, origin: current?.path, client, config,
              startup: value => setTestCheck(previous => previous?.files !== project.files || previous?.probe !== probe
                ? previous
                : { files: project.files, probe, kind: value.kind, failed: value.kind === 'ready' ? false :
                    value.kind === 'pending' ? previous.failed : true }),
            });
          }}
        >
          {t('test')}
        </button>
        <button className="design-launch" disabled={!canLaunch} onClick={openRun}>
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
            {design.history.map(({ user, text, step, failure }, i) => (
              <React.Fragment key={i}>
                <div className={user ? 'design-request' : 'design-reply'}>
                  {step && (
                    <small className="design-tag">
                      {step.id} · {tr(step.label)}
                    </small>
                  )}
                  {text}
                </div>
                {user && <MessageActivity details={requestActivity(activity.byRequest.get(i), design.history[i], tr)} route={activity.routes.get(i)} labels={activityLabels} tr={tr}/>}
                {isBuildFailureKey(failure) && (!error || i!==design.history.length-1) &&
                  <p className="design-muted">{designFailureText(design.history[i],tr)}</p>}
              </React.Fragment>
            ))}
            <MessageActivity details={activity.unassigned} labels={activityLabels} tr={tr}/>
            {busy && <p role="status">{t('discussing')}</p>}
            {error && <p role="alert">{error}</p>}
            {!busy && project?.files === current?.files && currentTest?.failed && (
              <p role="alert" className="design-test-error">{t('testStartupFailed')}</p>
            )}
            {!busy && project?.files === current?.files && issue && (
              <div role="alert" className="design-script-error">
                {issue.kind === 'timeout' ? <>
                  {t('checkTimeout')}{' '}
                  <button disabled={disabled} onClick={() => setAttempt(n => n + 1)}>{t('recheck')}</button>
                </> : <>
                  {issue.kind === 'syntax' ? t('syntaxError') : issue.kind === 'unavailable' ? t('previewUnavailable') : t('runtimeError')}{' '}
                  {issue.kind === 'unavailable' && <button disabled={disabled || currentTest?.failed || ack === probe} onClick={() => setAck(probe)}>{t('ackPreviewUnavailable')}</button>}{' '}
                  {!!issue.line && tr('ui.project.previewLine', {line: issue.line})}{' '}
                  <button disabled={disabled || !!message.trim()} onClick={() => {
                    if (message.trim()) return;
                    const kind = issue.kind === 'syntax' ? 'SyntaxError' : 'JavaScript';
                    const line = issue.line ? tr('ui.project.previewLine', {line: issue.line}) : '';
                    setMessage(tr('ui.project.repairRequest', {kind, line}));
                    document.querySelector('.design-composer #prompt')?.focus();
                  }}>{t('prepareRepair')}</button>
                </>}
              </div>
            )}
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
                referrerPolicy="no-referrer"
                ref={previewFrame}
                key={probe.id}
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
