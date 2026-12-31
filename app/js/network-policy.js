// Agent network grants contain origins only, never request paths or credentials.
(() => {
  const key='wasm-agent-agent-network-grants-v1';
  const browserKey='wasm-agent-browser-origin-grants-v1';
  const pending=new Map();
  const readList=storageKey=>{try {const a=JSON.parse(localStorage.getItem(storageKey)||'[]');return Array.isArray(a)?a.filter(x=>typeof x==='string'):[];}catch{return [];}};
  const read=()=>readList(key);
  // Browser origins the user authorized for agent navigation (the
  // stranger-domain exception to Auto mode). Separate from agent network
  // grants. Persisted until revoked in settings.
  const readBrowser=()=>readList(browserKey);
  // Both grant lists are synced to the background custodians (service
  // worker queue + extension queue via pwa.js routing), which seal them
  // and intersect ticket scope with them at execution time: revoking a
  // domain here recalls already-issued background tickets, and
  // re-authorizing restores the same schedule. Sync is serialized and
  // deduped; a failed sync is retried on the next change, wake, or
  // provision (provision also carries a snapshot). Callers that must
  // know (settings revocation) await the returned promise.
  // Monotonic grant version, persisted beside the lists and bumped on
  // every local change. Custodians reject a snapshot whose version is
  // older than the one they already sealed (compare-and-swap), so a
  // stale tab / piggybacked snapshot can never resurrect a revocation
  // another tab already synced. If local storage was cleared while a
  // custodian kept a higher version, the stale error names that
  // version and the sync loop bumps past it and retries once.
  const versionKey='wasm-agent-origin-grants-version-v1';
  const readVersion=()=>{const n=Number(localStorage.getItem(versionKey));return Number.isSafeInteger(n)&&n>=0?n:0;};
  const bumpVersion=atLeast=>{const next=Math.max(readVersion()+1,atLeast??0);localStorage.setItem(versionKey,String(next));return next;};
  let serial=Promise.resolve();
  // Fingerprint of the last snapshot QUEUED (not merely synced): dedupe
  // must compare against the newest queued state, otherwise
  // grant -> revoke -> grant-again-while-first-sync-in-flight dedupes
  // against the synced fingerprint and the revocation in between is
  // silently dropped / a revoked origin resurrected by the old sync.
  let lastQueued=null;
  let lastSynced=null;
  let syncError=null;
  const snapshot=()=>({browser:readBrowser(),network:read(),version:readVersion()});
  const fingerprintOf=grants=>JSON.stringify({browser:grants.browser,network:grants.network,version:grants.version});
  const runSync=async()=>{
    // Re-snapshot at execution time, never ship the grants captured
    // when this sync was queued: a revocation made while an earlier
    // sync was in flight must be what the custodian ends up with.
    // Loop until the custodian holds the current lists, so a change
    // landing mid-sync is synced by this same chain link.
    for(let attempt=0;attempt<20;attempt++){
      const grants=snapshot();
      const fingerprint=fingerprintOf(grants);
      if(fingerprint===lastSynced)return;
      try{
        const {writeAgentNetworkGrants}=await import(new URL('pwa/network-policy.js',document.baseURI));
        await writeAgentNetworkGrants(grants.network);
        if(globalThis.wasmAgentBackgroundRequest)
          await globalThis.wasmAgentBackgroundRequest(JSON.stringify({action:'origin-grants',...grants}));
      }catch(error){
        const stale=/BG_ORIGIN_GRANTS_STALE:(\d+)/.exec(String(error?.message??error));
        if(stale&&attempt<2){bumpVersion(Number(stale[1])+1);continue;}
        throw error;
      }
      lastSynced=fingerprint;
      if(syncError){syncError=null;dispatchEvent(new Event('wasm-agent-network-grants-sync-ok'));}
    }
  };
  const sync=()=>{
    const fingerprint=fingerprintOf(snapshot());
    if(fingerprint===lastQueued)return serial;
    lastQueued=fingerprint;
    serial=serial.catch(()=>{}).then(runSync).catch(error=>{
      // A failed sync must be visible, not silent: settings shows
      // "revocation not confirmed in background" until a later sync
      // succeeds. lastQueued is cleared so the next wake/change
      // retries even if the lists have not changed since.
      lastQueued=null;
      syncError=error;
      dispatchEvent(new CustomEvent('wasm-agent-network-grants-sync-error',{detail:{message:String(error?.message??error)}}));
      throw error;
    });
    return serial;
  };
  globalThis.wasmAgentOriginGrantsSnapshot=snapshot;
  globalThis.wasmAgentSyncOriginGrants=()=>sync().catch(()=>{});
  globalThis.wasmAgentOriginGrantsSyncError=()=>syncError?String(syncError?.message??syncError):null;
  const save=rows=>{rows=[...new Set(rows)];localStorage.setItem(key,JSON.stringify(rows));bumpVersion();dispatchEvent(new Event('wasm-agent-network-grants'));return sync();};
  const origin=value=>{if(!/^https?:\/\//i.test(String(value).trim()))throw Error('Invalid network origin');const url=new URL(String(value).trim());if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('Invalid network origin');return url.origin;};
  globalThis.wasmAgentNetworkPolicy={list:read,add(value){return save([...read(),origin(value)]);},remove(value){return save(read().filter(x=>x!==value));}};
  const saveBrowser=rows=>{rows=[...new Set(rows)];localStorage.setItem(browserKey,JSON.stringify(rows));bumpVersion();dispatchEvent(new Event('wasm-agent-network-grants'));return rows;};
  // Purpose separation: authorizing a domain for BROWSING writes only
  // the browser list; authorizing agent NETWORK connections writes only
  // the network list. The two used to be co-granted, which silently
  // turned a browsing approval into a standing fetch grant (and vice
  // versa on revoke confusion). A schedule scope names each purpose
  // separately (browserOrigins vs origins) and the stranger card says
  // which list each domain lands in; an agent fetch to a browse-only
  // domain still gets the retained network confirm.
  const addBrowser=value=>saveBrowser([...readBrowser(),origin(value)]);
  globalThis.wasmAgentBrowserOriginPolicy={list:readBrowser,
    add(value){const added=addBrowser(value);return sync().then(()=>added);},
    remove(value){saveBrowser(readBrowser().filter(x=>x!==value));return sync();}};
  // Migrate existing grants into the custodians and pick up revocations
  // made in another tab. Failures (service worker not controlling yet)
  // retry via wake/provision sync.
  sync().catch(()=>{});
  addEventListener('storage',event=>{
    if(event.key===key||event.key===browserKey||event.key===versionKey){
      dispatchEvent(new Event('wasm-agent-network-grants'));
      sync().catch(()=>{});
    }
  });
  // Synchronous RPC for the agent worker (via the browser-client host):
  // JSON in, JSON out. list/add/remove by purpose; remove is only used to roll
  // back a grant whose schedule creation then failed.
  globalThis.wasmAgentBrowserOrigins=source=>{
    const request=JSON.parse(source);
    // purpose: 'browser' (default) or 'network' — separate lists, a
    // grant for one purpose never writes the other.
    const network=request.purpose==='network';
    if(request.action==='list')return JSON.stringify(network?read():readBrowser());
    if(request.action==='add'){
      const rows=network?save([...read(),origin(request.origin)]).then(()=>read()):null;
      if(network){rows.catch(()=>{});return JSON.stringify(read());}
      const added=addBrowser(request.origin);sync().catch(()=>{});return JSON.stringify(added);
    }
    if(request.action==='remove'){
      if(network){save(read().filter(x=>x!==request.origin)).catch(()=>{});return JSON.stringify(read());}
      saveBrowser(readBrowser().filter(x=>x!==request.origin));sync().catch(()=>{});
      return JSON.stringify(readBrowser());
    }
    throw Error('Invalid browser origin action');
  };
  const isLocalOrPrivate=hostname=>{
    let host=hostname.replace(/^\[|\]$/g,'').toLowerCase().replace(/\.$/,'');
    if(host==='localhost'||host.endsWith('.localhost')||host==='::1')return true;
    const mapped=/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if(mapped){const hi=parseInt(mapped[1],16),lo=parseInt(mapped[2],16);
      host=`${hi>>8}.${hi&255}.${lo>>8}.${lo&255}`;}
    const v4=host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if(v4){const [a,b]=[Number(v4[1]),Number(v4[2])];
      return a===127||a===10||a===0||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===169&&b===254)||(a===100&&b>=64&&b<=127);}
    // IPv6 ULA / link-local, IP literals only (fc.example.com is public).
    return host.includes(':') && /^(?:f[cd]|fe[89ab])/.test(host);
  };
  globalThis.wasmAgentAuthorizeNetwork=async (value,method='HTTP')=>{
    const target=origin(value);
    // Same-origin application resources do not need an external grant.
    if(target===location.origin||read().includes(target))return;
    if(!pending.has(target))pending.set(target,Promise.resolve().then(()=>{
      const warning=isLocalOrPrivate(new URL(target).hostname)
        ? (globalThis.wasmAgentTranslate?.('ui.network.loopback_warning') || 'Note: this is a local/private address; the agent will be able to reach services on your machine or LAN.')
        : '';
      const text=globalThis.wasmAgentTranslate?.('ui.network.agent_request_detail',{origin:target,method,warning})
        || `Current agent request to ${target} uses ${method}. Allow all HTTP methods to this origin until revoked? ${warning}`;
      if(!confirm(text)){const denied=Error('Agent network permission denied');denied.code='NETWORK_PERMISSION_DENIED';throw denied;}
      // The grant itself is saved locally; a custodian sync failure must
      // not undo the user's approval (wake/provision retries the sync).
      return save([...read(),target]).catch(()=>{});
    }).finally(()=>pending.delete(target)));
    await pending.get(target);
  };
  // Browsing-purpose counterpart: schedule creation captures explicit recipe
  // URLs into ticket browserOrigins, which execution intersects with this
  // browser grant list. Confirm before recording a grant the user has not
  // already given for browsing; a network grant alone never implies it.
  const pendingBrowser=new Map();
  globalThis.wasmAgentAuthorizeBrowserOrigin=async value=>{
    const target=origin(value);
    if(target===location.origin||readBrowser().includes(target))return;
    if(!pendingBrowser.has(target))pendingBrowser.set(target,Promise.resolve().then(()=>{
      const warning=isLocalOrPrivate(new URL(target).hostname)
        ? (globalThis.wasmAgentTranslate?.('ui.network.loopback_warning') || 'Note: this is a local/private address; the agent will be able to reach services on your machine or LAN.')
        : '';
      const text=globalThis.wasmAgentTranslate?.('ui.network.browser_request_detail',{origin:target,warning})
        || `Allow the agent to browse ${target} in the background? This permission remains until revoked. ${warning}`;
      if(!confirm(text)){const denied=Error('Browser origin permission denied');denied.code='NETWORK_PERMISSION_DENIED';throw denied;}
      addBrowser(target);
      return sync().catch(()=>{});
    }).finally(()=>pendingBrowser.delete(target)));
    await pendingBrowser.get(target);
  };
})();
