import React, { useEffect, useRef, useState } from 'react';
import { Modal, Button, Group, Text, Textarea } from '@mantine/core';

function Sources({ answer, selected, tr }) {
  const show = (index) => {
    const el = document.getElementById('excerpt-' + index);
    el?.focus();
    el?.scrollIntoView({ block: 'center' });
  };
  return (
    <section className="doc-answer">
      <h3>{tr('ui.docs.answer')}</h3>
      <div>
        {answer.split(/(\[\d+\])/).map((part, key) => {
          const index = Number(part.slice(1, -1)) - 1;
          return key % 2 && selected[index] ? (
            <button key={key} type="button" onClick={() => show(selected[index].index)}>
              {part}
            </button>
          ) : (
            part
          );
        })}
      </div>
      <p>{tr('ui.docs.verify')}</p>
    </section>
  );
}

export function DocumentDialog({ client, bases, tr, ask, close, append }) {
  const worker = useRef(null);
  const [target] = useState(() => JSON.parse(client.documentTarget()));
  const [files, setFiles] = useState(null);
  const [question, setQuestion] = useState('');
  const [results, setResults] = useState(null);
  const [checked, setChecked] = useState([]);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    const w = new Worker(new URL('document-search.js', document.baseURI), { type: 'module' });
    worker.current = w;
    w.onmessage = ({ data }) => {
      if (data.results) setResults(data.results);
      else if (data.error) setError(data.error);
      else setFiles(data);
      setBusy(false);
    };
    w.onerror = () => {
      setBusy(false);
      setError('ui.docs.failed');
    };
    return () => w.terminate();
  }, []);
  const reset = () => {
    setAnswer('');
    setChecked([]);
    setResults(null);
    setError('');
  };
  const replace = (e) => {
    const files = Array.from(e.currentTarget.files);
    if (!files.length) return;
    e.currentTarget.value = '';
    reset();
    setFiles(null);
    setBusy(true);
    worker.current.postMessage({ files });
  };
  const search = () => {
    reset();
    setBusy(true);
    worker.current.postMessage({ question });
  };
  const selected = (results || []).flatMap((row, index) =>
    checked.includes(index) ? [{ ...row, index }] : [],
  );
  const prompt =
    selected.map(({ text }, i) => '[' + (i + 1) + '] ' + text).join('\n\n') + '\n\n' + question.trim();
  const submit = async () => {
    setBusy(true);
    setError('');
    setAnswer('');
    try {
      setAnswer(await ask(...target, prompt));
    } catch {
      setError('ui.docs.failed');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      opened
      onClose={close}
      title={tr('ui.docs.title')}
      size="xl"
      closeButtonProps={{ 'aria-label': tr('ui.off.c7fdddf7') }}
    >
      <div className="doc-qa">
        {target ? (
          <div className="doc-target">
            <strong>{tr('ui.docs.endpoint')}</strong> · <bdi>{target[1]}</bdi>
            <br />
            {target[0]}
          </div>
        ) : (
          <div role="note">
            {tr('ui.docs.denied')}{' '}
            {bases === null ? tr('ui.docs.loopback') : bases.length ? bases.join(', ') : tr('ui.docs.none')}
          </div>
        )}
        <p>{tr('ui.docs.help')}</p>
        <Group>
          <label>
            {tr('ui.docs.files')}
            <input id="doc-files" type="file" multiple disabled={busy} onChange={replace} />
          </label>
          <label>
            {tr('ui.docs.folder')}
            <input
              id="doc-folder"
              type="file"
              webkitdirectory=""
              multiple
              disabled={busy}
              onChange={replace}
            />
          </label>
        </Group>
        {files && <p role="status">{tr('ui.docs.loaded', files)}</p>}
        <Textarea
          id="doc-question"
          maxLength={1000}
          autosize
          minRows={2}
          label={tr('ui.docs.question')}
          disabled={busy}
          value={question}
          onChange={(e) => {
            reset();
            setQuestion(e.target.value);
          }}
        />
        <Button id="doc-search" disabled={busy || !files?.count || !question.trim()} onClick={search}>
          {tr('ui.docs.search')}
        </Button>
        {results?.length === 0 && <p>{tr('ui.docs.empty')}</p>}
        {results?.length > 0 && (
          <>
            <p>{tr('ui.docs.select')}</p>
            <div className="doc-results">
              {results.map(({ text, name, line }, i) => {
                const pos = selected.findIndex((row) => row.index === i);
                return (
                  <label key={i} tabIndex={-1} id={'excerpt-' + i}>
                    <input
                      type="checkbox"
                      checked={pos !== -1}
                      disabled={busy || (pos === -1 && checked.length >= 6)}
                      onChange={(e) => {
                        setAnswer('');
                        setError('');
                        setChecked(e.target.checked ? [...checked, i] : checked.filter((x) => x !== i));
                      }}
                    />
                    <strong>
                      {pos !== -1 ? '[' + (pos + 1) + '] ' : ''}
                      <bdi>{name}</bdi> · L{line}
                    </strong>
                    <div>{text}</div>
                  </label>
                );
              })}
            </div>
            {selected.length > 0 && target && (
              <>
                <details>
                  <summary>{tr('ui.docs.preview')}</summary>
                  <div>{prompt}</div>
                </details>
                <p>{tr('ui.docs.privacy')}</p>
                <Button id="doc-send" disabled={busy} onClick={submit}>
                  {tr(busy ? 'ui.docs.working' : 'ui.docs.send')}
                </Button>
              </>
            )}
          </>
        )}
        {error && <p role="alert">{tr(error)}</p>}
        {answer && (
          <>
            <Sources {...{ answer, selected, tr }} />
            <details>
              <summary>{tr('ui.docs.draft')}</summary>
              <p>{tr('ui.docs.warn')}</p>
              <Button id="doc-draft" onClick={() => append(answer)}>
                {tr('ui.docs.draft')}
              </Button>
            </details>
          </>
        )}
      </div>
    </Modal>
  );
}
