// Agent network grants contain origins only, never request paths or credentials.
(() => {
  const key='wasm-agent-agent-network-grants-v1';
  const pending=new Map();
  const read=()=>{try {const a=JSON.parse(localStorage.getItem(key)||'[]');return Array.isArray(a)?a.filter(x=>typeof x==='string'):[];}catch{return [];}};
  let serial=Promise.resolve();
  const save=rows=>{rows=[...new Set(rows)];localStorage.setItem(key,JSON.stringify(rows));dispatchEvent(new Event('wasm-agent-network-grants'));serial=serial.catch(()=>{}).then(async()=>{const {writeAgentNetworkGrants}=await import(new URL('pwa/network-policy.js',document.baseURI));await writeAgentNetworkGrants(rows);if(globalThis.wasmAgentBackgroundExtension?.used())await globalThis.wasmAgentBackgroundExtension.syncNetworkPolicy(rows);});return serial;};
  const origin=value=>{const url=new URL(value,location.href);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('Invalid network origin');return url.origin;};
  globalThis.wasmAgentNetworkPolicy={list:read,add(value){return save([...read(),origin(value)]);},remove(value){return save(read().filter(x=>x!==value));}};
  const isLocalOrPrivate=hostname=>{
    const host=hostname.replace(/^\[|\]$/g,'').toLowerCase();
    if(host==='localhost'||host.endsWith('.localhost')||host==='::1')return true;
    const v4=host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if(v4){const [a,b]=[Number(v4[1]),Number(v4[2])];
      return a===127||a===10||a===0||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===169&&b===254);}
    return /^(?:f[cd]|fe[89ab])/.test(host); // IPv6 ULA / link-local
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
