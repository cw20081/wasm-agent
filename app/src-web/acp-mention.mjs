// The picker only completes a leading address. A selected address, pasted
// quotation or multiline task must never be replaced by keyboard completion.
export function recipientPrefix(prompt) {
  return prompt.match(/^(?:@(?:"(?:[^"\\]|\\.)*"|[^"\s]+)[ \t]+)*(?=@)/)?.[0] ?? '';
}

export function matchingDelegates(prompt, servers) {
  prompt = prompt.slice(recipientPrefix(prompt).length);
  if (!prompt.startsWith('@') || prompt.startsWith('@"') || /[\r\n]/.test(prompt)) return [];
  const prefix = prompt.slice(1).toLowerCase();
  return servers.filter(({name}) => name.toLowerCase().startsWith(prefix));
}

// A JSON string keeps names with spaces, quotes and backslashes unambiguous.
export function delegateAddress(name) {
  return '@' + JSON.stringify(name) + ' ';
}
