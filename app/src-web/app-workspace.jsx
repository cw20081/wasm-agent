import React, { useState, useEffect, useRef } from 'react';
import labels from '../../crates/ui-i18n/locales/en.json';
import { clearDesign, compile, createRun, readRun } from './app-session.mjs';
import { AppWindow } from './app-preview.jsx';
import { AppShelf } from './app-shelf.jsx';
import { ProjectPlanner } from './design-studio.jsx';
import { saveVersion } from './app-shelf.mjs';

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
        if (live) setSelected({ client, id, run: record, project });
      })
      .catch(() => {
        if (live) setSelected({ client, id, error: true });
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
  async function launch(definition, initial, query, saveCopy = false) {
    if (starting.current || state().active !== id) return;
    starting.current = true;
    try {
      await scoped(async () => {
        const project = await compile(definition.files);
        if (saveCopy)
          await saveVersion(
            client,
            definition.title,
            definition.path || 'APP.md',
            null,
            null,
            definition,
          );
        const existing = new Set(state().sessions.map((item) => item.title));
        let title = definition.title;
        for (let index = 2; existing.has(title); index++) title = definition.title + ' · ' + index;
        const params = remote
          ? { backend: 'goose' }
          : { backend: 'local', cwd: '/workspace', mcpServers: [] };
        const { sessionId } = JSON.parse(await request('session/new', params));
        if (!sessionId || sessionId === id || state().active !== sessionId)
          throw Error('ui.shelf.failed');
        try {
          const record = await createRun(
            client,
            sessionId,
            { ...definition, parent: id, query },
            initial,
          );
          if (!remote) await request('_wasm_agent/session/rename', { sessionId, title }).catch(report);
          if (saveCopy) await clearDesign(view.page + ':' + id).catch(report);
          setSelected({ client, id: sessionId, run: record, project });
          setRoute({});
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
  }
  const leave = async () => {
    const { parent, query } = run.definition;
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
  const page = view.page || (run ? 'app' : '');
  const show = !!page && !inChat;
  return {
    id,
    run,
    page,
    show,
    go,
    home,
    launch,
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

export function AppWorkspace({ workspace: w, client, tr, remote, target, draft }) {
  const { page, run, view } = w;
  const destination = target?.join(' · ');
  const config = React.useMemo(() => appConfig(tr, destination), [tr, destination]);
  if (page === 'library')
    return (
      <AppShelf
        client={client}
        tr={tr}
        remote={remote}
        create={() => w.go('planner')}
        launch={w.launch}
        initialQuery={view.query}
        close={w.home}
      />
    );
  if (page === 'planner' || page === 'edit')
    return (
      <ProjectPlanner
        id={page + ':' + w.id}
        tr={tr}
        client={client}
        close={w.home}
        draft={draft}
        config={config}
        definition={page === 'edit' ? run.definition : null}
        launch={(definition) => w.launch(definition, null, '', true)}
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
      edit={() => w.go('edit')}
      chat={() => w.go('chat')}
    />
  );
}
