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
