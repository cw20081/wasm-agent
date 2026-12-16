// Agent network grants contain origins only, never request paths or credentials.
(() => {
  const key='wasm-agent-agent-network-grants-v1';
  const pending=new Map();
  const read=()=>{try {const a=JSON.parse(localStorage.getItem(key)||'[]');return Array.isArray(a)?a.filter(x=>typeof x==='string'):[];}catch{return [];}};
  let serial=Promise.resolve();
  const save=rows=>{rows=[...new Set(rows)];localStorage.setItem(key,JSON.stringify(rows));dispatchEvent(new Event('wasm-agent-network-grants'));serial=serial.catch(()=>{}).then(async()=>{const {writeAgentNetworkGrants}=await import(new URL('pwa/network-policy.js',document.baseURI));await writeAgentNetworkGrants(rows);if(globalThis.wasmAgentBackgroundExtension?.used())await globalThis.wasmAgentBackgroundExtension.syncNetworkPolicy(rows);});return serial;};
  const origin=value=>{const url=new URL(value,location.href);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('Invalid network origin');return url.origin;};
  globalThis.wasmAgentNetworkPolicy={list:read,add(value){return save([...read(),origin(value)]);},remove(value){return save(read().filter(x=>x!==value));}};
  // Browser origins the user authorized for agent navigation (the
  // stranger-domain exception to Auto mode). Separate from agent network
  // grants. Persisted until revoked in settings.
  const browserKey='wasm-agent-browser-origin-grants-v1';
  const readBrowser=()=>{try {const a=JSON.parse(localStorage.getItem(browserKey)||'[]');return Array.isArray(a)?a.filter(x=>typeof x==='string'):[];}catch{return [];}};
  const saveBrowser=rows=>{rows=[...new Set(rows)];localStorage.setItem(browserKey,JSON.stringify(rows));dispatchEvent(new Event('wasm-agent-network-grants'));return rows;};
  // Authorizing a domain for browsing also authorizes agent connections
  // to it (disclosed on the stranger-domain card): the companion
  // navigation path checks the agent network grant, and the user must
  // not be prompted twice for the same stranger domain (approval card,
  // then network confirm). Revocation stays per-list, and revoking here
  // does not recall already-issued background tickets.
  const addBrowser=value=>{const target=origin(value);save([...read(),target]);return saveBrowser([...readBrowser(),target]);};
  globalThis.wasmAgentBrowserOriginPolicy={list:readBrowser,add:addBrowser,remove(value){return saveBrowser(readBrowser().filter(x=>x!==value));}};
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
      return save([...read(),target]);
    }).finally(()=>pending.delete(target)));
    await pending.get(target);
  };
})();
