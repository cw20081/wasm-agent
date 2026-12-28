import {Icon} from './icon.jsx';
import React, { useEffect, useRef, useState } from 'react';
import { Modal, Stack, Group, Text, Button, Textarea, TextInput, Progress } from '@mantine/core';
import { AppWindow } from './app-preview.jsx';
import { campaignPage, prohibited, runCampaign, stages } from './campaign.mjs';

export function CampaignDialog({ client, tr, close, ask }) {
  const t = (key) => tr('ui.team.' + key);
  const [target] = useState(() => JSON.parse(client.documentTarget()));
  const [input, setInput] = useState(null);
  const [done, setDone] = useState([]);
  const [current, setCurrent] = useState(null);
  const [error, setError] = useState('');
  const [app, setApp] = useState(null);
  const control = useRef(null);
  const end = useRef(null);
  useEffect(() => () => control.current?.abort(), []);
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'nearest' });
  }, [current, done]);
  const complete = done.length === stages.length;
  async function run(project) {
    if (control.current) return;
    setInput(project);
    setError('');
    const abort = new AbortController();
    control.current = abort;
    try {
      await runCampaign(
        project,
        done,
        (prompt) => ask(...target, prompt),
        (step) => {
          if (step.text) setDone((items) => [...items, step]);
          else setCurrent(step);
        },
        abort.signal,
      );
    } catch (e) {
      setError(abort.signal.aborted ? t('paused') : t('failed'));
    } finally {
      control.current = null;
      setCurrent(null);
    }
  }
  function start(event) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    const project = {
      brief: values.brief.trim(),
      draft: values.draft.trim(),
      budget: Number(values.budget),
      cta: values.cta.trim(),
      terms: values.terms
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
    };
    if (!project.brief || !project.cta || prohibited(project.cta, project.terms).length) {
      setError(t('invalid'));
      return;
    }
    run(project);
  }
  function dismiss() {
    if (current || (input && !confirm(t('discard')))) return;
    close();
  }
  const field = (name, maxLength) => ({ name, label: t(name), maxLength, required: true });
  return (
    <>
      <Modal
        opened
        title={t('title')}
        size="lg"
        onClose={dismiss}
        withCloseButton={!current}
        closeOnClickOutside={false}
      >
        {!target ? (
          <Text>{tr('ui.report.denied')}</Text>
        ) : !input ? (
          <form className="team-form" onSubmit={start}>
            <Stack gap="sm">
              <Text size="sm">{t('hint')}</Text>
              <Textarea {...field('brief', 1500)} minRows={3} />
              <Group grow>
                <TextInput {...field('cta', 100)} />
                <TextInput
                  type="number"
                  name="budget"
                  label={t('budget')}
                  required
                  min="1"
                  max="1000000000"
                  step="1"
                />
              </Group>
              <Textarea name="draft" label={t('draft')} maxLength={500} />
              <TextInput name="terms" label={t('terms')} maxLength={200} />
              <details>
                <summary>{t('route')}</summary>
                {stages.map((s) => (
                  <p key={s.id}>
                    {t(s.id)} · {s.needs.map(t).join(' + ') || t('brief')}
                  </p>
                ))}
              </details>
              <Text size="sm">
                {t('privacy')}{' '}
                <bdi>
                  {target[1]} · {target[0]}
                </bdi>
              </Text>
              {error && <Text role="alert">{error}</Text>}
              <Button type="submit">{t('start')}</Button>
            </Stack>
          </form>
        ) : (
          <Stack className="team-run" gap="sm">
            <Group justify="space-between">
              <strong>{complete ? t('internal') : t('route')}</strong>
              <b>
                {done.length} / {stages.length}
              </b>
            </Group>
            <Progress value={(done.length / stages.length) * 100} color="teal" />
            <div style={{ maxHeight: '44dvh', overflow: 'auto', overflowWrap: 'anywhere' }}>
              {prohibited(input.draft, input.terms).length > 0 && (
                <Text c="orange" size="sm">
                  {t('rejected')}
                </Text>
              )}
              {done.map((step) => (
                <section
                  key={step.id}
                  data-role={step.id}
                  style={{ borderBottom: '1px solid #8098a944', padding: '12px 0' }}
                >
                  <Text fw={600}>{t(step.id)} <Icon name="check" size={16}/></Text>
                  <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>
                    {step.id === 'media'
                      ? t('search') +
                        ' ' +
                        JSON.parse(step.text).search +
                        ' · LinkedIn ' +
                        JSON.parse(step.text).linkedin
                      : step.text}
                  </Text>
                </section>
              ))}
              <div ref={end} />
            </div>
            {current && (
              <Text role="status">
                {t(current.id)} · {t('working')} {current.attempt}/3
              </Text>
            )}
            {error && <Text role="alert">{error}</Text>}
            {complete ? (
              <Button
                className="team-open"
                onClick={() =>
                  setApp({ client, title: t('title'), source: campaignPage(input, done, tr) })
                }
              >
                {t('open')}
              </Button>
            ) : current ? (
              <Button variant="subtle" onClick={() => control.current?.abort()}>
                {t('pause')}
              </Button>
            ) : (
              <Button className="team-resume" onClick={() => run(input)}>
                {t('resume')}
              </Button>
            )}
          </Stack>
        )}
      </Modal>
      {app && <AppWindow app={app} title={app.title} tr={tr} close={() => setApp(null)} />}
    </>
  );
}
