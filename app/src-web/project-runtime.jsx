import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { actionCommand } from './app-project.mjs';
import { workflowReply } from './review.mjs';

export const ProjectContext = createContext(null);

function sandboxAPI(config) {
  const run = (name, input) =>
    new Promise((resolve, reject) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = ({ data }) => {
        port1.close();
        if (data.error) reject(Error(data.error));
        else resolve(data.value);
      };
      parent.postMessage({ type: 'app-action-v1', name, input }, '*', [port2]);
    });
  const present = (html) => parent.postMessage({ type: 'app-output-v1', html }, '*');
  window.wasmAgentApp = Object.freeze({ ...config, run, present });
}
export function projectScript(config) {
  return (
    '<script>(' +
    sandboxAPI.toString() +
    ')(' +
    JSON.stringify(config).replaceAll('<', '\\u003c') +
    ')</script>'
  );
}

export function ProjectActions({ app, project, frame, present, tr, checkpoint, blocked, working }) {
  const runtime = useContext(ProjectContext);
  const [review, setReview] = useState(null);
  const [running, setRunning] = useState(false);
  const pending = useRef(false);
  useEffect(() => {
    const receive = async (event) => {
      if (!frame.current || event.source !== frame.current.contentWindow || event.origin !== 'null')
        return;
      const { type, name, input, html } = event.data || {};
      if (
        type === 'app-output-v1' &&
        !blocked &&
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
      if (!action || pending.current || blocked) {
        port.postMessage({ error: 'Unavailable' });
        port.close();
        return;
      }
      pending.current = true;
      working(true);
      try {
        if (JSON.stringify(input).length > 65536) throw Error();
        let command;
        if (app.trustedTemplate) {
          command = runtime.skill(action.value, input);
        } else {
          command =
            runtime.remote && action.kind === 'skill'
              ? runtime.skill(action.value, input)
              : actionCommand(app.origin || app.path, action, input, runtime.servers);
          const approved = await new Promise((resolve) => setReview({ command, resolve }));
          if (!approved) throw Error();
        }
        setRunning(true);
        await checkpoint({ pending: name });
        const answer = await runtime.send(command);
        const result = action.kind === 'recipe' && workflowReply(answer);
        if (result?.error) throw Error();
        const value = result?.code ? JSON.parse(result.code.slice(8, -4)) : answer;
        await checkpoint({ pending: null });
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
  }, [runtime, app, project, frame, present, tr, checkpoint, blocked, working]);
  if (running) return <small role="status">{tr('ui.docs.working')}</small>;
  if (!review) return null;
  const answer = (ok) => {
    setReview(null);
    review.resolve(ok);
  };
  return (
    <section className="project-review">
      <strong>{tr('ui.project.request')}</strong>
      <pre>{review.command}</pre>
      <button onClick={() => answer(false)}>{tr('ui.deny.0f7e826a')}</button>
      <button onClick={() => answer(true)}>{tr('ui.allow_once.14c936b6')}</button>
    </section>
  );
}
