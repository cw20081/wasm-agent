// Keep the subprocess and its output in this VM's frame. Polls never replay
// commands. Unlike exec(maxBuffer), draining the pipes doesn't kill a verbose job.
export function jobTools(vm, ready, exchange) {
  const jobs = new Map();
  const snapshot = ({ result }) => ({ ...result });
  const artifactLimit = 256 * 1024;

  async function drain(stream, job, field) {
    const { result, artifacts } = job;
    const decoder = new TextDecoder();
    const reader = stream.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      const decoded = decoder.decode(value, { stream: !done });
      const text = result[field] + decoded;
      const artifact = artifacts[field];
      const combined = artifact.text + decoded;
      const dropped = Math.max(0, combined.length - artifactLimit);
      artifact.offset += dropped;
      artifact.text = combined.slice(dropped);
      if (text.length > 8000) result.truncated = true;
      result[field] = text.slice(-8000);
      if (done) return;
    }
  }

  async function run(job, command, stdin) {
    const { result } = job;
    try {
      await ready;
      if (result.state === 'cancelling') {
        result.state = 'cancelled';
        return;
      }
      const proc = await vm.spawn('/bin/sh', ['-c', command], { pty: false });
      job.proc = proc;
      if (result.state === 'cancelling') proc.kill('KILL');
      const writer = proc.stdin.getWriter();
      const feed = async () => {
        try {
          if (stdin) await writer.write(stdin);
          await writer.close();
        } catch {
          // A process may exit without consuming its input.
          result.inputClosed = true;
        }
      };
      const [end] = await Promise.all([
        proc.ended,
        feed(),
        drain(proc.stdout, job, 'stdout'),
        drain(proc.stderr, job, 'stderr'),
      ]);
      if (end.type === 'exit') {
        result.exitCode = end.code;
        result.state = 'exited';
      } else if (end.type === 'signal') {
        result.signal = end.signal;
        result.state =
          result.state === 'cancelling' ? 'cancelled' : 'signalled';
      } else throw Error('Guest connection lost before exit');
    } catch (error) {
      job.proc?.kill('KILL');
      result.state = 'failed';
      result.error = String(error.message || error).slice(0, 500);
    } finally {
      job.proc = null;
    }
  }

  return {
    // Recover handles after a context change without replaying input or logs.
    jobs() {
      return Array.from(
        jobs.values(),
        ({ result: { id, state, exitCode } }) => ({
          id,
          state,
          ...(exitCode === undefined ? {} : { exitCode }),
        }),
      );
    },
    jobOutput(id, stream, offset) {
      const job = jobs.get(id);
      if (!job || !['stdout', 'stderr'].includes(stream) ||
          !Number.isSafeInteger(offset) || offset < 0)
        throw Error('Unknown job, output stream or offset');
      const artifact = job.artifacts[stream];
      const end = artifact.offset + artifact.text.length;
      if (offset > end) throw Error('Offset beyond output');
      const start = Math.max(offset, artifact.offset);
      const text = artifact.text.slice(start - artifact.offset, start - artifact.offset + 4000);
      return { text, offset: start, nextOffset: start + text.length, dropped: start - offset,
        eof: job.done === true && start + text.length === end };
    },
    exportJobOutput(id, stream) {
      const job = jobs.get(id);
      if (!job?.done || !['stdout', 'stderr'].includes(stream))
        throw Error('Choose a completed job and stdout or stderr');
      const artifact = job.artifacts[stream];
      const name = 'job-' + id + '-' + stream + '.txt';
      const data = new TextEncoder().encode(artifact.text);
      exchange.writeFile('/' + name, data);
      return { name, bytes: data.length, dropped: artifact.offset };
    },
    start(command, stdin) {
      if (
        typeof command !== 'string' ||
        !command.trim() ||
        command.length > 16000 ||
        typeof stdin !== 'string' ||
        stdin.length > 48000
      )
        throw Error('ui.tools.invalid');
      const active = [...jobs.values()].filter((j) => !j.done);
      if (active.length >= 4)
        throw Error('Four jobs active. Poll or cancel an existing job.');
      if (jobs.size >= 16)
        jobs.delete([...jobs.values()].find((j) => j.done).result.id);
      const id = crypto.randomUUID();
      const job = {
        artifacts: { stdout: { offset: 0, text: '' }, stderr: { offset: 0, text: '' } },
        result: {
          id,
          state: 'running',
          stdout: '',
          stderr: '',
          truncated: false,
        },
      };
      jobs.set(id, job);
      job.finished = run(job, command, stdin).finally(() => {
        job.done = true;
      });
      return snapshot(job);
    },
    async job(id, action) {
      const job = jobs.get(id);
      if (!job || !['poll', 'wait', 'cancel'].includes(action))
        throw Error('Unknown job or action in this mount');
      if (action === 'cancel' && job.result.state === 'running') {
        job.result.state = 'cancelling';
        job.proc?.kill('KILL');
      }
      let timer;
      try {
        await Promise.race([
          job.finished,
          new Promise((resolve) => {
            timer = setTimeout(resolve, action === 'wait' ? 45000 : 3000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      return snapshot(job);
    },
  };
}
