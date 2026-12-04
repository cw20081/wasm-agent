// Locate the generated shim without eval or Function constructors.
export function shim_script_path() {
 const stack = new Error().stack || '';
 const match = stack.match(/(?:https?:\/\/|file:\/\/)[^\s)]+wasm-agent-app-[^\s/:)]+\.js/g);
 if (!match) throw Error('GPUI shim URL missing from stack');
 return match[0];
}
