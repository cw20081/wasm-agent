import React, { useState } from 'react';
import { Button, Textarea, Stack, TextInput } from '@mantine/core';
import { ProjectPlan, lines, Flow } from './project-plan.jsx';
import { compile, saveDesign, readDesign } from './app-session.mjs';

import { AppWindow } from './app-preview.jsx';

export function ProjectPlanner(props) {
  const [initial, setInitial] = useState();
  const { client, id, tr } = props;
  React.useEffect(() => {
    let live = true;
    readDesign(client, id)
      .then((value) => {
        if (live) setInitial(value);
      })
      .catch(() => {
        if (live) setInitial(false);
      });
    return () => {
      live = false;
    };
  }, [client, id]);
  if (initial === undefined) return <p>{tr('ui.cap.loading')}</p>;
  if (initial === false) return <p role="alert">{tr('ui.shelf.failed')}</p>;
  return <Studio {...props} initial={initial} />;
}
function Studio({ tr, close, draft, definition, config, launch, initial, client, id }) {
  const [saved, setSaved] = useState(!!initial);
  const [dirty, setDirty] = useState(false);
  async function save() {
    setBusy(true);
    try {
      await saveDesign(client, id, { title, goals, steps, files, file });
      setSaved(true);
      setDirty(false);
      setError('');
    } catch {
      setError(tr('ui.shelf.failed'));
    } finally {
      setBusy(false);
    }
  }
  const t = (key) => tr('ui.project.' + key);
  const [title, setTitle] = useState(
    initial?.title ?? (definition ? definition.title + ' · ' + t('copy') : t('new')),
  );
  const [goals, setGoals] = useState(initial?.goals || '');
  const [steps, setSteps] = useState(initial?.steps || '');
  const [files, setFiles] = useState(
    initial?.files ||
      definition?.files || {
        'index.html': '<!doctype html>\n<html>\n<body>\n  <main></main>\n</body>\n</html>',
        'styles.css': 'body { font: 1rem system-ui; padding: 1rem; }',
        'main.js': '',
      },
  );
  const [file, setFile] = useState(initial?.file ?? (definition ? 'APP.md' : ''));
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const flow = lines(steps);
  const diagram = flow
    .map((label, i) => 'N' + i + '["' + label.replaceAll('"', "'") + '"]')
    .join(' --> ');
  const plan = lines(goals).map((goal) => '- [ ] ' + goal);
  if (diagram) plan.push('~~~mermaid', 'flowchart LR', diagram, '~~~');
  const source = definition
    ? files
    : {
        ...files,
        'APP.md': [
          '# ' + title,
          ...plan,
          '{{include index.html}}',
          '{{include styles.css}}',
          '{{include main.js}}',
        ].join('\n'),
      };
  const submit = (e) => {
    e.preventDefault();
    draft(
      [tr('ui.app.start'), ...(title.trim() && title !== t('new') ? ['# ' + title] : []), ...plan].join(
        '\n',
      ),
    );
  };
  async function prepare(test) {
    setBusy(true);
    setError('');
    try {
      const project = await compile(source);
      // Edited templates are user code. Never transfer bundled app privileges.
      const copy = { title: title.trim(), files: source, path: definition?.path };
      if (test) setPreview({ project, test: true, origin: copy.path, config });
      else await launch(copy);
    } catch (e) {
      setError(tr(e.message === 'ui.shelf.failed' ? 'ui.shelf.failed' : 'ui.project.invalid'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className="app-studio"
      onChange={() => {
        setSaved(false);
        setDirty(true);
      }}
    >
      <div className="app-head">
        <h1>{t('design')}</h1>
        <div>
          {saved && <small>{t('savedDraft')}</small>}
          <button className="save-design" disabled={busy || !dirty} onClick={save}>
            {t('saveDraft')}
          </button>
          <button
            className="studio-back"
            disabled={busy}
            onClick={() => {
              if (!dirty || confirm(tr('ui.editor.discard'))) close();
            }}
          >
            {t('back')}
          </button>
        </div>
      </div>
      <p>{t(definition ? 'branchHint' : 'designHint')}</p>
      <TextInput
        label={tr('ui.shelf.name')}
        maxLength={100}
        value={title}
        onChange={(e) => setTitle(e.currentTarget.value)}
      />
      <div className="studio-tabs" role="group" aria-label={t('code')}>
        {!definition && (
          <button aria-pressed={!file} onClick={() => setFile('')}>
            {t('plan')}
          </button>
        )}
        {Object.keys(files)
          .sort((a, b) => Number(b === 'APP.md') - Number(a === 'APP.md') || a.localeCompare(b))
          .map((name) => (
            <button key={name} aria-pressed={name === file} onClick={() => setFile(name)}>
              {name}
            </button>
          ))}
      </div>
      {file ? (
        <div className="studio-editor">
          <textarea
            aria-label={file}
            spellCheck={false}
            value={files[file]}
            onChange={(e) => setFiles({ ...files, [file]: e.target.value })}
          />
          {file === 'APP.md' && (
            <ProjectPlan source={files[file].split(/(?:~~~|```)actions|\{\{include/)[0]} tr={tr} />
          )}
        </div>
      ) : (
        <form className="project-planner" onSubmit={submit}>
          <Stack>
            <Textarea
              required
              label={t('goals')}
              description={t('onePerLine')}
              autosize
              minRows={3}
              maxRows={8}
              value={goals}
              onChange={(e) => setGoals(e.currentTarget.value)}
              maxLength={3000}
            />
            <Textarea
              label={t('steps')}
              description={t('optional')}
              autosize
              minRows={2}
              maxRows={8}
              value={steps}
              onChange={(e) => setSteps(e.currentTarget.value)}
              maxLength={2000}
            />
            <Button type="submit" disabled={!lines(goals).length}>
              {t('draft')}
            </Button>
          </Stack>
          <aside>
            <strong>{t('checklist')}</strong>
            {lines(goals).map((goal, i) => (
              <p key={i}>☐ {goal}</p>
            ))}
            {flow.length > 0 && <Flow steps={flow} />}
          </aside>
        </form>
      )}
      {file && (
        <div className="studio-controls">
          <button
            disabled={busy || !title.trim()}
            className="studio-preview"
            onClick={() => prepare(true)}
          >
            {t('test')}
          </button>
          <button
            disabled={busy || !title.trim()}
            className="studio-launch"
            onClick={() => prepare(false)}
          >
            {t('branch')}
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {preview && <AppWindow app={preview} title={title} tr={tr} close={() => setPreview(null)} />}
    </section>
  );
}
