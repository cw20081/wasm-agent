// This parser is used only on the user-owned ordinary chat composer.
// Escaped text, other skills, ACP addresses and pinned internal commands
// stay on the normal conversation path.
export function miniAppRequest(text) {
  if (typeof text !== 'string') return null;
  const match=/^\/skill[ \t]+mini-app(?:[ \t\r\n]+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const draft=(match[1]||'').trim();
  if (/^--sha256(?:\s|$)/.test(draft)) return null;
  return {draft};
}
export const miniAppCapability = row => row?.kind==='skill' && row.name==='mini-app' && row.builtin===true;

// The two stages have intentionally separate handlers: entry navigates only,
// build invokes the Agent only. No model output or load_skill result reaches
// this dispatcher; both stages originate from a trusted UI action.
export function dispatchMiniApp(command, {entry,build}) {
  if(command?.stage==='entry')return entry(command);
  if(command?.stage==='build')return build(command);
  throw Error('invalid mini-app invocation stage');
}

// ACP supplies the actual reply belonging to this completed request; earlier
// assistant progress in the same turn does not invalidate its final answer.
export function completedDesignReply(result, transcript) {
  const reply=result?._meta?.wasm_agent?.reply, last=transcript?.at(-1);
  if (result?.stopReason !== 'end_turn' || typeof reply !== 'string' || !reply.trim() ||
      last?.[0] !== false || last[1] !== reply) throw Error('ui.project.changeFailed');
  return reply;
}
