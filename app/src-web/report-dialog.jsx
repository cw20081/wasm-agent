import React, { useState } from 'react';
import { Modal, Button, TextInput, Stack, Text } from '@mantine/core';
import { AppWindow } from './app-preview.jsx';
import { designReport, reportPage } from './numeric-report.mjs';

export function ReportDialog({ client, tr, ask, close }) {
  const [target] = useState(() => JSON.parse(client.documentTarget()));
  const [attempt, setAttempt] = useState(null);
  const [error, setError] = useState('');
  const [app, setApp] = useState(null);
  const busy = attempt !== null;
  const t = (key) => tr('ui.report.' + key);
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    setError('');
    try {
      const schema = await designReport(
        form.get('task').trim(),
        form.get('sample').trim(),
        (prompt, index) => {
          setAttempt(index);
          return ask(...target, prompt);
        },
      );
      setApp({ title: schema.title, source: reportPage(schema, tr), client });
    } catch (e) {
      setError(e.message === 'ui.report.invalid' ? t('invalid') : tr('ui.docs.failed'));
    } finally {
      setAttempt(null);
    }
  }
  if (app) return <AppWindow app={app} title={app.title} tr={tr} close={close} />;
  return (
    <Modal
      opened
      onClose={busy ? () => {} : close}
      withCloseButton={!busy}
      title={t('title')}
      size="lg"
    >
      {target ? (
        <form onSubmit={submit} className="report-form">
          <Stack>
            <Text size="sm">{t('hint')}</Text>
            <TextInput
              required
              pattern=".*\S.*"
              name="task"
              maxLength={600}
              disabled={busy}
              label={t('task')}
            />
            <TextInput
              required
              pattern=".*\S.*"
              name="sample"
              maxLength={512}
              disabled={busy}
              label={t('sample')}
            />
            <Text size="sm" c="dimmed">
              {t('privacy')}{' '}
              <bdi>
                {target[1]} · {target[0]}
              </bdi>
            </Text>
            {error && <p role="alert">{error}</p>}
            {busy && (
              <Text role="status">
                {t(attempt ? 'retry' : 'working')} · {attempt + 1}/3
              </Text>
            )}
            <Button type="submit" loading={busy}>
              {t('build')}
            </Button>
          </Stack>
        </form>
      ) : (
        <p>{t('denied')}</p>
      )}
    </Modal>
  );
}
