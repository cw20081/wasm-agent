// Detect the foreground capabilities of the installed companions.
globalThis.wasmAgentProbeCompanions = async () => {
  const entries = await Promise.all(['extension','userscript'].map(async kind => {
    try {
      let value;
      try { value = JSON.parse(await globalThis.wasmAgentPlan(kind === 'extension' ? 'auto' : kind, 'probe', '{}')); }
      catch (error) {
        // Firefox's signed 0.5.2 package has the foreground protocol but predates probe.
        if (kind !== 'extension' || !/unknown_provider_operation|\u672a\u77e5 provider operation/.test(error.code || error.message)) throw error;
        value = JSON.parse(await globalThis.wasmAgentPlan('auto','browser',JSON.stringify({
          op:'capabilities',turn:crypto.randomUUID().replaceAll('-',''),session:'wasm-agent-legacy-probe',
        })));
        value = {http:value?.available === true,browser:value?.available === true};
      }
      return [kind, {http:value.http===true,browser:value.browser===true,artifact:value.artifact===true,guestHttp:value.guestHttp===true}];
    } catch { return [kind,{}]; }
  }));
  const state = Object.fromEntries(entries.flatMap(([kind,value])=>[[kind,!!value.http],[kind+'Browser',!!value.browser],[kind+'Artifact',!!value.artifact],[kind+'GuestHttp',!!value.guestHttp]]));
  globalThis.wasmAgentCompanions = state;
  dispatchEvent(new CustomEvent('wasm-agent-companions', {detail:state}));
  return state;
};

const refresh = () => globalThis.wasmAgentProbeCompanions().catch(() => {});
addEventListener('load',refresh,{once:true});
addEventListener('focus',refresh);
setInterval(refresh,30000);
