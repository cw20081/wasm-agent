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
  // Two call styles coexist: t('ui.…') catalog keys and legacy t(en, zh)
  // pairs from before the catalog migration; both resolve here.
  const t = (a, b) => b !== undefined ? (locale === 'en' ? a : b) : (globalThis.wasmAgentTranslate?.(a) ?? a);  const manager = connections(client);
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
    alert(t('ui.inline.synced_conflicts.0c216765') + conflicts.length);    location.reload();
  }
  async function sync(rotate = false, exclusive = false) {
    requireSyncProvider('s3');
    const saved = manager.get('s3');
    let input = saved;
    if (!rotate && config.endpoint) input = config;
    else if (!rotate && saved && config.syncKey) input = { ...saved, syncKey: config.syncKey };
    if (rotate && (!saved || !config.syncKey || config.syncKey === saved.syncKey))
      throw Error(t('ui.inline.generate_and_save_a_fresh_sync_key_first.d683684e'));
    if (
      rotate &&
      !confirm(
        t('ui.inline.have_you_revoked_the_old_storage_credent.060a4a19'),
      )
    )
      return;
    if (!input?.syncKey)
      throw Error(
        t('ui.inline.configure_storage_and_save_your_sync_key.a62034c7'),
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
      t('ui.inline.synced_reload_to_apply_changes_conflicts.90393cbe') +
        conflicts.length,
    );
    location.reload();
  }
  return (
    <section className="settings-block" id="connections">
      <h3>{t('ui.inline.connections_and_sync.243b3fe3')}</h3>
      {cloud && <>
        <p>{cloud.kind.toUpperCase()} · {t('ui.inline.exclusive_session_conflicts.71daca39')}{cloud.conflicts}</p>
        <button type="button" id="cloud-release" disabled={pending} onClick={()=>run(()=>onCloud())}>
        {t('ui.inline.finish_current_work_sync_and_release.687cf3ed')}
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
            {t('ui.inline.save_in_vault.159fe79c')}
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
            {t('ui.inline.github_app_enterprise_broker.130c8546')}
          </button>
          <small>{t('ui.connections.github_app_hint')}</small>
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
            {t('ui.inline.read.44be222c')}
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
            {t('ui.inline.forget_locally.3350ecae')}
          </button>
        </details>
        <details id="sync-references">
          <summary><Icon name="chevron" size={16}/> {t('ui.inline.provider_transfer_and_plugin_sources.c7ddcd12')}</summary>
          <p>
            {t('ui.inline.optional_encrypt_the_current_api_profile.05224577')}
          </p>
          <button
            id="sync-export-profile"
            type="button"
            disabled={!!packet}
            onClick={() => run(() => prepare(JSON.parse(client.providerArchive())))}
          >
            {t('ui.inline.include_active_provider_once.190b12fc')}
          </button>
          {packet && (
            <>
              <input id="sync-transfer-code" readOnly value={packet.code} />
              <button type="button" onClick={() => prepare(null)}>
                {t('ui.inline.cancel.998b9c48')}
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
            {t('ui.inline.view_received_items.60a6ff2e')}
          </button>
          {refs.map(({ key, value }) =>
            key.includes('/providers/') ? (
              <button
                type="button"
                key={key}
                className="sync-import-profile"
                onClick={() =>
                  run(() => {
                    const code = prompt(t('ui.inline.provider_transfer_code.acd3fdb3'));
                    if (code) {
                      client.importProviderArchive(value, code.trim());
                      notice('Provider ✓');
                    }
                  })
                }
              >
                {t('ui.inline.import.3d368016')} {key}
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
            {t('ui.inline.separate_permission_to_list_files_opened.4fa7d90d')}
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
            {t('ui.inline.authorize_drive_file.d2af15f6')}
          </button>
          <button
            type="button"
            onClick={() =>
              run(async (signal) =>
                notice(JSON.stringify(await listDriveFiles(manager, signal), null, 2)),
              )
            }
          >
            {t('ui.inline.list_files.fbc3d83c')}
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
            {t('ui.inline.forget_locally.3350ecae')}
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
            {t('ui.inline.use_a_drive_appdata_access_token_create_.05c1b96b')}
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
            {t('ui.inline.create_index.5f768ac4')}
          </button>
          <label>
            {t('ui.inline.sync_key.634fcae4')}
            <input
              type="password"
              autoComplete="off"
              value={driveKey}
              onChange={(e) => setDriveKey(e.target.value)}
            />
          </label>
          <button type="button" onClick={() => setDriveKey(newKey())}>
            {t('ui.inline.generate_key.ef97ef4c')}
          </button>
          <button
            type="button"
            disabled={!driveKey}
            onClick={() => run(() => navigator.clipboard.writeText(driveKey))}
          >
            {t('ui.inline.copy_key.cc527ad2')}
          </button>
          <details className="sync-manual">
            <summary><Icon name="chevron" size={16}/> {tr('ui.sync.manual')}</summary>
            <button type="button" onClick={() => run(() => drive())}>
              {t('ui.inline.sync_and_reload.e534300d')}
            </button>
          </details>          <button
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
            {t('ui.inline.forget_locally.3350ecae')}
          </button>
          <button type="button" id="cloud-drive" onClick={()=>run(()=>drive(true))}>
            {t('ui.inline.open_exclusive_cloud_session.03c8408e')}
          </button>
        </section>}
        {showSyncEditor && selectedSync === 's3' && <section id="s3-sync" aria-label={syncLabels.s3}>
          <p>
            {t('ui.inline.sync_all_sandbox_files_chats_theme_and_l.6d247ca4')}
          </p>
          {field('endpoint', 'Endpoint')}
          {field('region', 'Region')}
          {field('bucket', 'Bucket')}
          {field('prefix', 'Prefix')}
          {field('accessKeyId', 'Access key ID')}
          {field('secretAccessKey', 'Secret access key', true)}
          {field('sessionToken', 'Session token', true)}
          {field('syncKey', t('ui.inline.sync_key.634fcae4'), true)}
          <button type="button" onClick={() => set({ ...config, syncKey: newKey() })}>
            {t('ui.inline.generate_key.ef97ef4c')}
          </button>
          <button
            type="button"
            disabled={!config.syncKey}
            onClick={() => run(() => navigator.clipboard.writeText(config.syncKey))}
          >
            {t('ui.inline.copy_key.cc527ad2')}
          </button>
          <details>
            <summary><Icon name="chevron" size={16}/> {t('ui.inline.add_device_or_rotate_key.48b99c81')}</summary>
            <p>
              {t('ui.inline.new_device_create_a_request_on_the_old_d.f8261939')}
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
              {t('ui.inline.new_device_request.a91a3b8c')}
            </button>
            {invite && <code style={{ overflowWrap: 'anywhere' }}>{invite.fingerprint}</code>}
            <textarea
              aria-label={t('ui.inline.request_or_response.87dbab15')}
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
                        t('ui.inline.verify_fingerprint_before_sharing_access.2a94e21e') +
                          '\n' +
                          hash,
                      ),
                    ),
                  );
                })
              }
            >
              {t('ui.inline.approve_and_generate_response.4b5fdc60')}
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
              {t('ui.inline.accept_response.0131dd56')}
            </button>
            <button type="button" onClick={() => run(() => sync(true))}>
              {t('ui.inline.re_encrypt_saved_s3_workspace_with_new_k.9a6f61df')}
            </button>
          </details>
          <details className="sync-manual">
            <summary><Icon name="chevron" size={16}/> {tr('ui.sync.manual')}</summary>
            <button type="button" id="sync-now" onClick={() => run(() => sync())}>
              {t('ui.inline.sync_and_reload.e534300d')}
            </button>
          </details>          <button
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
            {t('ui.inline.forget_locally.3350ecae')}
          </button>
          <button type="button" id="cloud-s3" onClick={()=>run(()=>sync(false,true))}>
            {t('ui.inline.open_exclusive_cloud_session.03c8408e')}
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
      {pending && <p role="status">{t('ui.inline.working.7578b688')}</p>}
      {pending && (oauth || code) && (
        <button type="button" onClick={() => controller.current?.abort()}>
          {t('ui.inline.cancel.998b9c48')}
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
