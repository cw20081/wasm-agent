import React, { createContext, useContext, useLayoutEffect, useRef, useState } from 'react';
import { actionCommand, verifyRecipe, resolveActionPin, activeActionGrants, autoAppAction } from './app-project.mjs';
import { workflowReply } from './review.mjs';
import { appFrameMessage } from './preview.mjs';

export const ProjectContext = createContext(null);

function sandboxAPI(config, wrapped) {
  const host = wrapped ? parent.parent : parent;
  const markUnavailable = config.preview && window.__wasmAgentPreviewUnavailable;
  delete window.__wasmAgentPreviewUnavailable;
  const run = (name, input) =>
    new Promise((resolve, reject) => {
      if (config.preview) {
        const error = Error(config.labels['ui.project.testHint']);
        if (typeof markUnavailable === 'function') markUnavailable(error);
        reject(error);
        return;
      }
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = ({ data }) => {
        port1.close();
        if (data.error) reject(Error(data.error));
        else resolve(data.value);
      };
      host.postMessage({ type: 'app-action-v1', name, input }, '*', [port2]);
    });
  const present = (html) => host.postMessage({ type: 'app-output-v1', html }, '*');
  window.wasmAgentApp = Object.freeze({ ...config, run, present });
}
export function projectScript(config, sandboxEnabled = false) {
  return (
    '<script>(' +
    sandboxAPI.toString() +
    ')(' +
    JSON.stringify(config).replaceAll('<', '\\u003c') + ',' + (sandboxEnabled !== false) +
    ')</script>'
  );
}

export function ProjectActions({ app, project, frame, sandboxEnabled = true, present, tr, checkpoint, recovery, revoking, onInterrupted, working }) {
  const runtime = useContext(ProjectContext);
  const [review, setReview] = useState(null);
  const [error, setError] = useState('');
  const [running, setRunning] = useState(false);
  const pending = useRef(false);
  useLayoutEffect(() => {
    const receive = async (event) => {
      if (!appFrameMessage(event, frame.current, sandboxEnabled))
        return;
      const { type, name, input, html } = event.data || {};
      if (
        type === 'app-output-v1' &&
        !recovery.current &&
        !revoking?.current &&
        !pending.current &&
        typeof html === 'string' &&
        html.length <= 2097152
      ) {
        present(html);
        return;
      }
      const port = event.ports[0];
      if (!port || type !== 'app-action-v1') return;
      const action = project.actions.get(name);
      if (!action || pending.current || recovery.current || revoking?.current || runtime.mode === 'chat' || runtime.available === false) {
        port.postMessage({ error: 'Unavailable' });
        port.close();
        return;
      }
      pending.current = true;
      working(true);
      setError('');
      try {
        if (JSON.stringify(input).length > 65536) throw Error();
        let command, pin, decision = 'once', remember = false;
        if (app.trustedTemplate) {
          command = runtime.skill(action.value, input);
        } else {
          try {
            pin = await resolveActionPin(app, runtime, action);
          } catch (error) {
            if (action.kind === 'recipe') {
              setError('ui.project.recipeChanged');
              throw error;
            }
            // Unknown/missing skill metadata can never confer a grant.
          }
          const grants = activeActionGrants(app.run, runtime.approvalScope);
          const rememberable = !!pin?.key && (action.kind !== 'recipe' || pin.fileParameters === false);
          const remembered = rememberable && grants.includes(pin.key);
          const automatic = autoAppAction(runtime, action, pin);
          const makeCommand = (oneShot) =>
            runtime.remote && action.kind === 'skill'
              ? runtime.skill(action.value, input)
              : actionCommand(app.origin || app.path, action, input, runtime.servers,
                pin && !pin.builtin ? {digest:pin.digest,
                  allowFileParameters:oneShot && action.kind === 'recipe' && pin.fileParameters === true} : undefined);
          if (!remembered && !automatic) {
            // The dialog exposes the actual explicit one-shot command, including
            // the file-input policy if the selected recipe uses file parameters.
            decision = await new Promise(resolve => setReview({
              command: makeCommand(true), action, input, resolve, rememberable,
              fileInputs: pin?.fileInputs, fileUnknown: action.kind==='recipe' && !!pin && pin.fileParameters===null,
            }));
            if (!decision || revoking?.current) throw Error();
            if (decision === 'session' && !rememberable) throw Error();
            remember = decision === 'session';
          }
          command = makeCommand(!remembered && !automatic && !remember);
        }
        if ((app.run || app.test) && action.kind === 'recipe') {
          try {
            await verifyRecipe(app.client,
              app.run?.definition || {files:project.files,path:app.origin},action);
          } catch {
            setError('ui.project.recipeChanged');
            throw Error();
          }
        }
        if (revoking?.current) throw Error();
        setRunning(true);
        await checkpoint({ pending: name });
        let value;
        try {
          const answer = await runtime.send(command);
          const result = action.kind === 'recipe' && workflowReply(answer);
          if (result?.error) throw Error();
          value = result?.code ? JSON.parse(result.code.slice(8, -4)) : answer;
          // A reusable grant exists only after the native pinned execution
          // succeeds. No grant is stored on rejection, parse failure, or interrupted checkpoint.
          const grantPatch = remember ? { actionGrants: [...new Set([
            ...activeActionGrants(app.run, runtime.approvalScope), pin.key,
          ])] } : {};
          await checkpoint({ pending: null, ...grantPatch });
        } catch (error) {
          // The action may have taken effect before the transport, decoding,
          // or final checkpoint failed. Do not accept a second attempt until
          // the owner explicitly acknowledges the pending action.
          onInterrupted();
          throw error;
        }
        port.postMessage({ value });
      } catch {
        port.postMessage({ error: tr('ui.docs.failed') });
      } finally {
        port.close();
        pending.current = false;
        setRunning(false);
        working(false);
      }
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [runtime, app, project, frame, sandboxEnabled, present, tr, checkpoint, recovery, revoking, onInterrupted, working]);
  if (running) return <small role="status">{tr('ui.docs.working')}</small>;
  if (error && !review) return <p role="alert">{tr(error)}</p>;
  if (!review) return null;
  const answer = (ok) => {
    setReview(null);
    review.resolve(ok);
  };
  return (
    <section className="project-review" role="alertdialog" aria-label={tr('ui.project.request')}>
      <strong>{tr('ui.project.request')}</strong>
      <div>
        {tr('ui.project.kind.' + review.action.kind)} · <bdi>{review.action.value}</bdi>
      </div>
      {review.action.kind === 'acp' && <p>{tr('ui.project.externalAction')}</p>}
      {review.rememberable && <p>{tr('ui.project.actionGrantScope')}</p>}
      {review.fileUnknown && <p role="note">{tr('ui.project.unknownFileInputs')}</p>}
      {!!review.fileInputs?.length && <div className="project-file-warning" role="note">
        <strong>{tr('ui.project.fileInputs')}</strong>
        <ul>{review.fileInputs.map(({key,default:fallback})=><li key={key}>
          <bdi>{key}</bdi> · <bdi>{Object.hasOwn(review.input,key)?String(review.input[key]):fallback??'—'}</bdi>
        </li>)}</ul>
      </div>}
      <details key={review.command}>
        <summary>{tr('ui.arguments.247f0687')}</summary>
        <pre>{review.command}</pre>
      </details>
      <button type="button" autoFocus onClick={() => answer(false)}>{tr('ui.deny.0f7e826a')}</button>
      <button onClick={() => answer('once')}>{tr('ui.allow_once.14c936b6')}</button>
      {review.rememberable && <button onClick={() => answer('session')}>{tr('ui.project.allowActionSession')}</button>}
    </section>
  );
}
