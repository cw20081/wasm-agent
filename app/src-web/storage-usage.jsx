import React,{useEffect,useState} from 'react';

export function StorageUsage({client,tr,locale}) {
  const [usage,setUsage]=useState(undefined);
  useEffect(()=>{
    let active=true;
    setUsage(undefined);
    Promise.resolve().then(()=>client.storageEstimate()).then(value=>{
      const bytes=JSON.parse(value).usage;
      if(active)setUsage(typeof bytes==='number'&&Number.isFinite(bytes)&&bytes>=0?bytes:null);
    }).catch(()=>{if(active)setUsage(null);});
    return()=>{active=false;};
  },[client]);
  const format=bytes=>{
    const units=['B','KiB','MiB','GiB','TiB'];
    let value=bytes,index=0;
    while(value>=1024&&index<units.length-1){value/=1024;index++;}
    return `${new Intl.NumberFormat(locale,{maximumFractionDigits:index?2:0}).format(value)} ${units[index]}`;
  };
  return <p role="status">{usage===undefined?tr('ui.loading.1145661d'):usage===null?tr('ui.storage_estimate_is_unavailable.f4c580f1'):tr('ui.storage.used',{used:format(usage)})}</p>;
}
