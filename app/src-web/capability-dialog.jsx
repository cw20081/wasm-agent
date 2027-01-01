import { miniAppCapability } from './app-entry.mjs';
import {Icon} from './icon.jsx';
import React, { useEffect, useRef, useState } from 'react';
import { Button, Group, Modal, TextInput, Textarea, NativeSelect } from '@mantine/core';
import { matchRows, parameterNames, recipeCommand, recipeFile, skillFile } from './capabilities.mjs';

import { translateError } from './workspace-settings.jsx';
import { pluginOperations } from './tool-registry.js';

const workspace = '_wasm_agent/settings/workspace';

function SkillEditor({ row, rows, request, saved, removed, tr, guard }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [text, setText] = useState('');
  const [previous, setPrevious] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ready = !row || previous !== null;
  const dirty = row ? ready && text !== previous : !!(name || description || text);
  useEffect(() => {
    guard.current = () => !busy && (!dirty || confirm(tr('ui.cap.discardSkill')));
    return () => { guard.current = null; };
  }, [guard, busy, dirty, tr]);
  useEffect(() => {
    if (!row) return;
    let active = true;
    request(workspace, { action: 'read', path: row.path }).then(file => {
      if (!active) return;
      if (file.content == null || file.readOnly) throw Error('ui.cap.none');
      setPrevious(file.content);
      setText(file.content);
    }).catch(e => { if (active) setError(tr(translateError(tr, e))); });
    return () => { active = false; };
  }, [request, row, tr]);

  async function commit(remove) {
    if (busy || !ready || (remove && !confirm(tr('ui.delete_this_workspace_file.da292d05')))) return;
    setBusy(true);
    setError('');
    try {
      let file;
      if (row) {
        file = { path: row.path, previous, ...(remove ? { action: 'delete' } : { action: 'write', content: text }) };
      } else {
        file = skillFile(name, description, text);
        const catalog = await request(workspace, { action: 'list' });
        if (rows.some(item => item.kind === 'skill' && item.name === name.trim()) ||
            catalog.skills.some(item => item.name === name.trim()) ||
            (await request(workspace, { action: 'read', path: file.path })).content != null)
          throw Error('ui.cap.skillDuplicate');
      }
      await request(workspace, file);
      if (remove) removed();
      else saved(file.path);
    } catch (e) {
      setError(tr(translateError(tr, e)));
      setBusy(false);
    }
  }

  return (
    <form className="cap-flow" onChange={() => setError('')}
      onSubmit={e => { e.preventDefault(); commit(false); }}>
      <h2>{row ? row.name : tr('ui.cap.createSkill')}</h2>
      <fieldset disabled={busy || !ready}>
        {!row && <>
          <TextInput id="cap-skill-name" required data-autofocus maxLength={64} autoComplete="off"
            label={tr('ui.cap.skillName')} description={tr('ui.cap.skillHint')}
            placeholder="shift-brief" value={name} onChange={e => setName(e.target.value)} />
          <TextInput id="cap-skill-description" required label={tr('ui.cap.skillDescription')}
            maxLength={512} value={description} onChange={e => setDescription(e.target.value)} />
        </>}
        <Textarea id="cap-skill-body" required autosize minRows={row ? 10 : 5} maxRows={14}
          label={row ? 'SKILL.md' : tr('ui.cap.skillBody')}
          placeholder={row ? undefined : tr('ui.cap.skillExample')}
          value={text} onChange={e => setText(e.target.value)} />
      </fieldset>
      <small>{tr('ui.cap.skillStorage')}<br/>
        <code>{row?.path || '.agents/skills/' + (name.trim() || '…') + '/SKILL.md'}</code>
      </small>
      {error && <p role="alert">{error}</p>}
      <Group justify="space-between">
        {row && <Button type="button" id="cap-skill-delete" color="red" variant="subtle"
          disabled={busy || !ready} onClick={() => commit(true)}>{tr('ui.delete.3c8f5b36')}</Button>}
        <Button id="cap-skill-save" type="submit" disabled={busy || !ready || !dirty}>
          {tr('ui.cap.save')}
        </Button>
      </Group>
    </form>
  );
}

function CreateRecipe({ draft, request, saved, tr }) {
  const [title, setTitle] = useState('');
  const [text, setText] = useState(draft);
  const [types, setTypes] = useState(Object.create(null));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const field = useRef();
  let names;
  try {
    names = parameterNames(text);
  } catch {
    names = null;
  }
  function insertVariable() {
    const { selectionStart: start, selectionEnd: end } = field.current;
    let i = 1;
    while (names?.includes('input_' + i)) i++;
    const token = '{{input_' + i + '}}';
    setText(text.slice(0, start) + token + text.slice(end));
    requestAnimationFrame(() => {
      field.current?.focus();
      field.current?.setSelectionRange(start + 2, start + token.length - 2);
    });
  }
  async function save(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const file = recipeFile(title, text, types);
      if ((await request(workspace, { action: 'read', path: file.path })).content != null)
        throw Error('ui.cap.existing');
      await request(workspace, file);
      saved(file.path);
    } catch (e) {
      setError(tr(String(e?.message || e)));
      setBusy(false);
    }
  }
  return (
    <form className="cap-flow" onSubmit={save}>
      <TextInput
        id="cap-title"
        required
        maxLength={64}
        label={tr('ui.cap.name')}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <Textarea
        id="cap-template"
        required
        ref={field}
        autosize
        minRows={4}
        maxRows={10}
        value={text}
        onChange={(e) => setText(e.target.value)}
        label={tr('ui.cap.template')}
      />
      <Group>
        <Button type="button" variant="light" onClick={insertVariable} id="cap-variable">
          {tr('ui.cap.variable')}
        </Button>
        <small>{tr('ui.cap.variableHint')}</small>
      </Group>
      {!names && <p role="alert">{tr('ui.cap.invalid')}</p>}
      {names?.map((name) => (
        <NativeSelect
          key={name}
          label={name}
          value={Object.hasOwn(types, name) ? types[name] : 'string'}
          onChange={(e) => setTypes({ ...types, [name]: e.target.value })}
          data={['string', 'number', 'boolean', 'date'].map((value) => ({
            value,
            label: tr('ui.cap.' + value),
          }))}
        />
      ))}
      <small>{tr('ui.cap.store')}</small>
      {error && <p role="alert">{error}</p>}
      <Button id="cap-save" type="submit" disabled={!names || busy}>
        {tr('ui.cap.save')}
      </Button>
    </form>
  );
}

function Parameter({ item, value, change, tr }) {
  const { key, description, input_type: type, options, requirement } = item;
  const props = {
    label: key,
    description: description !== key ? description : undefined,
    value,
    required: requirement !== 'optional' && item.default == null,
    onChange: (e) => change(e.target.value),
  };
  if (type === 'select' || type === 'boolean')
    return (
      <NativeSelect {...props} data={['', ...(type === 'select' ? options || [] : ['true', 'false'])]} />
    );
  if (type === 'string') return <Textarea {...props} autosize minRows={2} maxRows={8} />;
  if (type === 'file')
    return (
      <TextInput
        {...props}
        description={[props.description, tr('ui.cap.file')].filter(Boolean).join(' · ')}
      />
    );
  return <TextInput {...props} type={type} step={type === 'number' ? 'any' : undefined} />;
}

function Prepare({ row, draft, request, insert, submit, tr }) {
  const skill = row.kind === 'skill';
  const [args, setArgs] = useState(draft);
  const [values, setValues] = useState(() =>
    Object.fromEntries((row.parameters || []).map((p) => [p.key, p.default ?? ''])),
  );
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const output = useRef(null);
  useEffect(() => {
    if (preview) output.current?.scrollIntoView({ block: 'nearest' });
  }, [preview]);
  const inputs = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ''));
  const command = skill ? '/skill ' + row.name + ' ' + args.trim() : recipeCommand(row.path, inputs);
  const review = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      setPreview(
        await request(
          workspace,
          skill
            ? { action: 'preview_skill', name: row.name, args: args.trim() || undefined }
            : { action: 'preview_recipe', path: row.path, values: inputs },
        ),
      );
    } catch (e) {
      setError(tr(String(e?.message || e)));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="cap-flow"
      onSubmit={review}
      onChange={() => {
        setPreview(null);
        setError('');
      }}
    >
      <fieldset disabled={busy}>
        {skill ? (
          <Textarea
            id="cap-task"
            autosize
            minRows={3}
            maxRows={8}
            label={tr('ui.cap.task')}
            value={args}
            onChange={(e) => setArgs(e.target.value)}
          />
        ) : (
          row.parameters.map((item) => (
            <Parameter
              item={item}
              key={item.key}
              tr={tr}
              value={values[item.key]}
              change={(value) => setValues({ ...values, [item.key]: value })}
            />
          ))
        )}
      </fieldset>
      {error && <p role="alert">{error}</p>}
      {preview ? (
        <section ref={output} className="cap-flow">
          <strong>{tr(preview.code ? 'ui.cap.script' : 'ui.cap.rendered')}</strong>
          <pre id="cap-preview">
            {preview.code
              ? JSON.stringify(preview.input, null, 2) + '\n\n' + preview.code
              : preview.prompt}
          </pre>
          <small>{tr('ui.cap.review')}</small>
          <Group justify="flex-end">
            <Button variant="light" type="button" id="cap-insert" onClick={() => insert(command)}>
              {tr('ui.cap.insert')}
            </Button>
            {submit && (
              <Button type="button" id="cap-run" onClick={() => submit(command)}>
                {tr('ui.cap.run')}
              </Button>
            )}
          </Group>
        </section>
      ) : (
        <Button loading={busy} id="cap-review" type="submit">
          {tr('ui.cap.preview')}
        </Button>
      )}
    </form>
  );
}

function Plugin({ row, draft, launch, insert, tr, chat }) {
  const [task, setTask] = useState(draft);
  return (
    <div className="cap-flow">
      <details>
        <summary>{tr('ui.cap.schema')}</summary>
        <pre>{JSON.stringify(row.schema, null, 2)}</pre>
      </details>
      {row.panel && (
        <Button variant="light" id="cap-launch" onClick={() => launch(row.panel)}>
          {tr('ui.cap.open')}
        </Button>
      )}
      {chat ? (
        <p role="status">{tr('ui.cap.chat')}</p>
      ) : (
        <>
          <Textarea
            id="cap-task"
            autosize
            minRows={3}
            label={tr('ui.cap.task')}
            value={task}
            onChange={(e) => setTask(e.target.value)}
          />
          <small>{tr('ui.cap.permissions')}</small>
          <Button
            id="cap-insert"
            disabled={!task.trim()}
            onClick={() => insert(tr('ui.cap.use', { tool: row.name }) + '\n' + task.trim())}
          >
            {tr('ui.cap.insert')}
          </Button>
        </>
      )}
    </div>
  );
}

function Catalog({ rows, query, filter, search, choose, tr }) {
  const [cursor, setCursor] = useState(0);
  const found = matchRows(rows, query, 'all');
  const matches = filter === 'all' ? found : found.filter((row) => row.kind === filter);
  const move = (e) => {
    if (e.nativeEvent.isComposing || !matches.length) return;
    if (e.key === 'Enter' && matches[cursor]) {
      e.preventDefault();
      return choose(matches[cursor]);
    }
    if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    const next = (cursor + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
    setCursor(next);
    document.getElementById('cap-hit-' + next)?.scrollIntoView({ block: 'nearest' });
  };
  return (
    <>
      <TextInput
        id="cap-search"
        autoFocus
        data-autofocus
        autoComplete="off"
        value={query}
        onKeyDown={move}
        aria-label={tr('ui.cap.search')}
        placeholder={tr('ui.cap.search')}
        onChange={(e) => {
          setCursor(0);
          search(e.target.value, filter);
        }}
      />
      <div className="cap-filters">
        {['all', 'skill', 'recipe', 'tool'].map((kind) => (
          <button
            type="button"
            key={kind}
            data-category={kind}
            aria-pressed={kind === filter}
            onClick={() => {
              setCursor(0);
              search(query, kind);
            }}
          >
            {tr('ui.cap.' + kind)}{' '}
            <span>
              {kind === 'all' ? found.length : found.filter((row) => row.kind === kind).length}
            </span>
          </button>
        ))}
      </div>
      <div className="cap-list" key={query + filter}>
        {!matches.length && <p role="status">{tr('ui.cap.none')}</p>}
        {matches.map((row, i) => (
          <button
            key={row.path || row.name}
            id={'cap-hit-' + i}
            data-kind={row.kind}
            className={cursor === i ? 'cap-hit focused' : 'cap-hit'}
            onClick={() => choose(row)}
            onFocus={() => setCursor(i)}
            onMouseMove={() => setCursor(i)}
          >
            <span className="cap-symbol">
              <Icon name={row.kind === 'skill' ? 'sparkle' : row.kind === 'recipe' ? 'list' : 'tool'}/>
            </span>
            <span>
              <strong>{row.title}</strong>
              <small>{row.description}</small>
            </span>
            <span className="cap-label">{row.group}</span>
          </button>
        ))}
      </div>
    </>
  );
}

export function CapabilityDialog({ tr, searchTerms, request, plugins, draft, close, insert, submit, launch, chat, openDesigner }) {
  const [data, setData] = useState(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [selected, select] = useState(null);
  const guard = useRef(null);
  const [deleted, setDeleted] = useState(false);
  const [savedPath, setSaved] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    request(workspace, { action: 'capabilities' })
      .then((catalog) => {
        if (!active) return;
        setData(catalog);
        if (savedPath) {
          const saved = catalog.rows.find((row) => row.path === savedPath);
          select(saved || null);
          if (!saved) setError(tr('ui.cap.none'));
        }
      })
      .catch((e) => {
        if (active) setError(tr(String(e?.message || e)));
      });
    return () => {
      active = false;
    };
  }, [request, savedPath, deleted, tr]);
  const rows = (data?.rows || []).map((row) => ({
    ...row,
    title: row.builtin ? tr('ui.cap.skill.' + row.name.replaceAll('-', '_')) : row.name,
    original: row.builtin
      ? row.description + ' ' + searchTerms('ui.cap.skill.' + row.name.replaceAll('-', '_'),
          'ui.cap.help.' + row.name.replaceAll('-', '_'))
      : row.description,
    description: row.builtin ? tr('ui.cap.help.' + row.name.replaceAll('-', '_')) : row.description,
    group: row.builtin ? tr('ui.cap.builtin') : row.script ? 'JavaScript' : tr('ui.cap.' + row.kind),
  }));
  // Give the user's own workflows and skills precedence over built-ins.
  rows.sort((a, b) => Number(Boolean(a.builtin)) - Number(Boolean(b.builtin)));
  for (const { pkg: plugin, tool, name } of pluginOperations(plugins)) {
    const group = plugin.builtin ? tr(plugin.name) : plugin.name;
    rows.push({
      kind: 'tool',
      title: tool.name,
      group,
      name,
      description: tool.description,
      schema: tool.inputSchema,
      panel: plugin.view ? plugin.id : null,
    });
  }
  const current =
    selected &&
    rows.find(
      (row) => selected.kind === row.kind && (row.path || row.name) === (selected.path || selected.name),
    );
  const create = selected?.kind === 'create';
  function choose(row) {
    if (guard.current && !guard.current()) return;
    setDeleted(false);
    if(openDesigner&&miniAppCapability(row)){openDesigner();return;}
    setError('');
    select(row);
    setSaved('');
  }
  function fill(value, apply = insert) {
    if (draft.trim() && !value.endsWith(draft.trim()) && !confirm(tr('ui.cap.replace'))) return;
    apply(value);
  }
  return (
    <Modal
      opened
      onClose={() => { if (!guard.current || guard.current()) close(); }}
      size="lg"
      title={tr('ui.cap.title')}
      closeButtonProps={{ 'aria-label': tr('ui.off.c7fdddf7') }}
    >
      <div id="capabilities" className="cap-flow">
        {error && <p role="alert">{error}</p>}
        {!data && !error && <p role="status">{tr('ui.cap.loading')}</p>}
        {data &&
          (selected ? (
            <>
              <Group>
                <Button size="compact-sm" variant="subtle" id="cap-back" onClick={() => choose(null)}>
                  ← {tr('ui.cap.back')}
                </Button>
                {savedPath && current && <span role="status">{tr(current.kind === 'skill' ? 'ui.cap.skillSaved' : 'ui.cap.saved')}</span>}
              </Group>
              {selected.kind === 'skillEditor' ? (
                <SkillEditor {...{ request, tr, rows, guard }} row={selected.row}
                  saved={path => { select(null); setSaved(path); }}
                  removed={() => { select(null); setSaved(''); setDeleted(true); setQuery(''); }} />
              ) : create ? (
                <CreateRecipe {...{ draft, request, tr }} saved={setSaved} />
              ) : current ? (
                <>
                  <h2>{current.title}</h2>
                  <small>{current.path || current.name}</small>
                  {current.kind === 'skill' && !current.builtin && !data.readOnly &&
                    ['.agents/skills/', '.goose/skills/'].some(root => current.path === root + current.name + '/SKILL.md') &&
                    <Group><Button variant="light" id="cap-edit-skill" onClick={() => choose({ kind: 'skillEditor', row: current })}>
                      {tr('ui.cap.editSkill')}
                    </Button></Group>}
                  {current.description !== current.title && <div>{current.description}</div>}
                  {current.kind === 'tool' ? (
                    <Plugin row={current} {...{ tr, launch, draft, chat }} insert={fill} />
                  ) : (
                    <Prepare
                      submit={submit ? (command) => fill(command, submit) : null}
                      row={current}
                      {...{ request, draft, tr }}
                      insert={fill}
                    />
                  )}
                </>
              ) : (
                <p>{tr('ui.cap.none')}</p>
              )}
            </>
          ) : (
            <>
              {deleted && <small role="status">{tr('ui.cap.skillDeleted')}</small>}
              <Catalog
                {...{ rows, query, filter, tr, choose }}
                search={(value, kind) => {
                  setQuery(value);
                  setFilter(kind);
                }}
              />
              {data.skipped > 0 && <small>{tr('ui.cap.skipped', { count: data.skipped })}</small>}
              <Group justify="space-between">
                <small>{tr('ui.cap.keys')}</small>
                {!data.readOnly && (
                  <Group gap="xs">
                    <Button variant="light" id="cap-create-skill" onClick={() => choose({ kind: 'skillEditor' })}>
                      <Icon name="plus"/> {tr('ui.cap.createSkill')}
                    </Button>
                    <Button variant="light" id="cap-create" onClick={() => choose({ kind: 'create' })}>
                      <Icon name="plus"/> {tr('ui.cap.create')}
                    </Button>
                  </Group>
                )}
              </Group>
            </>
          ))}
      </div>
    </Modal>
  );
}
