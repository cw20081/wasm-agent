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
  let serial=Promise.resolve();
  let lastSynced=null;
  const snapshot=()=>({browser:readBrowser(),network:read()});
  const sync=()=>{
    const grants=snapshot();
    const fingerprint=JSON.stringify(grants);
    if(fingerprint===lastSynced)return serial;
    serial=serial.catch(()=>{}).then(async()=>{
      const {writeAgentNetworkGrants}=await import(new URL('pwa/network-policy.js',document.baseURI));
      await writeAgentNetworkGrants(grants.network);
      if(globalThis.wasmAgentBackgroundRequest)
        await globalThis.wasmAgentBackgroundRequest(JSON.stringify({action:'origin-grants',...grants}));
      lastSynced=fingerprint;
    });
    return serial;
  };
  globalThis.wasmAgentOriginGrantsSnapshot=snapshot;
  globalThis.wasmAgentSyncOriginGrants=()=>sync().catch(()=>{});
  const save=rows=>{rows=[...new Set(rows)];localStorage.setItem(key,JSON.stringify(rows));dispatchEvent(new Event('wasm-agent-network-grants'));return sync();};
  const origin=value=>{const url=new URL(value,location.href);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('Invalid network origin');return url.origin;};
  globalThis.wasmAgentNetworkPolicy={list:read,add(value){return save([...read(),origin(value)]);},remove(value){return save(read().filter(x=>x!==value));}};
  const saveBrowser=rows=>{rows=[...new Set(rows)];localStorage.setItem(browserKey,JSON.stringify(rows));dispatchEvent(new Event('wasm-agent-network-grants'));return rows;};
  // Authorizing a domain for browsing also authorizes agent connections
  // to it (disclosed on the stranger-domain card): the companion
  // navigation path checks the agent network grant, and the user must
  // not be prompted twice for the same stranger domain (approval card,
  // then network confirm). Revocation stays per-list: revoking the
  // browser entry blocks background browser access (and foreground asks
  // again) while a remaining network entry still allows agent fetches,
  // mirroring the foreground; revoke both to cut the domain off fully.
  const addBrowser=value=>{const target=origin(value);const rows=saveBrowser([...readBrowser(),target]);save([...read(),target]).catch(()=>{});return rows;};
  globalThis.wasmAgentBrowserOriginPolicy={list:readBrowser,
    add(value){const rows=addBrowser(value);return sync().then(()=>rows);},
    remove(value){saveBrowser(readBrowser().filter(x=>x!==value));return sync();}};
  // Migrate existing grants into the custodians and pick up revocations
  // made in another tab. Failures (service worker not controlling yet)
  // retry via wake/provision sync.
  sync().catch(()=>{});
  addEventListener('storage',event=>{
    if(event.key===key||event.key===browserKey){
      dispatchEvent(new Event('wasm-agent-network-grants'));
      sync().catch(()=>{});
    }
  });
  // Synchronous RPC for the agent worker (via the browser-client host):
  // JSON in, JSON out. Only list/add are exposed to the agent; revocation
  // is a settings-page action.
  globalThis.wasmAgentBrowserOrigins=source=>{
    const request=JSON.parse(source);
    if(request.action==='list')return JSON.stringify(readBrowser());
    if(request.action==='add')return JSON.stringify(addBrowser(request.origin));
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
        || `Allow agent connection to ${target} (${method})? This permission remains until revoked. ${warning}`;
      if(!confirm(text))throw Error('Agent network permission denied');
      // The grant itself is saved locally; a custodian sync failure must
      // not undo the user's approval (wake/provision retries the sync).
      return save([...read(),target]).catch(()=>{});
    }).finally(()=>pending.delete(target)));
    await pending.get(target);
  };
})();
