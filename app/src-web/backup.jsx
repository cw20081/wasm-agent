import React,{useEffect,useId,useRef,useState} from 'react';
import {Button,Checkbox,Group,PasswordInput,Stack,Text,TextInput} from '@mantine/core';
import {assertImportFresh,commitImport,exportBackup,prepareImport} from './backup.js';

export function Backup({tr,client,AcpClient,locked,running}){
 const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[key,setKey]=useState(''),[archive,setArchive]=useState(null),[result,setResult]=useState(null);
 const [selection,setSelection]=useState({settings:true,sessions:true,workspace:true}),download=useRef(null);
 const [stage,setStage]=useState(null);
 const dialog=useRef(null), titleId=useId();
 useEffect(()=>{const el=dialog.current;if(!el)return;if(open&&!el.open)el.showModal();else if(!open&&el.open)el.close();},[open]);
 const labels={settings:'ui.backup.settings',sessions:'ui.backup.sessions',workspace:'ui.backup.workspace'};
 const run=async action=>{setBusy(true);setMessage('');try{await action();}catch(e){setMessage(tr(e?.message||String(e),{detail:e?.detail||''}));}finally{setBusy(false);}};
 const close=()=>{if(busy||result?.newRecovery)return;if(download.current)URL.revokeObjectURL(download.current);download.current=null;setOpen(false);setArchive(null);setKey('');setResult(null);setStage(null);setMessage('');};
 const save=()=>run(async()=>{const out=await exportBackup(client,AcpClient,selection);const url=URL.createObjectURL(new Blob([out.archive],{type:'application/json'}));download.current=url;setResult({url,key:out.recovery});});
 const restore=()=>run(async()=>{
  if(!archive||!key.trim())throw Error('ui.backup.file_and_key');
  const prepared=prepareImport(AcpClient,await archive.text(),key.trim());
  await assertImportFresh();
  if(prepared.canBind){setStage({payload:prepared.payload});return;}
  await commitImport(AcpClient,prepared.payload,key.trim());
  setKey('');location.reload();
 });
 const finishImport=keyOnly=>run(async()=>{
  const outcome=await commitImport(AcpClient,stage.payload,key.trim(),{bind:!keyOnly,keyOnly});
  setStage(null);
  if(outcome.recovery){setResult({newRecovery:outcome.recovery});return;}
  setKey('');location.reload();
 });
 return <><Button variant="default" disabled={running} onClick={()=>setOpen(true)}>{tr(locked?'ui.backup.import':'ui.backup.export')}</Button><dialog ref={dialog} className="backup-dialog" aria-labelledby={titleId} onCancel={e=>{e.preventDefault();close();}}><h2 id={titleId}>{tr(locked?'ui.backup.import':'ui.backup.export')}</h2>
 <Stack gap="sm">{locked&&result?.newRecovery?<><Text>{tr('ui.backup.new_recovery')}</Text><TextInput readOnly label={tr('ui.backup.key')} value={result.newRecovery}/><Button onClick={()=>{setKey('');location.reload();}}>{tr('ui.backup.done_reload')}</Button></>:locked&&stage?<><Text size="sm">{tr('ui.backup.bind_help')}</Text><Button loading={busy} onClick={()=>finishImport(false)}>{tr('ui.backup.bind_passkey')}</Button><Button id="backup-key-only" variant="outline" loading={busy} onClick={()=>finishImport(true)}>{tr('ui.vault.only')}</Button></>:locked?<><Text size="sm">{tr('ui.backup.import_help')}</Text><input type="file" accept=".wasm-agent-backup,.json,application/json" onChange={e=>setArchive(e.currentTarget.files?.[0]||null)}/><PasswordInput label={tr('ui.backup.key')} value={key} onChange={e=>setKey(e.currentTarget.value)} autoComplete="off"/><Button loading={busy} onClick={restore}>{tr('ui.backup.import')}</Button></>:result?<><Text>{tr('ui.backup.save_key')}</Text><TextInput readOnly label={tr('ui.backup.key')} value={result.key}/><Text size="sm">{tr('ui.backup.vault_key')}</Text><Button component="a" href={result.url} download="wasm-agent-backup.json">{tr('ui.backup.download')}</Button></>:<><Text size="sm">{tr('ui.backup.export_help')}</Text>{Object.keys(selection).map(k=><Checkbox key={k} label={tr(labels[k])} checked={selection[k]} onChange={e=>setSelection(x=>({...x,[k]:e.currentTarget.checked}))}/>)}<Button loading={busy} onClick={save}>{tr('ui.backup.create')}</Button></>}{message&&<Text c="red" role="alert">{message}</Text>}{!result?.newRecovery&&<Group justify="flex-end"><Button variant="subtle" disabled={busy} onClick={close}>{tr('ui.maintenance.cancel')}</Button></Group>}</Stack></dialog></>;
}
