// Restore an explicit set of content-addressed files into a fresh guest directory.
export function workspaceTools(vm, exchange, ready, cache) {
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const digestName = hash => 'workspace-' + hash;
  const validPath = path => typeof path === 'string' && path.length <= 512 &&
    path.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\\x00-\x1f]/.test(part));
  const hashPattern = /^[a-f0-9]{64}$/;
  let previousSnapshot;
  return {
    async hasWorkspaceFile(hash) {
      if (!/^[a-f0-9]{64}$/.test(hash)) throw Error('Invalid file digest');
      const path = '/' + digestName(hash);
      const stat = exchange.stat(path);
      if (!stat || stat.size > 16 * 1024 * 1024) return false;
      const digest = await crypto.subtle.digest('SHA-256', exchange.readFile(path));
      if (cache.delete(path)) cache.set(path, stat.size);
      return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('') === hash;
    },
    async restoreWorkspace(files) {
      if (!Array.isArray(files) || !files.length || files.length > 32)
        throw Error('Select 1 to 32 files');
      const commands = [
        'set -eu',
        'root=$(mktemp -d /tmp/wasm-agent.XXXXXXXX)',
        `trap 'rm -rf -- "$root"' EXIT`,
      ];
      const paths = new Set();
      for (const { path, hash } of files) {
        const parts = typeof path === 'string' && path.split('/');
        if (!parts || path.length > 512 || parts.some(part => !part || part === '.' ||
            part === '..' || /[\\\x00-\x1f]/.test(part)) ||
            paths.has(path) || !/^[a-f0-9]{64}$/.test(hash))
          throw Error('Invalid workspace path or digest');
        paths.add(path);
        const dest = '"$root"/' + quote(path);
        if (parts.length > 1)
          commands.push('mkdir -p -- "$root"/' + quote(parts.slice(0, -1).join('/')));
        commands.push('cp -- /mnt/exchange/' + digestName(hash) + ' ' + dest);
        commands.push('actual=$(sha256sum < ' + dest + '); test "${actual%% *}" = ' + hash);
      }
      commands.push('trap - EXIT', 'printf "%s\\n" "$root"');
      await ready;
      const { stdout, stderr, exitCode } = await vm.exec('/bin/sh', ['-s'], {
        input: commands.join('\n') + '\n', maxBuffer: 4000, signal: AbortSignal.timeout(30000),
      });
      if (exitCode !== 0) throw Error('Workspace restore failed: ' + stderr.slice(-1000));
      return { directory: stdout.trim(), files: files.length };
    },
    async snapshotWorkspaceFile(directory, path, base) {
      if (!/^\/tmp\/wasm-agent\.[a-zA-Z0-9]{8}$/.test(directory) ||
          !validPath(path) || (base !== '' && !hashPattern.test(base)))
        throw Error('Invalid workspace directory, path or base digest');
      // A bounded copy gives the transfer a stable source even when the guest
      // file is concurrently edited. Reject symlinks and special files.
      const returnName='workspace-return-'+crypto.randomUUID();
      const script = [
        'set -eu',
        'root=' + quote(directory),
        'source="$root"/' + quote(path),
        'test -d "$root"; test "$(realpath -e -- "$root")" = "$root"',
        'if [ ! -e "$source" ] && [ ! -L "$source" ]; then echo missing; exit 0; fi',
        '[ -f "$source" ]; [ "$(realpath -e -- "$source")" = "$source" ]',
        'digest=$(sha256sum < "$source"); digest=${digest%% *}',
        'if [ "$digest" = ' + quote(base) + ' ]; then echo unchanged; exit 0; fi',
        'head -c 16777217 -- "$source" > /mnt/exchange/' + returnName,
        'digest=$(sha256sum < /mnt/exchange/' + returnName + '); printf "%s\\n" "${digest%% *}"',
      ];
      await ready;
      if (previousSnapshot) exchange.rm('/' + previousSnapshot, {force:true});
      const {stdout,stderr,exitCode} = await vm.exec('/bin/sh', ['-s'], {
        input: script.join('\n') + '\n', maxBuffer: 4000, signal: AbortSignal.timeout(30000),
      });
      if (exitCode !== 0) {
        exchange.rm('/' + returnName,{force:true});
        return {state:'unavailable'};
      }
      const result = stdout.trim();
      if (result === 'unchanged' || result === 'missing') return {state:result};
      if (!hashPattern.test(result)) throw Error('Invalid guest digest');
      const size = exchange.stat('/' + returnName)?.size;
      if (size === undefined || size > 16*1024*1024) {
        exchange.rm('/' + returnName,{force:true});
        throw Error('Workspace file exceeds 16 MiB');
      }
      previousSnapshot=returnName;
      return {state:'changed',hash:result,size,name:returnName};
    },
    async applyWorkspaceFile(directory,path,base,hash) {
      if (!/^\/tmp\/wasm-agent\.[a-zA-Z0-9]{8}$/.test(directory) ||
          !validPath(path) || !hashPattern.test(hash) || (base !== '' && !hashPattern.test(base)))
        throw Error('Invalid workspace directory, path or digest');
      const parts=path.split('/');
      const name=parts.pop();
      const script=[
        'set -eu',
        'parent=' + quote(directory),
        'test -d "$parent"; test "$(realpath -e -- "$parent")" = "$parent"',
      ];
      for(const part of parts) script.push(
        'parent="$parent"/'+quote(part),
        'if [ ! -e "$parent" ] && [ ! -L "$parent" ]; then mkdir -- "$parent"; fi',
        'test -d "$parent"; test "$(realpath -e -- "$parent")" = "$parent"',
      );
      script.push(
        'target="$parent"/'+quote(name),
        'current=; mode=',
        'if [ -e "$target" ] || [ -L "$target" ]; then',
        '  test -f "$target"; test "$(realpath -e -- "$target")" = "$target"',
        '  current=$(sha256sum < "$target"); current=${current%% *}',
        '  mode=$(stat -c "%a" -- "$target")',
        'fi',
        'if [ "$current" = '+hash+' ]; then echo unchanged; exit 0; fi',
        'if [ "$current" != '+quote(base)+' ]; then echo conflict; exit 0; fi',
        'tmp=$(mktemp "$parent/.wasm-agent.XXXXXXXX")',
        `trap 'rm -f -- "$tmp"' EXIT`,
        'cat /mnt/exchange/'+digestName(hash)+' > "$tmp"',
        'actual=$(sha256sum < "$tmp"); test "${actual%% *}" = '+hash,
        'if [ -n "$mode" ]; then chmod "$mode" "$tmp"; fi',
        'mv -fT -- "$tmp" "$target"',
        'echo pushed',
      );
      await ready;
      const {stdout,stderr,exitCode}=await vm.exec('/bin/sh',['-s'],{
        input:script.join('\n')+'\n',maxBuffer:4000,signal:AbortSignal.timeout(30000),
      });
      const state=stdout.trim();
      if(exitCode!==0 || !['unchanged','conflict','pushed'].includes(state))
        throw Error('Unable to update the staged guest file: '+stderr.slice(-500));
      return {state};
    },
  };
}
