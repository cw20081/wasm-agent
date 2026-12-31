import React, { useState, useEffect, useRef } from 'react';
import labels from '../../crates/ui-i18n/locales/en.json';
import { readDesign, saveDesign, compile, createRun, readRun } from './app-session.mjs';
import { AppWindow } from './app-preview.jsx';
import { AppShelf } from './app-shelf.jsx';
import { AppDesigner } from './app-designer.jsx';
import { Modal } from '@mantine/core';
import { Icon } from './icon.jsx';

// Keep routing separate from transient settings and permission dialogs.
export function useAppWorkspace({
  client,
  id,
  remote,
  request,
  refresh,
  scoped,
  state,
  update,
  report,
  tr,
}) {
  const [selected, setSelected] = useState(null);
  const [route, setRoute] = useState({});

  const starting = useRef(false);
  const current = selected && selected.client === client && selected.id === id ? selected : null;
  const run = current?.run;
  useEffect(() => {
    let live = true;
    if (!client || !id) {
      setSelected(null);
      setRoute({});
      return;
    }
    if (current) return;
    setRoute((prev) => (prev.id === id ? prev : {}));
    readRun(client, id)
      .then(async (record) => {
        const project = record && (await compile(record.definition.files));
        const design = record ? null : await readDesign(client, 'conversation:' + id);
        if (live) setSelected({ client, id, run: record, project, design });
      })
      .catch((error) => {
        if (live)
          setSelected({
            client,
            id,
            error: error.message === 'ui.project.mismatch' ? error.message : 'ui.shelf.failed',
          });
      });
    return () => {
      live = false;
    };
  }, [client, id, current]);
  const view = route.id === id ? route : {};
  const go = (page, extra = {}) => {
    setRoute({ id, page, ...extra });
    update({ sidebar: false, dialog: '', error: '' });
  };
  const home = () => go('');
  async function openSession(title, backend, initialize) {
    if (starting.current || state().active !== id) return false;
    let opened=false;
    starting.current = true;
    try {
      await scoped(async () => {
        const existing = new Set(state().sessions.map((item) => item.title));
        const original = title;
        for (let index = 2; existing.has(title); index++) title = original + ' · ' + index;
        const params =
          backend === 'goose'
            ? { backend: 'goose' }
            : { backend: 'local', cwd: '/workspace', mcpServers: [] };
        const { sessionId } = JSON.parse(await request('session/new', params));
        if (!sessionId || sessionId === id || state().active !== sessionId)
          throw Error('ui.shelf.failed');
        try {
          const selected = await initialize(sessionId);
          if (backend === 'local')
            await request('_wasm_agent/session/rename', { sessionId, title }).catch(report);
          setSelected({ client, id: sessionId, ...selected });
          setRoute({});
          opened=true;
        } catch (error) {
          await request('session/load', { sessionId: id, cwd: '/workspace', mcpServers: [] });
          throw error;
        } finally {
          refresh();
        }
      });
    } finally {
      starting.current = false;
    }
    return opened;
  }
  async function launch(definition, initial, query) {
    const project = await compile(definition.files);
    const backend = view.backend || (remote ? 'goose' : 'local');
    await openSession(definition.title, backend, async (sessionId) => ({
      project,
      run: await createRun(client, sessionId, { ...definition, parent: id, query }, initial),
    }));
  }
  function design(source, entry) {
    const title = source ? tr('ui.project.edit') + ' · ' + source.title : tr('ui.project.create');
    return openSession(title, 'local', async (sessionId) => {
      const record = {
        parent: id,
        history: [],
        ...(entry ? {draft:entry.draft} : {}),
        source: source && { title: source.title, path: source.path, files: source.files },
      };
      // Explicit ordinary-chat entry carries the current session's approval
      // mode, rather than silently relaxing it in the new Designer session.
      if (entry?.mode)
        await request('session/set_mode',{sessionId,modeId:entry.mode});
      await saveDesign(client, 'conversation:' + sessionId, record);
      // The autorun flag is deliberately ephemeral and never saved. Reload
      // or reopen restores only the user's draft, not a command to execute.
      return { design: record, startDraft: !!(entry?.autoStart && entry.draft && entry.mode !== 'chat') };
    }).catch(error=>{report(error);return false;});
  }
  async function persist(design) {
    await saveDesign(client, 'conversation:' + id, design);
    setSelected((prev) => (prev?.id === id && prev.client === client ? { ...prev, design } : prev));
  }
  const leave = async () => {
    const { parent, query } = run?.definition || current.design;
    try {
      await scoped(async () => {
        await request('session/load', { sessionId: parent, cwd: '/workspace', mcpServers: [] });
        refresh();
        if (query) setRoute({ id: parent, page: 'library', query });
      });
    } catch {
      go('library');
    }
  };
  const inChat = view.page === 'chat';
  const page = view.page || (run ? 'app' : current?.design ? 'design' : '');
  const show = !!page && !inChat;
  return {
    id,
    run,
    page,
    show,
    go,
    home,
    launch,
    design,
    persist,
    consumeStart:()=>setSelected(prev=>prev?.id===id&&prev.client===client?{...prev,startDraft:false}:prev),
    leave,
    view,
    current,
    loading: client && id && !current,
  };
}

function appConfig(tr, target) {
  return {
    labels: Object.fromEntries(
      Object.keys(labels)
        .filter((k) => k.startsWith('ui.'))
        .map((k) => [k, tr(k)]),
    ),
    target,
  };
}

export function AppWorkspace({ workspace: w, invokeMiniApp, client, tr, remote, target, snapshot, activityLabels, composer, composerReady, designerSubmit, message, setMessage, attachmentCount, sendDraft }) {
  const { page, run, view } = w;
  const destination = target?.join(' · ');
  const config = React.useMemo(() => appConfig(tr, destination), [tr, destination]);
  if (page === 'library')
    return (
      <AppShelf
        client={client}
        tr={tr}
        remote={remote || view.backend === 'goose'}
        create={() => invokeMiniApp({stage:'entry'})}
        launch={w.launch}
        initialQuery={view.query}
        close={w.home}
      />
    );
  if (page === 'design')
    return (
      <AppDesigner
        client={client}
        tr={tr}
        config={config}
        design={w.current.design}
        sessionId={w.id}
        snapshot={snapshot}
        activityLabels={activityLabels}
        {...{composer,composerReady,designerSubmit,message,setMessage,attachmentCount,sendDraft}}
        startRequested={w.current.startDraft}
        consumeStart={w.consumeStart}
        persist={w.persist}
        close={w.leave}
        launch={w.launch}
      />
    );
  if (!run) return null;
  const { definition } = run;
  const app = {
    client,
    title: definition.title,
    origin: definition.path,
    project: w.current.project,
    run,
    trustedTemplate: !!definition.template,
    config,
  };
  return (
    <AppWindow
      key={run.id}
      app={app}
      title={definition.title}
      tr={tr}
      close={w.leave}
      edit={() => invokeMiniApp({stage:'entry',source:definition})}
      chat={() => w.go('chat')}
    />
  );
}

export function SessionChoice({ tr, close, chat, choose }) {
  return (
    <Modal
      opened
      onClose={close}
      title={tr('ui.new_chat.a09bb84d')}
      centered
      closeButtonProps={{ 'aria-label': tr('ui.close.c7fdddf7') }}
    >
      <div className="session-choice">
        {[
          ['ordinary', 'list', chat],
          ['choose', 'panel', choose],
        ].map(([key, icon, onClick]) => (
          <button key={key} className={'session-' + key} onClick={onClick}>
            <Icon name={icon} size={24} />
            <span>
              <strong>{tr('ui.project.' + key)}</strong>
              <small>{tr('ui.project.' + key + 'Hint')}</small>
            </span>
            <Icon name="arrow" />
          </button>
        ))}
      </div>
    </Modal>
  );
}
