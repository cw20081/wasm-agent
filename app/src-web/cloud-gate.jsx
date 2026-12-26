import React, { useEffect, useState } from 'react';
import { changeSession, detachSession, linked, sessionStatus } from './cloud-session.js';

export function CloudGate({ gate, prefs }) {
  const t = (en, zh) => (prefs.locale === 'en' ? en : zh);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { client, pending } = gate;
  const waiting = busy || pending;
  useEffect(() => {
    if (waiting || !prefs.idle_minutes) return;
    const timer = setTimeout(() => location.reload(), prefs.idle_minutes * 60000);
    return () => clearTimeout(timer);
  }, [waiting, prefs.idle_minutes]);
  let status;
  try {
    if (linked()) status = sessionStatus(client);
  } catch {
    /* Locked or replaced Vault. */
  }
  const closing = ['closing', 'releasing'].includes(status?.phase);
  const reason = error || gate.error;
  const message =
    {
      'Cloud workspace in use': t('Cloud workspace in use', '其他裝置正在使用此雲端工作區'),
      'Cloud session changed. Reopen the workspace.': t(
        'Cloud session changed. Reopen the workspace.',
        '工作階段已更換，請重新開啟工作區。',
      ),
      'Open the cloud session to continue.': t(
        'Open the cloud session to continue.',
        '請開啟雲端工作階段以繼續。',
      ),
      'Close the other workspace tab and retry.': t(
        'Close the other workspace tab and retry.',
        '請關閉其他工作區分頁再重試。',
      ),
      'ui.maintenance.other_tabs': t(
        'Close the other workspace tab and retry.',
        '請關閉其他工作區分頁再重試。',
      ),
    }[reason] || reason;
  const submit = async (event) => {
    event.preventDefault();
    if (waiting) return;
    const action = event.nativeEvent.submitter?.value ?? 'open';
    const credentials = Object.fromEntries(new FormData(event.target));
    setBusy(true);
    setError('');
    try {
      if (action === 'detach') {
        if (
          !confirm(t('Continue locally without cloud sync?', '確定要解除連結並離線使用本機副本？'))
        )
          return;
        await detachSession(client);
      } else {
        const recover =
          action === 'recover'
            ? () =>
                confirm(
                  t(
                    'Confirm the old device and its background jobs have stopped. Unsynced edits remain on that device. Recover?',
                    '請確認原裝置和背景任務已停止。未同步的修改會留在原裝置。確定要接管嗎？',
                  ),
                )
            : undefined;
        await changeSession(client, { credentials, recover, release: closing });
      }
      location.reload();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <main
      id="cloud-gate"
      style={{ maxWidth: 520, margin: '10vh auto', padding: 24, overflow: 'auto' }}
    >
      <h2>{t('Exclusive cloud session', '獨佔雲端工作階段')}</h2>
      <p role="status">{waiting ? t('Synchronizing…', '同步中…') : message}</p>
      {!!status?.conflicts && (
        <p>
          {t('Conflicts saved separately: ', '已另存衝突版本數量 ')}
          {status.conflicts}
        </p>
      )}
      {status && (
        <form onSubmit={submit}>
          <fieldset disabled={waiting}>
            <button id="cloud-open" value="open">
              {closing ? t('Retry handoff', '重試交接') : t('Open session', '開啟工作階段')}
            </button>
            <details>
              <summary>{t('Renew credentials', '更新連線憑證')}</summary>
              {(status.kind === 'drive'
                ? ['token']
                : ['accessKeyId', 'secretAccessKey', 'sessionToken']
              ).map((field) => (
                <label key={field}>
                  {field}
                  <input name={field} type="password" autoComplete="off" />
                </label>
              ))}
            </details>
            {!closing && (
              <button id="cloud-recover" value="recover">
                {t('Recover stopped device', '接管已停止的裝置')}
              </button>
            )}
            {status.phase === 'standby' && (
              <button id="cloud-detach" value="detach">
                {t('Disconnect', '解除連結')}
              </button>
            )}
          </fieldset>
        </form>
      )}
      <button disabled={waiting} onClick={() => location.reload()}>
        {t('Lock', '鎖定')}
      </button>
    </main>
  );
}
