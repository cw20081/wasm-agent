import {Icon} from './icon.jsx';
import { linked, sessionStatus } from './cloud-session.js';
import React, { useEffect, useState, useRef } from 'react';
import {
  connections,
  github,
  services,
  listDriveFiles,
  deviceLogin,
  installationLogin,
  pkceLogin,
  registeredCallback,
} from './connections.mjs';
import { bytes, newKey, s3Store, requestEnrollment, approveEnrollment } from './sync-store.mjs';
import { driveStore, createDriveIndex } from './drive.mjs';
import { syncLocal } from './sync-local.js';

const syncLabels = { drive: 'Google Drive · appDataFolder', s3: 'S3 / R2 / MinIO' };

export function Connections({ client, running, locale, onCloud, tr }) {
  const t = (en, zh) => (locale === 'en' ? en : zh);
  const manager = connections(client);
  const requireSyncProvider = (kind, target) => {
    if (linked() || !manager.canSync(kind)) throw Error('ui.sync.choose_one');
    if (target) manager.assertSyncTarget(kind, target);
  };
  const cloud = linked() && sessionStatus(client);
  const savedTargets = Object.keys(syncLabels).filter(kind => manager.get(kind));
  const [syncChoice, setSyncChoice] = useState('s3');
  const [syncEditor, setSyncEditor] = useState(false);
  const selectedSync = savedTargets.length === 1 ? savedTargets[0] : syncChoice;
  const showSyncEditor = !cloud && savedTargets.length < 2 && syncEditor;
  const [config, set] = useState({ region: 'auto', prefix: 'wasm-agent' });
  const [message, notice] = useState(''),
    [pending, wait] = useState(false);
  const [token, password] = useState(''),
    [repo, repository] = useState(''),
    [op, operation] = useState('repositories');
  const [clientId, identify] = useState(''),
    [code, display] = useState('');
  const [packet, prepare] = useState(null),
    [refs, showRefs] = useState([]);
  const [publicId, publicClient] = useState(''),
    [oauth, signing] = useState(false);
  const [driveKey, setDriveKey] = useState('');
  const [driveToken, authorize] = useState(''),
    [headId, selectIndex] = useState('');
  const [invite, invitation] = useState(null),
    [payload, transfer] = useState('');
  const controller = useRef();
  useEffect(() => () => controller.current?.abort(), []);
  const run = async (action) => {
    if (pending) return;
    wait(true);
    notice('');
    const c = (controller.current = new AbortController());
    try {
      await action(AbortSignal.any([c.signal, AbortSignal.timeout(900000)]));
    } catch (e) {
      notice(tr(String(e.message)));
    } finally {
      wait(false);
      display('');
    }
  };
  function field(name, label, secret = false) {
    return (
      <label>
        {label}
        <input
          id={'sync-' + name}
          type={secret ? 'password' : 'text'}
          autoComplete="off"
          value={config[name] || ''}
          onChange={(e) => set({ ...config, [name]: e.target.value })}
        />
      </label>
    );
  }
  async function drive(exclusive = false) {
    requireSyncProvider('drive');
    const saved = manager.get('drive');
    const id = headId || saved?.id,
      token = driveToken || saved?.token;
    const same = id === saved?.id;
    const syncKey = driveKey || (same && saved?.syncKey);
    if (!syncKey) throw Error('Missing sync key');
    const options = {
      syncKey,
      archive: packet?.archive,
      references: same ? saved?.references : [],
      checkpoint: same ? saved?.checkpoint : undefined,
      previousKey: same ? saved?.syncKey : undefined,
    };
    if (exclusive) return onCloud({kind:'drive', config:{id, token, ...options}});
    const { conflicts } = await syncLocal(client, driveStore(token, id), options, undefined, {
      before: () => requireSyncProvider('drive', {id}),
      persist: ({ checkpoint, references }) =>
        manager.save('drive', { id, token, syncKey, checkpoint, references }),
    });
    alert(t('Synced. Conflicts: ', '同步完成，衝突數量為 ') + conflicts.length);
    location.reload();
  }
  async function sync(rotate = false, exclusive = false) {
    requireSyncProvider('s3');
    const saved = manager.get('s3');
    let input = saved;
    if (!rotate && config.endpoint) input = config;
    else if (!rotate && saved && config.syncKey) input = { ...saved, syncKey: config.syncKey };
    if (rotate && (!saved || !config.syncKey || config.syncKey === saved.syncKey))
      throw Error(t('Generate and save a fresh sync key first', '請先產生並另存一組新的同步鑰匙'));
    if (
      rotate &&
      !confirm(
        t(
          'Have you revoked the old storage credentials and saved the new sync key?',
          '是否已撤銷舊裝置的儲存憑證並另存新同步鑰匙？',
        ),
      )
    )
      return;
    if (!input?.syncKey)
      throw Error(
        t('Configure storage and save your sync key first', '請先設定儲存位置並保存同步鑰匙'),
      );
    const same = saved && ['endpoint', 'bucket', 'prefix'].every((k) => saved[k] === input[k]);
    const connection = { ...input, checkpoint: same ? saved.checkpoint : undefined };
    const options = {
      ...connection,
      previousKey: same ? saved.syncKey : undefined,
      references: same ? saved.references : [],
      archive: packet?.archive,
    };
    if (exclusive) return onCloud({kind:'s3',config:options});
    const { conflicts } = await syncLocal(client, s3Store(connection), options,
      rotate ? config.syncKey : undefined, {
        before: () => requireSyncProvider('s3', connection),
        persist: ({ checkpoint, references }) => manager.save('s3', {
          ...connection,
          syncKey: rotate ? config.syncKey : connection.syncKey,
          checkpoint,
          references,
        }),
      });
    alert(
      t('Synced. Reload to apply changes. Conflicts: ', '同步完成，重新載入套用變更。衝突數量為 ') +
        conflicts.length,
    );
    location.reload();
  }
  return (
    <section className="settings-block" id="connections">
      <h3>{t('Connections and sync', '連線與同步')}</h3>
      {cloud && <>
        <p>{cloud.kind.toUpperCase()} · {t('Exclusive session · Conflicts: ','獨佔工作階段 · 同步衝突數量 ')}{cloud.conflicts}</p>
        <button type="button" id="cloud-release" disabled={pending} onClick={()=>run(()=>onCloud())}>
        {t('Finish current work, sync and release', '等待工作完成，同步並釋放雲端工作階段')}
      </button></>}
      <fieldset disabled={running || pending}>
        <details>
          <summary><Icon name="chevron" size={16}/> GitHub</summary>
          <label>
            OAuth Client ID
            <input value={clientId} onChange={(e) => identify(e.target.value)} />
          </label>
          <button
            type="button"
            disabled={!clientId}
            onClick={() =>
              run(async (signal) => {
                const value = await deviceLogin(clientId, display, signal);
                signal.throwIfAborted();
                manager.save('github', value);
                notice('GitHub ✓');
              })
            }
          >
            GitHub Device Flow (repo)
          </button>
          <label>
            Fine-grained PAT
            <input
              type="password"
              autoComplete="off"
              value={token}
              onChange={(e) => password(e.target.value)}
            />
          </label>
          <button
            type="button"
            disabled={!token}
            onClick={() =>
              run(() => {
                manager.save('github', { token });
                password('');
                notice('GitHub ✓');
              })
            }
          >
            {t('Save in Vault', '存入 Vault')}
          </button>
          <button
            type="button"
            onClick={() =>
              run(async (signal) => {
                manager.save('github', await installationLogin(signal));
                notice('GitHub App ✓');
              })
            }
          >
            {t('GitHub App · enterprise broker', 'GitHub App · 企業授權服務')}
          </button>
          <label>
            owner/repo
            <input value={repo} onChange={(e) => repository(e.target.value)} />
          </label>
          <select value={op} onChange={(e) => operation(e.target.value)}>
            {Object.keys(services.github.operations).map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
          <button
            type="button"
            onClick={() =>
              run(async (signal) =>
                notice(
                  JSON.stringify(await github(manager, op, repo, signal), null, 2).slice(0, 12000),
                ),
              )
            }
          >
            {t('Read', '讀取')}
          </button>
          <button
            type="button"
            onClick={() =>
              run(() => {
                manager.forget('github');
                notice('GitHub ×');
              })
            }
          >
            {t('Forget locally', '移除本機連線')}
          </button>
        </details>
        <details id="sync-references">
          <summary><Icon name="chevron" size={16}/> {t('Provider transfer and plugin sources', '模型連線移轉與插件來源')}</summary>
          <p>
            {t(
              'Optional. Encrypt the current API profile for the next sync. Keep the transfer code separate. Import adds an inactive profile.',
              '選用。將目前 API 設定與憑證加密，加入下次同步。請分開保存移轉碼。匯入後需手動切換設定。',
            )}
          </p>
          <button
            id="sync-export-profile"
            type="button"
            disabled={!!packet}
            onClick={() => run(() => prepare(JSON.parse(client.providerArchive())))}
          >
            {t('Include active provider once', '本次加入使用中的模型連線')}
          </button>
          {packet && (
            <>
              <input id="sync-transfer-code" readOnly value={packet.code} />
              <button type="button" onClick={() => prepare(null)}>
                {t('Cancel', '取消')}
              </button>
            </>
          )}
          <button
            type="button"
            id="sync-show-references"
            onClick={() =>
              run(() =>
                showRefs(
                  ['s3', 'drive'].flatMap((id) =>
                    (manager.get(id)?.references || []).map(([key, data]) => ({
                      key: id + '/' + key,
                      value: JSON.parse(new TextDecoder().decode(bytes(data))),
                    })),
                  ),
                ),
              )
            }
          >
            {t('View received items', '檢視已接收項目')}
          </button>
          {refs.map(({ key, value }) =>
            key.includes('/providers/') ? (
              <button
                type="button"
                key={key}
                className="sync-import-profile"
                onClick={() =>
                  run(() => {
                    const code = prompt(t('Provider transfer code', '模型連線移轉碼'));
                    if (code) {
                      client.importProviderArchive(value, code.trim());
                      notice('Provider ✓');
                    }
                  })
                }
              >
                {t('Import', '匯入')} {key}
              </button>
            ) : (
              <p key={key}>
                {value.name} · {value.url}
              </p>
            ),
          )}
        </details>
        <details id="drive-files">
          <summary><Icon name="chevron" size={16}/> Google Drive · drive.file</summary>
          <p>
            {t(
              'Separate permission to list files opened with this app. Does not grant access to sync data.',
              '單獨授權列出此應用程式開啟的檔案，不授予同步資料存取權。',
            )}
          </p>
          <label>
            Drive Client ID
            <input value={publicId} onChange={(e) => publicClient(e.target.value)} />
          </label>
          <button
            type="button"
            disabled={!publicId}
            onClick={() =>
              run(async (signal) => {
                signing(true);
                try {
                  manager.save('documents', await pkceLogin('documents', publicId, signal));
                  notice('drive.file ✓');
                } finally {
                  signing(false);
                }
              })
            }
          >
            {t('Authorize drive.file', '授權 drive.file')}
          </button>
          <button
            type="button"
            onClick={() =>
              run(async (signal) =>
                notice(JSON.stringify(await listDriveFiles(manager, signal), null, 2)),
              )
            }
          >
            {t('List files', '列出檔案')}
          </button>
          <button
            type="button"
            onClick={() =>
              run(() => {
                manager.forget('documents');
                notice('drive.file ×');
              })
            }
          >
            {t('Forget locally', '移除本機連線')}
          </button>
        </details>
      </fieldset>
      <fieldset className="sync-provider-options" disabled={running || pending}>
        <legend>{tr('ui.sync.workspace')}</legend>
        <p>{tr('ui.sync.choose_one')}</p>
        {!cloud && savedTargets.length < 2 && (
          <div className="sync-provider-picker">
            {savedTargets.length === 0 ? (
              <label htmlFor="workspace-sync-provider">
                {tr('ui.sync.provider')}
                <select id="workspace-sync-provider" value={syncChoice} disabled={syncEditor}
                  onChange={event => setSyncChoice(event.currentTarget.value)}>
                  {Object.entries(syncLabels).map(([kind, label]) =>
                    <option key={kind} value={kind}>{label}</option>)}
                </select>
              </label>
            ) : <strong>{syncLabels[selectedSync]}</strong>}
            <button type="button" id="workspace-sync-edit" aria-expanded={syncEditor}
              onClick={() => setSyncEditor(!syncEditor)}>
              {tr(syncEditor ? 'ui.close.c7fdddf7' : savedTargets.length ? 'ui.sync.manage' : 'ui.sync.add')}
            </button>
          </div>
        )}
        {!cloud && ['drive', 's3'].map(kind => manager.get(kind) && !manager.canSync(kind) && (
          <button type="button" key={kind} onClick={() => run(() => manager.forget(kind))}>
            {tr('ui.sync.remove', {provider: kind === 'drive' ? 'Google Drive' : 'S3 / R2 / MinIO'})}
          </button>
        ))}
        {showSyncEditor && selectedSync === 'drive' && <section id="drive-sync" aria-label={syncLabels.drive}>
          <p>
            {t(
              'Use a drive.appdata access token. Create the index only on the first device. Save its ID and sync key separately. A strong ETag is required.',
              '使用 drive.appdata 權杖。僅在首部裝置建立索引，另存索引 ID 及同步鑰匙。需要服務端提供強 ETag。',
            )}
          </p>
          <label>
            Public OAuth Client ID
            <input value={publicId} onChange={(e) => publicClient(e.target.value)} />
          </label>
          <code>{registeredCallback()}</code>
          <button
            type="button"
            id="drive-login"
            disabled={!publicId}
            onClick={() =>
              run(async (signal) => {
                signing(true);
                try {
                  authorize((await pkceLogin('drive', publicId, signal)).token);
                } finally {
                  signing(false);
                }
              })
            }
          >
            OAuth PKCE
          </button>
          <label>
            Access token
            <input
              type="password"
              autoComplete="off"
              value={driveToken}
              onChange={(e) => authorize(e.target.value)}
            />
          </label>
          <label>
            Index ID
            <input value={headId} onChange={(e) => selectIndex(e.target.value)} />
          </label>
          <button
            type="button"
            onClick={() => run(async () => selectIndex(await createDriveIndex(driveToken)))}
          >
            {t('Create index', '建立索引')}
          </button>
          <label>
            {t('Sync key', '同步鑰匙')}
            <input
              type="password"
              autoComplete="off"
              value={driveKey}
              onChange={(e) => setDriveKey(e.target.value)}
            />
          </label>
          <button type="button" onClick={() => setDriveKey(newKey())}>
            {t('Generate key', '產生鑰匙')}
          </button>
          <button
            type="button"
            disabled={!driveKey}
            onClick={() => run(() => navigator.clipboard.writeText(driveKey))}
          >
            {t('Copy key', '複製鑰匙')}
          </button>
          <details className="sync-manual">
            <summary><Icon name="chevron" size={16}/> {tr('ui.sync.manual')}</summary>
            <button type="button" onClick={() => run(() => drive())}>
              {t('Sync and reload', '同步並重開')}
            </button>
          </details>
          <button
            type="button"
            onClick={() =>
              run(() => {
                manager.forget('drive');
                setSyncEditor(false);
                authorize('');
                selectIndex('');
                setDriveKey('');
                notice('Drive ×');
              })
            }
          >
            {t('Forget locally', '移除本機連線')}
          </button>
          <button type="button" id="cloud-drive" onClick={()=>run(()=>drive(true))}>
            {t('Open exclusive cloud session', '開啟獨佔雲端工作階段')}
          </button>
        </section>}
        {showSyncEditor && selectedSync === 's3' && <section id="s3-sync" aria-label={syncLabels.s3}>
          <p>
            {t(
              'Sync all sandbox files, chats, theme and language. Use a private prefix. Save the sync key separately before the first sync. Leave endpoint blank to reuse the saved connection.',
              '同步全部沙盒檔案、對話、主題與語言。請使用私人前綴，首次同步前另存同步鑰匙。端點留空可沿用已儲存的連線。',
            )}
          </p>
          {field('endpoint', 'Endpoint')}
          {field('region', 'Region')}
          {field('bucket', 'Bucket')}
          {field('prefix', 'Prefix')}
          {field('accessKeyId', 'Access key ID')}
          {field('secretAccessKey', 'Secret access key', true)}
          {field('sessionToken', 'Session token', true)}
          {field('syncKey', t('Sync key', '同步鑰匙'), true)}
          <button type="button" onClick={() => set({ ...config, syncKey: newKey() })}>
            {t('Generate key', '產生鑰匙')}
          </button>
          <button
            type="button"
            disabled={!config.syncKey}
            onClick={() => run(() => navigator.clipboard.writeText(config.syncKey))}
          >
            {t('Copy key', '複製鑰匙')}
          </button>
          <details>
            <summary><Icon name="chevron" size={16}/> {t('Add device or rotate key', '加入裝置或輪替鑰匙')}</summary>
            <p>
              {t(
                'New device: create a request. On the old device paste that request and verify the fingerprint independently. Return the encrypted response to the new device. Each device needs its own bucket credentials.',
                '新裝置產生請求，舊裝置貼上請求並當面核對指紋，再將加密回覆貼回新裝置。各裝置需另設各自的儲存憑證。',
              )}
            </p>
            <button
              type="button"
              onClick={() =>
                run(async () => {
                  const req = await requestEnrollment();
                  invitation(req);
                  transfer(req.request);
                })
              }
            >
              {t('New device request', '產生加入請求')}
            </button>
            {invite && <code style={{ overflowWrap: 'anywhere' }}>{invite.fingerprint}</code>}
            <textarea
              aria-label={t('Request or response', '請求或回覆')}
              value={payload}
              onChange={(e) => transfer(e.target.value.trim())}
            />
            <button
              type="button"
              onClick={() =>
                run(async () => {
                  const saved = manager.get('s3');
                  if (!saved) throw Error('Connect S3 first');
                  transfer(
                    await approveEnrollment(payload, saved.syncKey, (hash) =>
                      confirm(
                        t('Verify fingerprint before sharing access', '請核對新裝置指紋後再授權') +
                          '\n' +
                          hash,
                      ),
                    ),
                  );
                })
              }
            >
              {t('Approve and generate response', '核准並產生回覆')}
            </button>
            <button
              type="button"
              disabled={!invite}
              onClick={() =>
                run(async () => {
                  const syncKey = await invite.receive(payload);
                  set({ ...config, syncKey });
                  invitation(null);
                  transfer('');
                })
              }
            >
              {t('Accept response', '接收回覆')}
            </button>
            <button type="button" onClick={() => run(() => sync(true))}>
              {t(
                'Re-encrypt saved S3 workspace with new key',
                '用新鑰匙重新加密已連線的 S3 工作區',
              )}
            </button>
          </details>
          <details className="sync-manual">
            <summary><Icon name="chevron" size={16}/> {tr('ui.sync.manual')}</summary>
            <button type="button" id="sync-now" onClick={() => run(() => sync())}>
              {t('Sync and reload', '同步並重開')}
            </button>
          </details>
          <button
            type="button"
            onClick={() =>
              run(() => {
                manager.forget('s3');
                setSyncEditor(false);
                set({});
                notice('S3 ×');
              })
            }
          >
            {t('Forget locally', '移除本機連線')}
          </button>
          <button type="button" id="cloud-s3" onClick={()=>run(()=>sync(false,true))}>
            {t('Open exclusive cloud session', '開啟獨佔雲端工作階段')}
          </button>
        </section>}
      </fieldset>
      {code && (
        <p>
          <a href={services.github.verification} target="_blank" rel="noreferrer">
            {code}
          </a>
        </p>
      )}
      {pending && <p role="status">{t('Working…', '處理中…')}</p>}
      {pending && (oauth || code) && (
        <button type="button" onClick={() => controller.current?.abort()}>
          {t('Cancel', '取消')}
        </button>
      )}
      {message && (
        <pre role="status" style={{ maxHeight: 240, overflow: 'auto' }}>
          {message}
        </pre>
      )}
    </section>
  );
}
