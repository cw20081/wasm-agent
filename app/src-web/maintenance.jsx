import React,{useState} from 'react';
import {InfoHeading} from './info-tip.jsx';
import {Button,Group,Stack,Text,Modal} from '@mantine/core';
import {checkVersion,clearApplication} from './maintenance.js';
export function Maintenance({tr,stop,compact=false,disabled=false}){
 const [busy,setBusy]=useState(false),[message,setMessage]=useState(''),[reset,setReset]=useState(false);
 const run=async fn=>{setBusy(true);setMessage('');try{await fn();}catch(error){setMessage(tr(error.message||String(error)));}finally{setBusy(false);}};
 return <Stack gap="sm" className="application-maintenance">
 {!compact&&<><InfoHeading text={tr('ui.maintenance.title')} hint={tr('ui.maintenance.cache_help')}/><Group><Button variant="default" disabled={busy||disabled} onClick={()=>run(async()=>{const result=await checkVersion();setMessage(tr(result.updated?'ui.maintenance.new_version':'ui.maintenance.latest',{current:result.current,latest:result.latest}));})}>{tr('ui.maintenance.check')}</Button><Button variant="default" disabled={busy||disabled} onClick={()=>run(()=>clearApplication({stop}))}>{tr('ui.maintenance.clear_cache')}</Button></Group></>}
 {compact
   ? <details><summary>{tr('ui.maintenance.advanced')}</summary><Button color="red" variant="subtle" disabled={busy||disabled} onClick={()=>setReset(true)}>{tr('ui.maintenance.reset')}</Button></details>
   : <Button color="red" variant="subtle" disabled={busy||disabled} onClick={()=>setReset(true)}>{tr('ui.maintenance.reset')}</Button>}
 {message&&<Text role="status" size="sm">{message}</Text>}
 <Modal opened={reset} onClose={()=>{if(!busy)setReset(false);}} title={tr('ui.maintenance.reset')} centered><Text>{tr('ui.maintenance.reset_help')}</Text>{message&&<Text c="red" role="alert" mt="sm">{message}</Text>}<Group mt="md" justify="flex-end"><Button variant="default" disabled={busy||disabled} onClick={()=>setReset(false)}>{tr('ui.maintenance.cancel')}</Button><Button color="red" loading={busy} onClick={()=>run(()=>clearApplication({reset:true,stop}))}>{tr('ui.maintenance.confirm_reset')}</Button></Group></Modal>
 </Stack>;
}
