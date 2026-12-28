import {Icon} from './icon.jsx';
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
          <Icon name="close"/>
        </button>
      </div>
      {children}
    </dialog>,
    document.body,
  );
}

export function SaveSheet({ app, source, frame, title, tr, close }) {
  const [state, setState] = useState(undefined);
  const [codeOnly, setCodeOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const t = (key, args) => tr('ui.shelf.' + key, args);
  useEffect(() => {
    let active = true;
    captureState(frame.current).then(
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
  }, [frame]);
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
    <Sheet tr={tr}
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

export function AppShelf({ client, tr, close, renderApp }) {
  const [listing, setListing] = useState(null);
  const [query, setQuery] = useState('');
  const [opened, setOpened] = useState(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const t = (key) => tr('ui.shelf.' + key);
  useEffect(() => {
    let active = true;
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
  }, [client, refresh]);
  async function select(item, remove = false) {
    if (busy || (remove && !confirm(t('confirm')))) return;
    setBusy(true);
    setError(false);
    try {
      if (remove) {
        await removeVersion(item);
        setRefresh((n) => n + 1);
      } else
        setOpened({
          ...(await readVersion(client, item)),
          title: item.title,
          origin: item.origin,
          client,
        });
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  const rows = listing?.items.filter((item) =>
    (item.title + ' ' + item.origin).toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <Sheet tr={tr} title={t('title')} close={close}>
      <input
        type="search"
        aria-label={t('search')}
        placeholder={t('search')}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {error && <p role="alert">{t('failed')}</p>}
      {listing?.skipped && <p role="status">{t('skip')}</p>}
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
      <small>{t('privacy')}</small>
      {opened &&
        renderApp(opened, () => {
          setOpened(null);
          setRefresh((n) => n + 1);
        })}
    </Sheet>
  );
}
