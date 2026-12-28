import React, { useEffect, useState } from 'react';
import { changeSession, detachSession, linked, sessionStatus } from './cloud-session.js';

export function CloudGate({ gate, prefs }) {
  const t = key => globalThis.wasmAgentTranslate?.(key) ?? key;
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
      'Cloud workspace in use': t('ui.inline.cloud_workspace_in_use.8d27cead'),
      'Cloud session changed. Reopen the workspace.': t('ui.inline.cloud_session_changed_reopen_the_workspa.f1496294'),
      'Open the cloud session to continue.': t('ui.inline.open_the_cloud_session_to_continue.33c9b731'),
      'Close the other workspace tab and retry.': t('ui.inline.close_the_other_workspace_tab_and_retry.b852683e'),
      'ui.maintenance.other_tabs': t('ui.inline.close_the_other_workspace_tab_and_retry.b852683e'),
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
          !confirm(t('ui.inline.continue_locally_without_cloud_sync.e97e6e25'))
        )
          return;
        await detachSession(client);
      } else {
        const recover =
          action === 'recover'
            ? () =>
                confirm(
                  t('ui.inline.confirm_the_old_device_and_its_backgroun.a508359d'),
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
      <h2>{t('ui.inline.exclusive_cloud_session.ae22e351')}</h2>
      <p role="status">{waiting ? t('ui.inline.synchronizing.91b9655b') : message}</p>
      {!!status?.conflicts && (
        <p>
          {t('ui.inline.conflicts_saved_separately.763e6f99')}
          {status.conflicts}
        </p>
      )}
      {status && (
        <form onSubmit={submit}>
          <fieldset disabled={waiting}>
            <button id="cloud-open" value="open">
              {closing ? t('ui.inline.retry_handoff.96aa95c8') : t('ui.inline.open_session.0e0db177')}
            </button>
            <details>
              <summary>{t('ui.inline.renew_credentials.52f41f24')}</summary>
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
                {t('ui.inline.recover_stopped_device.8cb61f5d')}
              </button>
            )}
            {status.phase === 'standby' && (
              <button id="cloud-detach" value="detach">
                {t('ui.inline.disconnect.07e11f32')}
              </button>
            )}
          </fieldset>
        </form>
      )}
      <button disabled={waiting} onClick={() => location.reload()}>
        {t('ui.inline.lock.fffb6140')}
      </button>
    </main>
  );
}
