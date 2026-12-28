import {Icon} from './icon.jsx';
import React, { useMemo, useRef, useState } from 'react';
import { Modal } from '@mantine/core';
import { amount, maxBytes, readTable, summarize } from './table-report.mjs';

function sample(tr) {
  return tr('ui.table.sample');
}

function Chart({ report }) {
  const values = report.top.map(([, value]) => Number(value));
  const peak = Math.max(1, ...values.map(Math.abs));
  return (
    <div className="report-bars">
      {report.top.map(([label, value], i) => (
        <div key={label}>
          <bdi>{label}</bdi>
          <span>
            <i
              style={{
                width: (Math.abs(values[i]) / peak) * 100 + '%',
                background: value < 0n ? '#dc775c' : '#37b299',
              }}
            />
          </span>
          <strong>{amount(value)}</strong>
        </div>
      ))}
    </div>
  );
}

export function FirstReport({ tr, open }) {
  const table = readTable(sample(tr));
  const report = summarize(table, table.group, table.metric);
  return (
    <section className="first-report">
      <small>
        <b>WASM AGENT</b>　/　{tr('ui.table.local')}
      </small>
      <h2>{tr('ui.table.headline')}</h2>
      <p>{tr('ui.table.intro')}</p>
      <div className="sample-report">
        <div>
          {tr('ui.table.example')}
          <strong>{amount(report.total)}</strong>
        </div>
        <Chart report={report} />
      </div>
      <button type="button" className="report-primary" onClick={() => open(sample(tr))}>
        {tr('ui.table.try')} <Icon name="arrow" size={16}/>
      </button>
      <button type="button" onClick={() => open('')}>
        {tr('ui.table.import')}
      </button>
    </section>
  );
}

// Only the React-rendered summary is exported. Never interpolate source data as markup.
function download(report) {
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>WASM AGENT</title><style>body{max-width:700px;margin:5% auto;padding:1rem;font:16px/1.5 system-ui;color:#152e34;overflow-wrap:anywhere}
.report-bars>div{margin:1rem 0;display:grid;grid-template-columns:25% 1fr minmax(5rem,auto);gap:1rem;align-items:center}
.report-bars i{display:block;height:12px;border-radius:4px}strong{text-align:right;font-variant-numeric:tabular-nums}</style>`;
  const url = URL.createObjectURL(new Blob([html, report.outerHTML], { type: 'text/html' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'wasm-agent-report.html';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function SummaryCopy({ draft, tr }) {
  const input = useRef(null);
  const [status, setStatus] = useState('');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(draft);
      setStatus('ui.table.copied');
    } catch {
      input.current?.select();
      setStatus('ui.table.manual');
    }
  };
  return (
    <>
      <textarea ref={input} readOnly value={draft} rows={7} aria-label={tr('ui.table.review')} />
      <button type="button" onClick={copy}>
        {tr('ui.table.copy')}
      </button>
      {status && <span role="status">{tr(status)}</span>}
    </>
  );
}

function Analysis({ table, tr, onDraft, setup }) {
  const [masked, setMasked] = useState(false);
  const [group, setGroup] = useState(table.group);
  const [metric, setMetric] = useState(table.metric);
  const chart = useRef(null);
  const raw = useMemo(() => summarize(table, group, metric), [table, group, metric]);
  const measure = (i) => (i === -1 ? tr('ui.table.count') : tr('ui.table.sum', { name: table.names[i] }));
  const report = masked
    ? { ...raw, top: raw.top.map(([, value], i) => [tr('ui.table.alias', { id: i + 1 }), value]) }
    : raw;
  const category = masked ? tr('ui.table.masked') : table.names[group];
  const measureName =
    masked && metric !== -1 ? tr('ui.table.sum', { name: tr('ui.table.masked') }) : measure(metric);
  const title = measureName + ' · ' + category;
  const coverage = tr('ui.table.coverage', {
    rows: table.rows.length,
    shown: report.top.length,
    groups: report.count,
  });
  const draft =
    tr('ui.table.question') +
    '\n' +
    JSON.stringify(
      {
        group: category,
        measure: measureName,
        rows: table.rows.length,
        total: amount(report.total),
        groups: report.count,
        top: report.top.map(([key, value]) => [key, amount(value)]),
      },
      null,
      2,
    );
  return (
    <>
      <div className="report-fields">
        <label>
          {tr('ui.table.group')}
          <select
            value={group}
            onChange={(e) => {
              const next = Number(e.target.value);
              setGroup(next);
              if (next === metric) setMetric(-1);
            }}
          >
            {table.groups.map((i) => (
              <option key={i} value={i}>
                {table.names[i]}
              </option>
            ))}
          </select>
        </label>
        <label>
          {tr('ui.table.measure')}
          <select value={metric} onChange={(e) => setMetric(Number(e.target.value))}>
            {[-1, ...table.numeric.filter((i) => i !== group)].map((i) => (
              <option key={i} value={i}>
                {measure(i)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="report-mask">
        <input type="checkbox" checked={masked} onChange={(e) => setMasked(e.target.checked)} />{' '}
        {tr('ui.table.mask')}
      </label>
      <div className="sample-report" ref={chart} aria-live="polite">
        <div>
          <bdi>{title}</bdi>
          <strong>{amount(report.total)}</strong>
        </div>
        <p>{coverage}</p>
        <Chart report={report} />
      </div>
      <details>
        <summary>{tr('ui.table.review')}</summary>
        <p>{tr('ui.table.privacy')}</p>
        <SummaryCopy key={draft} draft={draft} tr={tr} />
        {onDraft && (
          <button type="button" onClick={() => onDraft(draft)}>
            {setup && tr('ui.create_vault.86b2c6d2') + ' · '}
            {tr('ui.table.draft')}
          </button>
        )}
      </details>
      <button type="button" className="report-primary" onClick={() => download(chart.current)}>
        {tr('ui.table.export')}
      </button>
    </>
  );
}

export function ReportDialog({ source, tr, onClose, onDraft, setup }) {
  const [text, setText] = useState(source);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const parse = (value) => {
    try {
      return { table: readTable(value) };
    } catch (e) {
      return { error: e.message };
    }
  };
  const [result, setResult] = useState(() => (source ? parse(source) : {}));
  const load = async (file) => {
    if (!file || loading) return;
    setText('');
    setResult({});
    setError('');
    setLoading(true);
    try {
      if (file.size > maxBytes) return setError('ui.table.size');
      const value = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      setText(value);
      setResult(parse(value));
    } catch {
      setError('ui.table.encoding');
    } finally {
      setLoading(false);
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={tr('ui.table.import')}
      size="lg"
      closeButtonProps={{ 'aria-label': tr('ui.off.c7fdddf7') }}
    >
      <div className="report-dialog">
        <p>{tr('ui.table.help')}</p>
        {result.table ? (
          <>
            <Analysis setup={setup} table={result.table} tr={tr} onDraft={onDraft} />
            <button type="button" onClick={() => setResult({})}>
              {tr('ui.table.edit')}
            </button>
          </>
        ) : (
          <>
            <label
              className="report-drop"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                load(e.dataTransfer.files[0]);
              }}
            >
              {tr('ui.table.drop')}
              <input
                type="file"
                accept=".csv,.tsv,.txt"
                disabled={loading}
                onChange={(e) => {
                  load(e.target.files[0]);
                  e.target.value = '';
                }}
              />
            </label>
            <textarea
              rows={7}
              disabled={loading}
              value={text}
              placeholder={tr('ui.table.paste')}
              aria-label={tr('ui.table.paste')}
              onChange={(e) => {
                setText(e.target.value);
                setResult({});
                setError('');
              }}
            />
            {(error || result.error) && <p role="alert">{tr(error || result.error)}</p>}
            <button
              className="report-primary"
              disabled={!text.trim() || loading}
              onClick={() => {
                setError('');
                setResult(parse(text));
              }}
            >
              {tr('ui.table.run')}
            </button>
            <button
              disabled={loading}
              onClick={() => {
                const value = sample(tr);
                setText(value);
                setResult(parse(value));
              }}
            >
              {tr('ui.table.try')}
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}
