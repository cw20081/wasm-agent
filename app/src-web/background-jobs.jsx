import React, {useEffect, useState} from 'react';
import {InfoTip} from './info-tip.jsx';
import {Button, Group, Select, Stack, Switch, Text} from '@mantine/core';
import {useCompanions} from './companions.jsx';

const endpoint = '_wasm_agent/settings/background';

const stateLabels = {
  queued:'ui.background.queued', running:'ui.background.running', completed:'ui.background.completed',
  scheduled:'ui.background.scheduled', failed:'ui.background.failed', expired:'ui.background.expired', interrupted:'ui.background.interrupted',
  needs_attention:'ui.background.needs_attention', unlock_required:'ui.background.unlock_required', cancelled:'ui.background.cancelled', held:'ui.background.held',
};

export function BackgroundJobs({request,tr,openSession}) {
  const [rows,setRows] = useState([]);
  const [enabled,setEnabled] = useState(null);
  const [notice,setNotice] = useState('');
  const [busy,setBusy] = useState(false);
  const [notifications,setNotifications] = useState(false);
  const [daytime,setDaytime]=useState(false);
  const [hours,setHours]=useState({startHour:8,endHour:22});
  const available=useCompanions();
  const act=(row,action)=>perform(async()=>{
    await send({action,id:row.id,due:row.due});
  });
  const send = params => request(endpoint,params);
  // Pause polling during writes. A completed write triggers a fresh snapshot.
  useEffect(() => {
    if (busy) return;
    let active = true;
    let timer;
    async function poll() {
      try {
        const entries = await request(endpoint, {action:'list'});
        if (!active) return;
        const policy = await request(endpoint, {action:'policy'});
        if (!active) return;
        setRows(entries);
        setEnabled(policy.enabled);
        setDaytime(!!policy.daytime);
        setHours({startHour:policy.startHour ?? 8, endHour:policy.endHour ?? 22});
        setNotifications(policy.notifications);
      } catch (error) {
        if (active) setNotice(String(error.message || error));
      }
      if (active) timer = setTimeout(poll, 3500);
    }
    poll();
    return () => { active = false; clearTimeout(timer); };
  }, [busy, request]);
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
        });
      }}/>
    <Group gap={4}><InfoTip text={tr('ui.background.description')+' '+tr('ui.background.transport_details')} label={tr('ui.background.title')}/></Group>
    {('Notification' in globalThis || available.extension) && <Switch label={tr('ui.background.notifications')} checked={notifications} disabled={busy}
      onChange={event=>{
        const checked=event.currentTarget.checked;
        // Permission must be requested directly from the user's gesture.
        const permission=checked && 'Notification' in globalThis ? Notification.requestPermission() : Promise.resolve('disabled');
        perform(async()=>{
          const granted=await permission;
          await send({action:'policy',notifications:checked && (granted==='granted' || available.extension),locale:document.documentElement.lang});
          if(checked && 'Notification' in globalThis && granted!=='granted')setNotice('ui.background.notification_denied');
        });
      }}/>}
    <Switch label={tr('ui.follow.daytime')} checked={daytime} disabled={busy} onChange={e=>{
      const daytime=e.currentTarget.checked;
      perform(async()=>{await send({action:'policy',daytime});});
    }}/>
    {daytime && <Group>
      {['startHour','endHour'].map(key=><Select key={key} label={tr('ui.follow.'+key)}
        value={String(hours[key])} allowDeselect={false} disabled={busy} comboboxProps={{withinPortal:false}}
        data={Array.from({length:24},(_,h)=>({value:String(h),label:String(h).padStart(2,'0')+':00',
          disabled:h===hours[key==='startHour'?'endHour':'startHour']}))}
        onChange={value=>perform(async()=>{
          await send({action:'policy',...hours,[key]:Number(value)});
        })}/>)}
    </Group>}
    {rows.map(row=><Group key={row.id} justify="space-between">
      <Text size="sm">{row.scheduleId && <>{row.scheduleId} · </>}{row.reminder && row.delivery ? tr('ui.follow.'+(row.acknowledged?'done':row.delivery)) : tr(stateLabels[row.state] || row.state)} · {new Date(row.due ?? row.created).toLocaleString(document.documentElement.lang)}
        {row.tier && <> · {tr({A:'ui.background.tier_a',B:'ui.background.tier_b',C:'ui.background.tier_c'}[row.tier] || ('tier '+row.tier))}</>}
        {row.error && <> · {row.error}</>}
        {row.next && <> · {tr('ui.follow.'+row.next)}</>}
        {row.renewalDue && <> · {tr('ui.background.renewal_due',{date:new Date(row.expiresAt).toLocaleDateString(document.documentElement.lang)})}</>}
      </Text>
      <Group gap="xs">
        {row.reminder && row.state==='scheduled' && !row.repeatMs && <Button disabled={busy} onClick={()=>act(row,'snooze')}>{tr('ui.follow.snooze')}</Button>}
        {row.state==='scheduled' && <Button disabled={busy} onClick={()=>act(row,'remove')}>{tr('ui.follow.cancel')}</Button>}
        {row.reminder && row.delivery && !row.acknowledged && <Button disabled={busy} onClick={()=>act(row,'acknowledge')}>{tr('ui.follow.confirm')}</Button>}
        {row.receipt && row.scheduleId && <Button variant="default" disabled={busy} onClick={()=>perform(()=>openSession(row.id,true))}>{tr('ui.follow.source')}</Button>}
        {row.receipt && <Button variant="default" disabled={busy} onClick={()=>perform(()=>openSession(row.id))}>{tr('ui.background.open_session')}</Button>}
      </Group>
    </Group>)}
    {notice && <Text role="status" size="sm">{tr(notice.match(/BG_[A-Z_]+/)?.[0] || notice)}</Text>}
  </Stack>;
}
