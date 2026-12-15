import React, {useEffect, useState} from 'react';
import {Button, Group, Stack, Switch, Text} from '@mantine/core';
import {useCompanions} from './companions.jsx';

const endpoint = '_wasm_agent/settings/background';

const stateLabels = {
  queued:'ui.background.queued', running:'ui.background.running', completed:'ui.background.completed',
  scheduled:'ui.background.scheduled', failed:'ui.background.failed', expired:'ui.background.expired', interrupted:'ui.background.interrupted',
  needs_attention:'ui.background.needs_attention', unlock_required:'ui.background.unlock_required', cancelled:'ui.background.expired', held:'ui.background.held',
};

export function BackgroundJobs({request,tr,openSession}) {
  const [rows,setRows] = useState([]);
  const [enabled,setEnabled] = useState(null);
  const [notice,setNotice] = useState('');
  const [busy,setBusy] = useState(false);
  const [notifications,setNotifications] = useState(false);
  const available=useCompanions();
  const send = params => request(endpoint,params);
  const refresh = async () => {
    const entries = await send({action:'list'});
    setRows(entries);
    const policy=await send({action:'policy'});
    setEnabled(policy.enabled);
    setNotifications(policy.notifications);
  };
  useEffect(() => {
    let active = true;
    const tick = async () => {
      try { await refresh(); }
      catch (error) { if (active) setNotice(String(error.message || error)); }
    };
    tick();
    const timer = setInterval(tick,3500);
    return () => { active = false; clearInterval(timer); };
  }, []);
  const perform = async callback => {
    setBusy(true);
    setNotice('');
    try { await callback(); }
    catch (error) { setNotice(String(error.message || error)); }
    finally { setBusy(false); }
  };
  return <Stack gap="sm">
    <Switch label={tr('ui.background.enabled')} checked={enabled === true} disabled={busy || enabled == null}
      onChange={event=>{
        const checked = event.currentTarget.checked;
        perform(async()=>{
          await send({action:'policy',enabled:checked});
          await refresh();
        });
      }}/>
    <Text size="sm">{tr('ui.background.description')}</Text>
    {('Notification' in globalThis || available.extension) && <Switch label={tr('ui.background.notifications')} checked={notifications} disabled={busy}
      onChange={event=>{
        const checked=event.currentTarget.checked;
        // Permission must be requested directly from the user's gesture.
        const permission=checked && 'Notification' in globalThis ? Notification.requestPermission() : Promise.resolve('disabled');
        perform(async()=>{
          const granted=await permission;
          await send({action:'policy',notifications:checked && (granted==='granted' || available.extension),locale:document.documentElement.lang});
          if(checked && 'Notification' in globalThis && granted!=='granted')setNotice('ui.background.notification_denied');
          await refresh();
        });
      }}/>}
    <Text size="sm">{tr('ui.background.transport_details')}</Text>
    {rows.map(row=><Group key={row.id} justify="space-between">
      <Text size="sm">{row.scheduleId && <>{row.scheduleId} · </>}{tr(stateLabels[row.state] || row.state)} · {new Date(row.due ?? row.created).toLocaleString()}
        {row.tier && <> · {tr({A:'ui.background.tier_a',B:'ui.background.tier_b',C:'ui.background.tier_c'}[row.tier] || ('tier '+row.tier))}</>}
        {row.error && <> · {row.error}</>}
        {row.renewalDue && <> · {tr('ui.background.renewal_due',{date:new Date(row.expiresAt).toLocaleDateString()})}</>}
      </Text>
      <Group gap="xs">
        {['completed','failed'].includes(row.state) && <Button variant="default" disabled={busy} onClick={()=>perform(()=>openSession(row.id))}>{tr('ui.background.open_session')}</Button>}
      </Group>
    </Group>)}
    {notice && <Text role="status" size="sm">{tr(notice.match(/BG_[A-Z_]+/)?.[0] || notice)}</Text>}
  </Stack>;
}
