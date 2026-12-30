import projects from '../generated/projects.json';
import { materialize } from './app-session.mjs';
import { workspaceProjects } from './app-project.mjs';
import { Icon } from './icon.jsx';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { captureState, listVersions, readVersion, removeVersion, saveVersion } from './app-shelf.mjs';

function Sheet({ title, close, children, tr }) {
  const ref = useRef(null);
  useEffect(() => {
    const node = ref.current;
    node.showModal();
    return () => node.close();
  }, []);
  return createPortal(
    <dialog
      className="app-sheet"
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="app-head">
        <strong>{title}</strong>
        <button className="sheet-close" onClick={close} aria-label={tr('ui.close.c7fdddf7')}>
          <Icon name="close" />
        </button>
      </div>
      {children}
    </dialog>,
    document.body,
  );
}

export function SaveSheet({ app, source, frame, sandboxEnabled = true, title, tr, close }) {
  const [state, setState] = useState(undefined);
  const [codeOnly, setCodeOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const t = (key, args) => tr('ui.shelf.' + key, args);
  useEffect(() => {
    let active = true;
    captureState(frame.current, sandboxEnabled).then(
      (data) => {
        if (active) setState(data);
      },
      () => {
        if (active) {
          setState(null);
          setError('capture');
        }
      },
    );
    return () => {
      active = false;
    };
  }, [frame, sandboxEnabled]);
  async function save(event) {
    event.preventDefault();
    const name = event.currentTarget.elements.versionName.value.trim();
    if (!name || busy) return;
    setBusy(true);
    try {
      await saveVersion(
        app.client,
        name,
        app.path || app.origin || 'HTML',
        source,
        codeOnly ? null : state,
      );
      close(true);
    } catch {
      setError('failed');
      setBusy(false);
    }
  }
  return (
    <Sheet
      tr={tr}
      title={t('save')}
      close={() => {
        if (!busy) close(false);
      }}
    >
      <form onSubmit={save} className="save-version">
        <label>
          {t('name')}
          <input
            name="versionName"
            maxLength={100}
            required
            pattern=".*\S.*"
            defaultValue={title.slice(0, 100)}
          />
        </label>
        <p>
          {state === undefined
            ? tr('ui.cap.loading')
            : state?.custom
              ? t('custom')
              : state?.fields
                ? t('fields', { n: state.fields.length })
                : t('only')}
        </p>
        {state && (
          <>
            <details>
              <summary>{t('details')}</summary>
              <pre>
                {JSON.stringify(state.custom ? JSON.parse(state.custom) : state.fields, null, 2)}
              </pre>
            </details>
            <label>
              <input
                type="checkbox"
                checked={codeOnly}
                onChange={(e) => setCodeOnly(e.target.checked)}
              />{' '}
              {t('codeOnly')}
            </label>
          </>
        )}
        <small>{t('privacy')}</small>
        {error && <p role="alert">{t(error)}</p>}
        <button disabled={busy || state === undefined} type="submit">
          {t('save')}
        </button>
      </form>
    </Sheet>
  );
}

export function AppShelf({ client, tr, close, launch, remote, create, initialQuery }) {
  const [workspace, setWorkspace] = useState([]);
  const [listing, setListing] = useState(null);
  const [query, setQuery] = useState(initialQuery || '');
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const t = (key) => tr('ui.shelf.' + key);
  useEffect(() => {
    let active = true;
    if (!remote)
      workspaceProjects(client).then(
        (items) => {
          if (active) setWorkspace(items.map(item=>({...item,title:tr(item.title)})));
        },
        () => {
          if (active) setError(true);
        },
      );
    listVersions(client).then(
      (data) => {
        if (active) setListing(data);
      },
      () => {
        if (active) setError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [client, refresh, remote]);
  async function select(item, remove = false) {
    if (busy || (remove && !confirm(t('confirm')))) return;
    setBusy(true);
    setError(false);
    try {
      if (remove) {
        await removeVersion(item);
        setRefresh((n) => n + 1);
      } else {
        const saved = await readVersion(client, item);
        await launch(
          await materialize(client, saved.definition || { source: saved.source, title: item.title }),
          saved.state,
          query,
        );
      }
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  async function start({ id, title, path, files }) {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      await launch(await materialize(client, { title, path, files, template: id }), null, query);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  const templates = Object.entries(projects).map(([id, files]) => ({
    id,
    files,
    title: tr(files['APP.md'].match(/^# (.+)/m)[1]),
  }));
  const filter = (item) => item.title.toLowerCase().includes(query.trim().toLowerCase());
  const group = (key, items) =>
    items.some(filter) && (
      <section className="project-group">
        <strong>{tr('ui.project.' + key)}</strong>
        <div>
          {items.filter(filter).map((item) => (
            <button
              key={item.id || item.path}
              disabled={busy}
              data-app={item.id || item.path}
              onClick={() => start(item)}
            >
              <Icon name={item.path ? 'file' : 'panel'} />
              <span>{item.title}</span>
              <Icon name="arrow" />
            </button>
          ))}
        </div>
      </section>
    );
  const rows = listing?.items.filter((item) =>
    (item.title + ' ' + item.origin).toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <section className="app-sheet app-library">
      <div className="app-head">
        <h1>{t('title')}</h1>
        <button className="sheet-close" disabled={busy} onClick={close}>
          {tr('ui.project.back')}
        </button>
      </div>
      <p>{tr('ui.project.libraryHint')}</p>
      <div className="library-search">
        <input
          type="search"
          aria-label={t('search')}
          placeholder={t('search')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {error && <p role="alert">{t('failed')}</p>}
        {listing?.skipped && <p role="status">{t('skip')}</p>}
        {!remote && (
          <button disabled={busy} className="project-create" onClick={create}>
            <Icon name="plus" />
            {tr('ui.project.create')}
          </button>
        )}
      </div>
      {group('workspace', workspace)}
      {group('templates', templates)}
      <strong>{tr('ui.project.versions')}</strong>
      <div className="version-list">
        {!listing && !error && <p>{tr('ui.cap.loading')}</p>}
        {!rows?.length && listing && <p>{t(listing.items.length ? 'none' : 'empty')}</p>}
        {rows?.map((item) => (
          <div key={item.id}>
            <button disabled={busy} className="resume-version" onClick={() => select(item)}>
              <strong>{item.title}</strong>
              <small>
                {item.origin} · {new Date(item.created).toLocaleString(document.documentElement.lang)}
              </small>
              <span>
                {t(item.progress ? 'state' : 'source')} · {t('open')} ↗
              </span>
            </button>
            <button
              className="remove-version"
              disabled={busy}
              onClick={() => select(item, true)}
              aria-label={t('remove') + ' ' + item.title}
            >
              {tr('ui.delete.3c8f5b36')}
            </button>
          </div>
        ))}
      </div>
      <small>{tr('ui.project.storage')}</small>
    </section>
  );
}
